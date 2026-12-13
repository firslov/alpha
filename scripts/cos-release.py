#!/usr/bin/env python3
"""Stage a release once, then publish or resume those exact bytes on COS."""
import base64
import hashlib
import io
import json
import os
import re
import shutil
import stat
import sys
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path

PREFIX = 'updates/'
ORIGIN = 'https://alpha.aihao.world/updates'
VERSION = r'(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)'
MANIFESTS = {'win': 'latest.yml', 'mac': 'latest-mac.yml', 'linux': 'latest-linux.yml'}
CATALOG = 'downloads.json'
MAX_DOCUMENT = 64 * 1024
RECEIPT = 'artifact.json'


def version_key(version):
    if not isinstance(version, str) or len(version) > 48 or not re.fullmatch(VERSION, version):
        raise ValueError('Release version must be X.Y.Z')
    return tuple(map(int, version.split('.')))


def identity(version, commit, run_id):
    version_key(version)
    if not re.fullmatch(r'[a-f0-9]{40}', commit) or not re.fullmatch(r'[1-9][0-9]{0,19}', run_id):
        raise ValueError('Expected the exact release commit and Actions run ID')
    return {'version': version, 'commit': commit, 'run_id': run_id}


def installers(version):
    return {
        'win': [(f'alpha-Setup-{version}.exe', 'x64', 'exe')],
        'mac': [(f'alpha-{version}-{arch}.{ext}', arch, ext)
                for arch in ('arm64', 'x64') for ext in ('dmg', 'zip')],
        'linux': [(f'alpha-{version}.AppImage', 'x64', 'AppImage')],
    }


def filenames(platform, version):
    files = [name for name, _, _ in installers(version)[platform]]
    return files + ([f'{name}.blockmap' for name in files] if platform != 'linux' else []) + [MANIFESTS[platform]]


def json_bytes(value):
    return (json.dumps(value, indent=2, sort_keys=True) + '\n').encode('utf-8')


def document(read):
    data = read(MAX_DOCUMENT + 1)
    if len(data) > MAX_DOCUMENT:
        raise ValueError('Release document exceeds size limit')
    return data


@dataclass(frozen=True)
class Asset:
    path: Path
    size: int
    sha256: str
    sha512: str
    md5: str

    def record(self):
        return {'name': self.path.name, 'size': self.size, 'sha256': self.sha256}


def inspect_file(file):
    info = file.lstat()
    if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= 5_000_000_000:
        raise ValueError(f'Invalid or empty release file: {file.name}')
    sha256, sha512, md5 = hashlib.sha256(), hashlib.sha512(), hashlib.md5(usedforsecurity=False)
    with file.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            sha256.update(chunk)
            sha512.update(chunk)
            md5.update(chunk)
    return Asset(file, info.st_size, sha256.hexdigest(), base64.b64encode(sha512.digest()).decode(),
                 base64.b64encode(md5.digest()).decode())


def stage(platform, source, dest, binding):
    dest.mkdir()
    records = []
    for name in filenames(platform, binding['version']):
        # Only fixed output names enter the retained Actions artifact, never
        # unpacked apps, source, credentials or builder diagnostic files.
        asset = inspect_file(source / name)
        shutil.copyfile(asset.path, dest / name)
        records.append(asset.record())
    (dest / RECEIPT).write_bytes(json_bytes({'schema': 1, **binding, 'platform': platform, 'files': records}))


def yaml_document(data):
    import yaml
    # No custom tags, code or implicit timestamps are needed for these fields.
    return yaml.load(data, Loader=yaml.BaseLoader)


def metadata_version(key, data):
    if key == CATALOG:
        parsed = json.loads(data)
        version = parsed.get('version') if isinstance(parsed, dict) else None
    else:
        # Require exactly one top-level version even in an older manifest.
        lines = re.findall(r'^version:[^\r\n]*', data.decode('utf-8-sig'), re.M)
        match = re.fullmatch(rf"version:[ \t]*(['\"]?)({VERSION})\1[ \t]*", lines[0]) if len(lines) == 1 else None
        version = match.group(2) if match else None
    version_key(version)
    return version


def verify_update_manifest(name, data, version, files):
    if metadata_version(name, data) != version:
        raise ValueError(f'{name} advertises the wrong version')
    info = yaml_document(data)
    if not isinstance(info, dict) or not isinstance(info.get('files'), list):
        raise ValueError(f'{name} requires an updater files list')
    seen = set()
    for item in info['files']:
        key = item.get('url') if isinstance(item, dict) else None
        if not isinstance(key, str) or key not in files or key in seen:
            raise ValueError(f'{name} links to an unexpected or duplicate file')
        asset = files[key]
        if item.get('sha512') != asset.sha512 or ('size' in item and item['size'] != str(asset.size)):
            raise ValueError(f'{name} does not match {key}')
        seen.add(key)
    key = info.get('path')
    if seen != files.keys() or not isinstance(key, str) or key not in files or info.get('sha512') != files[key].sha512:
        raise ValueError(f'{name} has missing platform files or inconsistent legacy path/hash')
    if name == MANIFESTS['mac'] and not key.endswith('.zip'):
        raise ValueError(f'{name} must point the legacy updater to a ZIP')


