import { installedApplications, pickApplication } from './applications.js';
import { bindDesktopApplication, syncDesktopService } from './leases.js';
import { desktopStateFile, readDesktopState, revokeDesktopGrant, validateSettings, writeDesktopSettings } from './settings.js';

type Context = { locale?: 'zh' | 'en' };
const language = (context?: Context) => (zh: string, en: string) => context?.locale === 'en' ? en : zh;

export function desktopSettingsResource(file: string, signal: AbortSignal, discover = installedApplications) {
  let catalog: ReturnType<typeof discover> | undefined;
  let picked: string[] = [];
  const applications = () => catalog ??= discover(signal, undefined, picked).catch(error => { catalog = undefined; throw error; });
  const view = async (context?: Context) => {
    const t = language(context);
    const available = await applications();
    signal.throwIfAborted();
    const { config, revision, grants } = readDesktopState(file);
    const names = new Map(available.map(app => [app.value, app]));
    const choices = [...available.map(({icon, ...item}) => ({ ...item, icon: undefined as string | undefined })), ...config.allowedApps.filter(id => !names.has(id)).map(value => ({ value, label: value,
      detail: t('不在本机应用列表中', 'Not in the local app list') }))];
    const section = t('长期批准', 'Persistent approvals');
    const result = {
      title: t('桌面控制设置', 'Desktop Control settings'),
      note: !config.enabled && config.allowedApps.length
        ? t('旧设置中的应用尚未生效。检查名单并确认保存后，才会恢复允许范围；不会恢复旧批准。', 'The previous app list is inactive. Review and save it to restore its scope; no previous approval is restored.')
        : t('添加应用只限定可控制的范围，不授予操作批准。', 'Adding an app sets the allowed scope, not task approval.'),
      actions: [
        ...(grants.length ? [{ id: 'revoke', label: t('撤销全部长期批准', 'Revoke all persistent approvals'), values: { revision } }] : []),
        { id: 'pick-app', label: t('选择本机 .app…', 'Choose local .app…'), values: {} },
        { id: 'refresh-apps', label: t('刷新应用列表', 'Refresh apps'), values: {} },
        { id: 'reload', label: t('重新读取 · 放弃草稿', 'Reload · discard draft'), values: {} },
      ],
      rows: grants.map(bundle => ({ section, title: names.get(bundle)?.label || bundle,
        detail: names.has(bundle) ? bundle : undefined, rowId: bundle,
        actions: [{ id: 'revoke', label: t('撤销批准', 'Revoke approval'), values: { revision, bundle } }], primaryAction: 'revoke' })),
      form: { action: 'save', submit: t('预览并保存', 'Review and save'), compact: true, values: { revision }, fields: [
        { id: 'allowedApps', label: t('允许控制的应用', 'Allowed apps'), type: 'choices', value: config.allowedApps.join('\n'), options: choices,
          maxSelected: 100, addLabel: t('添加应用', 'Add apps'), searchLabel: t('搜索应用', 'Search apps'),
          emptyLabel: t('尚未添加应用', 'No allowed apps yet') },
        { id: 'captureBackend', label: t('截图接口', 'Screenshot interface'), type: 'select', advanced: true,
          value: config.captureBackend ?? 'legacy', options: [{ value: 'legacy', label: 'CoreGraphics' }, { value: 'screencapturekit', label: 'ScreenCaptureKit' }] },
      ] },
    };
    // Account for the entire serialized view before allocating optional icons.
    let room = 250000 - JSON.stringify(result).length;
    const byId = new Map(choices.map(item => [item.value, item]));
    for (const id of new Set([...config.allowedApps, 'com.apple.Safari', ...names.keys()])) {
      const icon = names.get(id)?.icon, item = byId.get(id);
      if (!icon || !item || !('icon' in item)) continue;
      const cost = JSON.stringify({icon}).length - 1;
      if (cost <= room) { item.icon = icon; room -= cost; }
    }
    return result;
  };
  const change = async (write: () => void, context?: Context) => {
    signal.throwIfAborted();
    write();
    await syncDesktopService(file);
    return view(context);
  };
  return { view, async prepare(action: string, values: Record<string, unknown>, context?: Context) {
    const t = language(context);
    if ((action === 'refresh-apps' || action === 'pick-app') && !Object.keys(values).length) {
      return { execute: async (_?: string, current = context) => {
        if (action === 'pick-app') {
          const bundle = await pickApplication(signal);
          if (!bundle) return view(current);
          const [app] = await installedApplications(signal, [], [bundle]);
          if (!app) throw Error(t('无法识别此应用', 'Cannot identify application'));
          picked = [bundle, ...picked.filter(p => p !== bundle)].slice(0, 64);
          const list = await applications();
          catalog = Promise.resolve([app, ...list.filter(a => a.value !== app.value)].slice(0, 384));
        } else catalog = undefined;
        return view(current);
      } };
    }
    if (action === 'reload' && !Object.keys(values).length) return { execute: (_?: string, current = context) => { catalog = undefined; return view(current); } };
    const { config: previous, revision, grants } = readDesktopState(file);
    if (values.revision !== revision) throw Object.assign(Error(t('配置已更改，请重新读取后再提交。', 'Configuration changed; reload it before submitting.')), { status: 409 });
    if (action === 'save') {
      if (Object.keys(values).some(k => !['revision', 'allowedApps', 'captureBackend'].includes(k))
        || typeof values.allowedApps !== 'string' || values.allowedApps.length > 20100) throw Error('Invalid desktop configuration');
      const config = validateSettings({ enabled: true, allowedApps: values.allowedApps.split(/\r?\n/).map(x => x.trim()).filter(Boolean), captureBackend: values.captureBackend });
      const names = new Map((await applications()).map(app => [app.value, app.label]));
      for (const bundle of config.allowedApps) if (!previous.allowedApps.includes(bundle) && !names.has(bundle)) throw Error(t('应用不在本机列表中，请重新读取应用列表。', 'An app is not in the local list. Reload the app list and try again.'));
      const describe = (bundle: string) => { const name = names.get(bundle); return name && name !== bundle ? `${name} · ${bundle}` : bundle; };
      const fields = [
        { label: t('允许控制的应用', 'Allowed apps'), value: config.allowedApps.map(describe).join('\n') || t('无', 'None') },
        { label: t('截图接口', 'Screenshot interface'), value: config.captureBackend === 'screencapturekit' ? 'ScreenCaptureKit' : 'CoreGraphics' },
        { label: t('生效范围', 'Effect'), value: t('当前桌面任务会停止。移除应用会撤销该应用的长期批准；添加应用不会授予长期批准。', 'Current desktop tasks stop. Removing an app revokes its persistent approval; adding one never grants it.') },
      ];
      return { preview: { title: t('确认桌面控制设置', 'Confirm Desktop Control settings'), fields },
        execute: (_?: string, current = context) => change(() => writeDesktopSettings(file, config, revision), current) };
    }
    if (action === 'revoke' && Object.keys(values).every(k => k === 'revision' || k === 'bundle')) {
      const bundle = values.bundle ?? 'all';
      if (typeof bundle !== 'string' || (bundle === 'all' ? !grants.length : !grants.includes(bundle))) throw Error('Unknown approval');
      return { preview: { title: t('撤销长期批准并停止当前桌面任务', 'Revoke persistent approval and stop current desktop tasks'),
        fields: [{ label: t('应用', 'Applications'), value: bundle === 'all' ? t('全部', 'All') : bundle }] },
        execute: (_?: string, current = context) => change(() => revokeDesktopGrant(file, bundle, revision), current) };
    }
    throw Error('Unsupported desktop configuration action');
  } };
}

export default async function activate(ctx: any) {
  if (!ctx.services?.interactions?.register || !ctx.signal) throw Error('Desktop configuration requires an alpha host with plugin resources');
  const file = desktopStateFile(ctx.services.dataDirectory);
  const end = bindDesktopApplication(file, ctx.signal);
  try {
    const unregister = ctx.services.interactions.register('desktop-settings', desktopSettingsResource(file, ctx.signal));
    return { async stop() { try { unregister(); } finally { await end(); } } };
  } catch (error) { await end(); throw error; }
}
