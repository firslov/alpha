"""Offline publication checks. No GitHub account, real bucket, or credentials."""
import base64
import hashlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import yaml

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/cos-release.py'
spec = importlib.util.spec_from_file_location('cos_release', SCRIPT)
release = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = release
spec.loader.exec_module(release)

VERSION = '1.2.3'
BINDING = release.identity(VERSION, 'a' * 40, '987')
OLDER = '1.2.2'
OLD = {name: f'version: "{OLDER}"\r\n'.encode() for name in release.MANIFESTS.values()}
OLD[release.CATALOG] = release.json_bytes({'version': OLDER, 'assets': []})


class FakeCos:
    def __init__(self, seed=()):
        self.files = dict(seed)
        self.events = []
        self.fail = self.lose_ack = self.corrupt = None

    def open(self, key):
        self.events.append(('get', key))
        return io.BytesIO(self.files[key]) if key in self.files else None

    def put(self, key, body, size, checksum, immutable):
        data = body.read()
        assert len(data) == size
        assert base64.b64encode(hashlib.md5(data, usedforsecurity=False).digest()).decode() == checksum
        if immutable and key in self.files:
            raise AssertionError(f'Overwriting immutable object {key}')
        self.events.append(('put', key))
        if key == self.fail:
            raise RuntimeError('Fixture failed before write')
        self.files[key] = b'x' * len(data) if key == self.corrupt else data
        if key == self.lose_ack:
            raise RuntimeError('Fixture lost acknowledgement of write')

    def writes(self):
        return [key for op, key in self.events if op == 'put']


class PublicationTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.batch, self.builder = self.root / 'batch', self.root / 'builder'
        self.batch.mkdir()
        self.builder.mkdir()
        for platform, metadata in release.MANIFESTS.items():
            source = self.builder / platform
            source.mkdir()
            for name in release.filenames(platform, VERSION):
                if name != metadata:
                    (source / name).write_bytes(f'fixture payload: {name}'.encode())
            records = []
            for name, _, _ in release.installers(VERSION)[platform]:
                asset = release.inspect_file(source / name)
                records.append({'url': name, 'sha512': asset.sha512, 'size': asset.size})
            preferred = next((entry for entry in records if entry['url'].endswith('.zip')), records[0])
            (source / metadata).write_text(yaml.safe_dump({'version': VERSION, 'files': records,
                'path': preferred['url'], 'sha512': preferred['sha512']}), encoding='utf-8')
            (source / 'builder-debug.yml').write_bytes(b'not for publication')
            release.stage(platform, source, self.batch / f'cos-{platform}', BINDING)
        self.payloads, self.manifests = release.load_batch(self.batch, BINDING)
        self.claim = f'releases/v{VERSION}/checksums.json'

    def publish(self, cos):
        release.publish(cos, VERSION, self.payloads, self.manifests)

    def test_promotion_preserves_legacy_paths_and_rollback_bytes(self):
        cos = FakeCos({**OLD, f'alpha-{OLDER}.AppImage': b'previous installer'})
        self.publish(cos)
        self.assertEqual(cos.writes()[0], self.claim)
        for name in self.payloads:
            write = cos.events.index(('put', name))
            self.assertEqual(cos.events[write + 1], ('get', name))
            self.assertLess(write, cos.events.index(('put', 'latest.yml')))
        self.assertEqual(cos.writes()[-4:], [*release.MANIFESTS.values(), release.CATALOG])
        self.assertEqual(cos.files[f'alpha-{OLDER}.AppImage'], b'previous installer')
        for name, data in OLD.items():
            self.assertEqual(cos.files[f'releases/v{OLDER}/{name}'], data)
        for name, data in self.manifests.items():
            self.assertEqual(cos.files[f'releases/v{VERSION}/{name}'], data)
            self.assertEqual(cos.files[name], data)
        catalog = json.loads(cos.files[release.CATALOG])
        self.assertEqual(catalog['version'], VERSION)
        self.assertEqual(len(catalog['assets']), 6)
        self.assertEqual({(item['os'], item['arch'], item['ext']) for item in catalog['assets']}, {
            ('win', 'x64', 'exe'), ('linux', 'x64', 'AppImage'),
            *{('mac', arch, ext) for arch in ('arm64', 'x64') for ext in ('dmg', 'zip')},
        })
        for item in catalog['assets']:
            self.assertEqual(item['url'], 'https://alpha.aihao.world/updates/' + item['name'])
            self.assertTrue(item['name'].startswith('alpha-'))
            self.assertEqual(item['sha256'], hashlib.sha256(cos.files[item['name']]).hexdigest())
        self.assertNotIn(BINDING['commit'].encode(), cos.files[self.claim])
        before = cos.writes()
        self.publish(cos)
        self.assertEqual(cos.writes(), before, 'publishing confirmed original bytes is idempotent')

    def test_partial_or_unacknowledged_payload_only_resumes_missing_original_bytes(self):
        for attr in ('fail', 'lose_ack'):
            with self.subTest(attr=attr):
                cos = FakeCos(OLD)
                setattr(cos, attr, list(self.payloads)[2])
                with self.assertRaisesRegex(RuntimeError, 'Fixture'):
                    self.publish(cos)
                self.assertTrue(all(cos.files[key] == OLD[key] for key in OLD))
                missing = [name for name in self.payloads if name not in cos.files]
                # Also pin bytes that the failed run never reached. A new build
                # cannot fill a missing platform with a different AppImage.
                key = missing[-1]
                different = self.root / ('different-' + attr)
                different.write_bytes(b'different build')
                before = cos.writes()
                with self.assertRaisesRegex(RuntimeError, 'use the original Actions run'):
                    release.publish(cos, VERSION, {**self.payloads, key: release.inspect_file(different)}, self.manifests)
                self.assertEqual(cos.writes(), before)
                setattr(cos, attr, None)
                self.publish(cos)
                self.assertEqual([key for key in cos.writes()[len(before):] if key in self.payloads], missing)

    def test_partial_metadata_keeps_catalog_old_until_exact_resume(self):
        cos = FakeCos(OLD)
        cos.fail = 'latest-mac.yml'
        with self.assertRaisesRegex(RuntimeError, 'Fixture'):
            self.publish(cos)
        self.assertEqual(cos.files['latest.yml'], self.manifests['latest.yml'])
        self.assertEqual(cos.files[release.CATALOG], OLD[release.CATALOG])
        cos.fail = None
        before = cos.writes()
        self.publish(cos)
        self.assertEqual(cos.writes()[len(before):], ['latest-mac.yml', 'latest-linux.yml', release.CATALOG])

    def test_no_writes_on_conflicts_or_unreadable_state(self):
        examples = [
            ({'latest-mac.yml': b'version: 1.2.10\n'}, 'refusing to replace'),
            ({'latest-linux.yml': b'version: 1.2.3\n'}, 'refusing to replace'),
            ({'latest.yml': b'version: 1.2.2\nversion: 1.2.1\n'}, 'Release version'),
            ({release.CATALOG: b'{"version":"1.3.0"}'}, 'refusing to replace'),
            ({next(iter(self.payloads)): b'other same-version bytes'}, 'refusing to overwrite'),
            ({f'releases/v{OLDER}/latest.yml': b'wrong rollback bytes'}, 'use the original'),
        ]
        for files, error in examples:
            with self.subTest(files=files):
                cos = FakeCos({**OLD, **files})
                with self.assertRaisesRegex((RuntimeError, ValueError), error):
                    self.publish(cos)
                self.assertEqual(cos.writes(), [])
        cos = FakeCos(OLD)
        cos.open = Mock(side_effect=RuntimeError('HTTP 403'))
        with self.assertRaisesRegex(RuntimeError, '403'):
            self.publish(cos)
        self.assertEqual(cos.writes(), [])

    def test_corrupt_readback_and_concurrent_promotion_never_advertise_candidate(self):
        cos = FakeCos(OLD)
        cos.corrupt = list(self.payloads)[-1]
        with self.assertRaisesRegex(RuntimeError, 'differs'):
            self.publish(cos)
        self.assertTrue(all(cos.files[key] == OLD[key] for key in OLD))
        cos = FakeCos(OLD)
        write = cos.put

        def change(*args):
            write(*args)
            if args[0] == f'releases/v{OLDER}/downloads.json':
                cos.files['latest-linux.yml'] = b'version: 2.0.0\n'

        cos.put = change
        with self.assertRaisesRegex(RuntimeError, 'Active COS metadata changed'):
            self.publish(cos)
        self.assertFalse(set(cos.writes()) & self.manifests.keys())

    def test_mac_legacy_updater_requires_zip_even_when_dmg_hash_matches(self):
        name = 'latest-mac.yml'
        info = yaml.safe_load(self.manifests[name])
        files = {key: self.payloads[key] for key, _, _ in release.installers(VERSION)['mac']}
        dmg = next(key for key in files if key.endswith('.dmg'))
        info['path'], info['sha512'] = dmg, files[dmg].sha512
        with self.assertRaisesRegex(ValueError, 'ZIP'):
            release.verify_update_manifest(name, yaml.safe_dump(info).encode(), VERSION, files)

    def test_invalid_artifact_set_digest_source_and_metadata(self):
        for patch_binding in ({'version': '1.2.4'}, {'commit': 'b' * 40}, {'run_id': '999'}):
            with self.subTest(binding=patch_binding), self.assertRaises(ValueError):
                release.load_batch(self.batch, {**BINDING, **patch_binding})
        extra = self.batch / 'cos-mac' / 'builder-debug.yml'
        extra.touch()
        with self.assertRaisesRegex(ValueError, 'exact asset set'):
            release.load_batch(self.batch, BINDING)
        extra.unlink()
        file = next(iter(self.payloads.values())).path
        old = file.read_bytes()
        file.write_bytes(bytes([old[0] ^ 1]) + old[1:])
        with self.assertRaisesRegex(ValueError, 'SHA-256'):
            release.load_batch(self.batch, BINDING)
        file.write_bytes(old)
        # A build can have internally consistent receipt bytes but broken
        # updater metadata (e.g. wrong architecture/mismatched SHA-512).
        source = self.builder / 'mac'
        original = source / 'latest-mac.yml'
        info = yaml.safe_load(original.read_bytes())
        info['files'].pop()
        original.write_text(yaml.safe_dump(info), encoding='utf-8')
        for old_file in (self.batch / 'cos-mac').iterdir():
            old_file.unlink()
        (self.batch / 'cos-mac').rmdir()
        release.stage('mac', source, self.batch / 'cos-mac', BINDING)
        with self.assertRaisesRegex(ValueError, 'missing platform files'):
            release.load_batch(self.batch, BINDING)