def load_batch(directory, binding):
    version = binding['version']
    targets = installers(version)
    payloads, manifests, downloads = {}, {}, []
    for platform, metadata in MANIFESTS.items():
        base = directory / f'cos-{platform}'
        names = filenames(platform, version)
        if base.is_symlink() or not base.is_dir() or {file.name for file in base.iterdir()} != {*names, RECEIPT}:
            raise ValueError(f'Artifact cos-{platform} does not contain the exact asset set')
        if (base / RECEIPT).is_symlink():
            raise ValueError(f'Invalid artifact receipt for {platform}')
        with (base / RECEIPT).open('rb') as stream:
            receipt = json.loads(document(stream.read))
        assets = {name: inspect_file(base / name) for name in names}
        if receipt != {'schema': 1, **binding, 'platform': platform, 'files': [a.record() for a in assets.values()]}:
            raise ValueError(f'Artifact identity or SHA-256 mismatch: cos-{platform}')
        with assets[metadata].path.open('rb') as stream:
            data = document(stream.read)
        verify_update_manifest(metadata, data, version, {name: assets[name] for name, _, _ in targets[platform]})
        manifests[metadata] = data
        payloads.update({name: assets[name] for name in names if name != metadata})
        for name, arch, ext in targets[platform]:
            downloads.append({**assets[name].record(), 'os': platform, 'arch': arch, 'ext': ext, 'url': f'{ORIGIN}/{name}'})
    manifests[CATALOG] = json_bytes({'version': version, 'assets': downloads})
    return payloads, manifests


class CosObjects:
    def __init__(self, client, service_error, bucket, writer=None):
        self.writer = writer if writer is not None else client
        self.bucket = bucket
        self.client, self.service_error = client, service_error

    def open(self, key):
        try:
            output = self.client.get_object(Bucket=self.bucket, Key=PREFIX + key)
        except self.service_error as error:
            if str(error.get_status_code()) == '404' and error.get_error_code() == 'NoSuchKey':
                return None
            raise RuntimeError(f'Cannot check COS object {key}: HTTP {error.get_status_code()}') from None
        return output['Body'].get_raw_stream()

    def put(self, key, body, length, checksum, immutable):
        content_type = 'application/json' if key.endswith('.json') else (
            'text/yaml; charset=utf-8' if key.endswith('.yml') else 'application/octet-stream')
        try:
            self.writer.put_object(Bucket=self.bucket, Key=PREFIX + key, Body=body, ContentLength=str(length),
                                   ContentMD5=checksum, ContentType=content_type,
                                   CacheControl='public, max-age=31536000, immutable' if immutable else 'no-cache',
                                   ForbidOverwrite='true' if immutable else 'false')
        except self.service_error as error:
            raise RuntimeError(f'Cannot write COS object {key}: HTTP {error.get_status_code()}') from None


def read_bytes(cos, key):
    stream = cos.open(key)
    if stream is None:
        return None
    with closing(stream):
        return document(stream.read)


def put_bytes(cos, key, data, immutable):
    md5 = base64.b64encode(hashlib.md5(data, usedforsecurity=False).digest()).decode()
    with io.BytesIO(data) as body:
        cos.put(key, body, len(data), md5, immutable)
    if read_bytes(cos, key) != data:
        raise RuntimeError(f'Could not verify uploaded manifest {key}')


def payload_on_cos(cos, key, asset):
    stream = cos.open(key)
    if stream is None:
        return False
    with closing(stream):
        digest, size = hashlib.sha256(), 0
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            size += len(chunk)
            if size > asset.size:
                break
            digest.update(chunk)
    if size != asset.size or digest.hexdigest() != asset.sha256:
        raise RuntimeError(f'Existing COS payload {key} differs; refusing to overwrite it')
    return True


