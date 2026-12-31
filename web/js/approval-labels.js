import { lang, t } from './i18n.js';

export function formatApprovalTime(seconds) {
  const minutes = seconds >= 120;
  return t(minutes ? 'approval.minutes' : 'approval.seconds', { n: minutes ? Math.ceil(seconds / 60) : seconds });
}
function hostTitle(title) {
  const parts = String(title || '').split(' / ');
  return parts.length === 2 ? parts[lang.peek() === 'zh' ? 0 : 1] : String(title || '');
}
export function presentApproval(card, p) {
  const source = p.sourceName || t('approval.host');
  const items = Array.isArray(p.items) ? p.items : [];
  const browser = p.browser;
  let heading = p.title || t('approval.operation');
  if (p.debugResume === true && p.explicit) {
    const zh = lang.peek() === 'zh';
    heading = hostTitle(p.title);
    const desc = card.querySelector('.permission-desc');
    if (desc) desc.textContent = zh ? '子代理仅检查所列范围，测试在受限环境运行。文件修改仍需遵守原有授权。' : 'Inspect listed paths and run listed tests in isolation. Existing write permissions still apply.';
    const root = card.querySelector('.approval-items');
    if (root) {
      root.classList.add('approval-debug');
      const title = root.querySelector('strong');
      if (title) title.hidden = true;
      const labels = {Directory:'工作目录',Goal:'目标',Rounds:'轮次上限',Paths:'检查范围',Tests:'测试','scan agent':'扫描代理','verify agent':'验证代理','fix agent':'修复代理'};
      for (const dt of root.querySelectorAll('dt')) {
        const field = dt.dataset.field ??= dt.textContent;
        if (field === 'Project') {
          const details = document.createElement('details');
          const summary = document.createElement('summary');
          details.append(summary,document.createTextNode(dt.nextElementSibling.textContent));
          root.append(details); dt.nextElementSibling.remove(); dt.remove();
        } else dt.textContent = zh && Object.hasOwn(labels,field) ? labels[field] : field;
      }
      const summary = root.querySelector('summary');
      if (summary) summary.textContent = zh ? '项目编号' : 'Project ID';
    }
  } else if (browser && ['open', 'click', 'fill', 'write', 'upload', 'download'].includes(browser.action)) {
    heading = t('approval.' + browser.action, { source, origin: browser.origin });
    // Collapse only the original URL. The destination, submitted values, effects
    // and scope remain visible before the user decides.
    const root = card.querySelector('.approval-items');
    const sectionTitle = root?.querySelector('section > strong');
    if (sectionTitle && items.length === 1) sectionTitle.hidden = true;
    const field = root?.querySelector('dt');
    if (field?.textContent === 'URL') {
      const url = field.nextElementSibling;
      const details = document.createElement('details');
      details.className = 'approval-url';
      const summary = document.createElement('summary');
      summary.dataset.i18n = 'approval.fullUrl';
      details.append(summary, document.createTextNode(url.textContent));
      field.parentElement.after(details);
      url.remove(); field.remove();
    }
    if (browser.action === 'open' && p.scope === 'site') {
      let purpose = card.querySelector('.permission-purpose');
      if (!purpose) {
        purpose = document.createElement('p');
        purpose.className = 'permission-purpose';
        card.querySelector('.permission-head').after(purpose);
        const access = root?.querySelector('dt');
        if (access?.textContent === '权限 / Access') {
          access.nextElementSibling.remove(); access.remove();
        }
      }
      purpose.textContent = t('approval.readPurpose');
    }
    const summary = root?.querySelector('.approval-url summary');
    if (summary) summary.textContent = t('approval.fullUrl');
  } else if (p.explicit && p.scope === 'once' && items.length) {
    const first = items[0];
    const target = first.fields?.find(f => ['对话 / Conversation', '名称 / Name', '项目 / Project'].includes(f.label));
    const action = items.length > 1 ? t('approval.batch', { n: items.length })
      : [hostTitle(first.title), target?.value].filter(Boolean).join(' · ');
    heading = t('approval.request', { source, action });
  }
  if (!p.explicit && p.kind && p.kind !== 'unknown') {
    let details = card.querySelector('.permission-kind-details');
    if (!details) {
      details = document.createElement('details');
      details.className = 'approval-url permission-kind-details';
      const summary = document.createElement('summary');
      details.append(summary, document.createTextNode(String(p.kind)));
      card.querySelector('.permission-actions').before(details);
    }
    details.querySelector('summary').textContent = t('approval.kind');
  }
  card.querySelector('.permission-label').textContent = heading;
  card.setAttribute('aria-label', heading);
  const approve = card.querySelector('.approve span');
  const key = { daily7:'approval.seven', site:'approval.site', once:'approval.once' }[p.scope];
  if (approve) approve.textContent = t(key || 'permission.approve');
  card.querySelector('.deny span').textContent = t('permission.deny');
  const all = card.querySelector('.approve-all');
  if (all) {
    const confirming = all.classList.contains('confirming');
    all.title = p.desktopApplication
      ? t('permission.desktop_always_hint', { app: p.desktopApplication })
      : p.acpExtendedOption || t('permission.approve_all_hint');
    all.querySelector('span').textContent = p.desktopApplication
      ? t(confirming ? 'permission.desktop_always_confirm' : 'permission.desktop_always')
      : p.acpExtendedOption
      ? confirming ? t('permission.confirmOption', { name: p.acpExtendedOption }) : p.acpExtendedOption
      : t(confirming ? 'permission.approve_all_confirm' : 'permission.approve_all');
    if (p.explicit && p.collaboration === true) {
      all.title = t('approval.collaborationHint');
      let hint = card.querySelector('.collaboration-hint');
      if (!hint) {
        hint = document.createElement('div');
        hint.className = 'permission-desc collaboration-hint';
        card.querySelector('.permission-actions').before(hint);
      }
      hint.textContent = all.title;
      all.querySelector('span').textContent = t('approval.collaboration');
    } else if (p.debugResume === true) {
      const zh = lang.peek() === 'zh';
      all.title = zh ? '允许本次及 10 分钟内同一调试的一次继续，不含新任务或写入授权。' : 'Allow this run and one resume within 10 minutes. No new runs or write grants.';
      all.querySelector('span').textContent = zh ? (confirming ? '确认授权继续一次' : '允许本次及 10 分钟内继续一次') : (confirming ? 'Confirm one resume' : 'Allow + one resume in 10 min');
    }
  }
  const note = card.querySelector('.permission-timeout-note');
  if (note) note.textContent = t('permission.timeout_note');
}

// A host result supersedes a local timeout or historical replay label.
export function showApprovalResult(card, outcome) {
  const approved = outcome === 'approved';
  clearInterval(card._timer);
  card._disarm?.();
  card.classList.remove('timeout');
  card.classList.add('decided');
  card.classList.toggle('allowed', approved);
  card.classList.toggle('blocked', outcome === 'denied');
  card.querySelectorAll('.permission-btn').forEach(button => { button.disabled = true; });
  card.querySelector('.permission-countdown')?.remove();
  card.querySelector('.permission-timeout-note')?.remove();
  let status = card.querySelector('.permission-status');
  if (!status) {
    status = document.createElement('span');
    status.className = 'permission-status';
    card.querySelector('.permission-actions-right')?.appendChild(status);
  }
  status.dataset.i18n = { approved: 'permission.granted', denied: 'permission.refused', unconfirmed: 'permission.unconfirmed' }[outcome] || 'permission.handled';
  status.textContent = t(status.dataset.i18n);
}