class AdapterTest(unittest.TestCase):
    def test_only_confirmed_missing_objects_are_absent_and_upload_uses_immutable_header(self):
        class ServiceError(Exception):
            def __init__(self, status, code):
                self.status, self.code = status, code

            def get_status_code(self):
                return self.status

            def get_error_code(self):
                return self.code

        client = Mock()
        store = release.CosObjects(client, ServiceError, 'test-bucket')
        client.get_object.side_effect = ServiceError(404, 'NoSuchKey')
        self.assertIsNone(store.open('missing'))
        client.get_object.assert_called_once_with(Bucket='test-bucket', Key='updates/missing')
        for status, code in ((404, 'NoSuchBucket'), (403, 'AccessDenied'), (500, 'InternalError')):
            client.get_object.side_effect = ServiceError(status, code)
            with self.assertRaisesRegex(RuntimeError, str(status)):
                store.open('any')
        with io.BytesIO(b'abc') as body:
            store.put('versioned.bin', body, 3, 'fixture-md5', True)
        self.assertEqual(client.put_object.call_args.kwargs['ForbidOverwrite'], 'true')
        self.assertEqual(client.put_object.call_args.kwargs['ContentMD5'], 'fixture-md5')
        self.assertEqual(client.put_object.call_args.kwargs['ContentLength'], '3')

    def test_pinned_sdk_understands_bucket_state_and_sends_the_immutable_header(self):
        from types import SimpleNamespace
        from qcloud_cos import CosS3Client

        accepted = [b'<VersioningConfiguration/>',
                    b'<VersioningConfiguration><Status>Suspended</Status></VersioningConfiguration>']
        rejected = [b'<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>',
                    b'<Unexpected/>']
        env = {'ALPHA_COS_BUCKET': 'alpha-release-' + '0' * 10, 'ALPHA_COS_SECRET_ID': 'synthetic-id', 'ALPHA_COS_SECRET_KEY': 'synthetic-key'}
        for xml in accepted + rejected:
            with self.subTest(xml=xml), patch.dict('os.environ', env, clear=True), patch.object(CosS3Client, 'send_request') as send:
                send.return_value = SimpleNamespace(content=xml, headers={})
                if xml in rejected:
                    with self.assertRaisesRegex(RuntimeError, 'bucket versioning'):
                        release.live_cos()
                    self.assertEqual(send.call_count, 1)
                    continue
                store = release.live_cos()
                self.assertEqual(send.call_args.kwargs['params'], {'versioning': ''})
                with io.BytesIO(b'{}') as body:
                    store.put('releases/v1.2.3/downloads.json', body, 2, 'fixture-md5', True)
                request = send.call_args.kwargs
                self.assertIn('.cos.ap-guangzhou.myqcloud.com/', send.call_args_list[0].kwargs['url'])
                self.assertTrue(request['url'].startswith('https://' + env['ALPHA_COS_BUCKET'] + '.cos.accelerate.myqcloud.com/'))
                self.assertEqual(request['method'], 'PUT')
                self.assertEqual(request['headers']['x-cos-forbid-overwrite'], 'true')
                self.assertEqual(request['headers']['Content-MD5'], 'fixture-md5')
                self.assertTrue(request['url'].endswith('/updates/releases/v1.2.3/downloads.json'))

    def test_publish_does_not_touch_cloud_on_invalid_batch_or_missing_credentials(self):
        env = dict(zip(('RELEASE_VERSION', 'RELEASE_COMMIT', 'RELEASE_RUN_ID'), BINDING.values()))
        with patch.dict('os.environ', env, clear=True), patch.object(release, 'live_cos') as connect:
            with self.assertRaises(ValueError):
                with tempfile.TemporaryDirectory() as empty:
                    release.main(['publish', empty])
            connect.assert_not_called()
        with patch.dict('os.environ', {}, clear=True), self.assertRaisesRegex(ValueError, 'credentials'):
            release.live_cos()


if __name__ == '__main__':
    unittest.main()