def publish(cos, version, payloads, manifests):
    ver = version_key(version)
    prefix = f'releases/v{version}/'
    # Claim all expected bytes before uploading even the first installer. A
    # different rebuild cannot fill missing files in a partially uploaded batch.
    # No private source SHA or Actions URL goes into public objects.
    claim = json_bytes({'version': version, 'files': [a.record() for a in payloads.values()] + [
        {'name': key, 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()} for key, data in manifests.items()]})
    claim_key = prefix + 'checksums.json'
    immutable = {claim_key: claim, **{prefix + key: data for key, data in manifests.items()}}
    current = {}
    for key, desired in manifests.items():
        data = current[key] = read_bytes(cos, key)
        if data is None:
            continue
        advertised = metadata_version(key, data)
        if version_key(advertised) > ver or (advertised == version and data != desired):
            raise RuntimeError(f'COS {key} already advertises v{advertised}; refusing to replace it with v{version}')
        if advertised != version:
            # Include the first migration's currently live manifests in the
            # rollback archive, not just those written by this workflow.
            immutable[f'releases/v{advertised}/{key}'] = data
    absent = set()
    for key, data in immutable.items():
        existing = read_bytes(cos, key)
        if existing is None:
            absent.add(key)
        elif existing != data:
            raise RuntimeError(f'Existing COS release record {key} differs; use the original Actions run')
    pending = [key for key, asset in payloads.items() if not payload_on_cos(cos, key, asset)]

    def assert_current():
        if any(read_bytes(cos, key) != data for key, data in current.items()):
            raise RuntimeError('Active COS metadata changed during publication; no further promotion')

    assert_current()
    if claim_key in absent:
        put_bytes(cos, claim_key, claim, True)
    for key in pending:
        asset = payloads[key]
        with asset.path.open('rb') as stream:
            cos.put(key, stream, asset.size, asset.md5, True)
        if not payload_on_cos(cos, key, asset):
            raise RuntimeError(f'Could not verify uploaded payload {key}')
        print(f'Verified {key}: {asset.size} bytes, SHA-256 {asset.sha256}', flush=True)
    for key, data in immutable.items():
        if key in absent and key != claim_key:
            put_bytes(cos, key, data, True)
    assert_current()
    # Advance each compatible client feed, then the one website listing. COS
    # has no transaction spanning object keys; a retry fills missing writes.
    for key, data in manifests.items():
        if current[key] != data:
            if read_bytes(cos, key) != current[key]:
                raise RuntimeError(f'Active COS metadata changed: {key}')
            put_bytes(cos, key, data, False)
    print(f'Published v{version} to COS: {ORIGIN}/{CATALOG}', flush=True)


def live_cos():
    # Read credentials only in the publishing step, never in the build or test.
    secret_id, secret_key = os.getenv('ALPHA_COS_SECRET_ID'), os.getenv('ALPHA_COS_SECRET_KEY')
    if not secret_id or not secret_key:
        raise ValueError('Both COS publication credentials are required')
    bucket = os.getenv('ALPHA_COS_BUCKET', '')
    if not re.fullmatch(r'alpha-release-[0-9]{10}', bucket):
        raise ValueError('Invalid ALPHA_COS_BUCKET')
    from qcloud_cos import CosConfig, CosS3Client
    from qcloud_cos.cos_exception import CosServiceError
    client = CosS3Client(CosConfig(Region='ap-guangzhou', SecretId=secret_id, SecretKey=secret_key,
                                   Timeout=60))
    try:
        state = client.get_bucket_versioning(Bucket=bucket)
    except CosServiceError as error:
        raise RuntimeError(f'Cannot verify COS bucket versioning: HTTP {error.get_status_code()}') from None
    # The pinned SDK maps an empty VersioningConfiguration to this exact
    # dictionary. COS ignores ForbidOverwrite when versioning is enabled.
    # Reject unknown replies too, rather than treating a missing field as off.
    if state not in ({'VersioningConfiguration': None}, {'Status': 'Suspended'}):
        raise RuntimeError('COS bucket versioning is enabled or could not be verified as disabled/suspended')
    writer = CosS3Client(CosConfig(Region='accelerate', SecretId=secret_id, SecretKey=secret_key,
                                   Scheme='https', Timeout=60))
    return CosObjects(client, CosServiceError, bucket, writer)


def main(args):
    binding = identity(*(os.getenv(name, '') for name in ('RELEASE_VERSION', 'RELEASE_COMMIT', 'RELEASE_RUN_ID')))
    if len(args) == 4 and args[0] == 'stage' and args[1] in MANIFESTS:
        stage(args[1], Path(args[2]), Path(args[3]), binding)
    elif len(args) == 2 and args[0] in ('check', 'publish'):
        payloads, manifests = load_batch(Path(args[1]), binding)
        if args[0] == 'publish':
            publish(live_cos(), binding['version'], payloads, manifests)
        else:
            print(f'Verified original COS batch for v{binding["version"]}: {len(payloads)} installers/blockmaps, 3 updater manifests')
    else:
        raise ValueError('Expected stage <win|mac|linux> <input> <output>, check <batch> or publish <batch>')


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except (OSError, RuntimeError, ValueError) as error:
        sys.exit(f'COS release stopped: {error}')
