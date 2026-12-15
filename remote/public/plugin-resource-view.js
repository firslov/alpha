const node = (tag, cls = '', text) => { const e = document.createElement(tag); e.className = cls; if (text !== undefined)
    e.textContent = text; return e; };
const lang = { value: 'zh' };
const local = (zh, en) => lang.value === 'zh' ? zh : en;
const fieldId = v => typeof v === 'string' && /^[a-z][a-zA-Z0-9-]{0,79}$/.test(v);
let noticeSequence = 0;
const id = v => typeof v === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(v);
const text = (v, max = 8000) => typeof v === 'string' && v.length <= max;
export function validateResourceView(v) {
    if (!v || JSON.stringify(v).length > 262144 || !Array.isArray(v.rows) || v.rows.length > 100 || !Array.isArray(v.actions) || v.actions.length > 8)
        throw Error('Invalid plugin view');
    const action = a => { if (!a || !id(a.id) || !text(a.label, 120) || !a.values || typeof a.values !== 'object' || Array.isArray(a.values))
        throw Error('Invalid plugin action'); };
    if (v.openConversation !== undefined && (!text(v.openConversation,100) || !/^[-a-zA-Z0-9]+$/.test(v.openConversation)))
        throw Error('Invalid conversation reference');
    v.actions.forEach(action);
    if (v.manage !== undefined && typeof v.manage !== 'boolean') throw Error('Invalid resource options');
    if (v.toggle !== undefined && (!v.toggle || !text(v.toggle.label,120) || typeof v.toggle.checked !== 'boolean' || !id(v.toggle.action) || (v.toggle.status !== undefined && !text(v.toggle.status,160))))
        throw Error('Invalid resource toggle');
    for (const r of v.rows) {
        if (r.conversationId !== undefined && (!text(r.conversationId, 100) || !/^[-a-zA-Z0-9]+$/.test(r.conversationId)))
            throw Error('Invalid conversation reference');
        if (!text(r.title, 200) || !text(r.detail ?? '') || !text(r.status ?? '', 300) || !Array.isArray(r.actions) || r.actions.length > 8)
            throw Error('Invalid plugin row');
        r.actions.forEach(action);
        if (r.primaryAction !== undefined && !id(r.primaryAction))
            throw Error('Invalid primary resource action');
    }
    if (v.form) {
        if (!id(v.form.action) || !Array.isArray(v.form.fields) || v.form.fields.length > 20 || !text(v.form.submit, 100) || !v.form.values || typeof v.form.values !== 'object')
            throw Error('Invalid plugin form');
        const ids = new Set();
        for (const f of v.form.fields) {
            if (!fieldId(f.id) || ids.has(f.id) || !text(f.label, 200) || !['text', 'password', 'textarea', 'number', 'select', 'checkbox', 'time', 'datetime-local'].includes(f.type) || !['string', 'number', 'boolean', 'undefined'].includes(typeof f.value))
                throw Error('Invalid plugin field');
            ids.add(f.id);
            if (f.when && (!fieldId(f.when.field) || !Array.isArray(f.when.values) || !f.when.values.every(v => text(v, 100))))
                throw Error('Invalid field condition');
            // The enclosing view size bounds option lists, including large live conversation catalogs.
            if (f.type === 'select' && (!Array.isArray(f.options) || !f.options.every(o => text(o.value, 200) && text(o.label, 200))))
                throw Error('Invalid plugin options');
        }
    }
    if (v.refresh !== undefined && typeof v.refresh !== 'boolean')
        throw Error('Invalid refresh policy');
    if (v.note !== undefined && !text(v.note))
        throw Error('Invalid plugin note');
    return v;
}

const workflowPage = a => a.id === 'browse' && ['current', 'ended'].includes(a.values.list) &&
    (a.values.page === undefined || typeof a.values.page === 'string' && /^\d{1,9}$/.test(a.values.page));
const progressCount = value => Number.isSafeInteger(value) && value >= 0;
const progressPage = value => value && progressCount(value.current) && progressCount(value.ended) &&
    (value.empty === undefined || ['empty', 'changed'].includes(value.empty)) &&
    (value.notice === undefined || text(value.notice));
const statusTone = value => ['neutral', 'active', 'attention', 'success'].includes(value);
// A row without a structured tone can still carry a legacy localized status.
const legacyWorkflowTone = status => /^(需在桌面确认|验收阻塞|等待返工|迭代已停止|任务结果待核对|已达上限)|用尽 .*次尝试|已达轮次上限/.test(status) ? 'attention' :
    ['进行中', '成员正在执行'].includes(status) ? 'active' : status.startsWith('已完成') ? 'success' : 'neutral';

/** Read-only workflow projection. Navigation uses the connector's existing browse actions. */
export function mountWorkflowProgress(container, request) {
    let view, position = { list: 'current', page: 0 }, busy = false;
    const abort = new AbortController();
    const toolbar = node('div', 'workflow-toolbar'), filters = node('div', 'workflow-filters');
    const notice = node('p', 'workflow-notice'), records = node('div', 'workflow-records');
    const pager = node('nav', 'workflow-pager'), pageLabel = node('span', 'workflow-page');
    filters.setAttribute('role', 'group'); filters.setAttribute('aria-label', '工作流列表');
    notice.setAttribute('role', 'status'); pager.setAttribute('aria-label', '工作流分页');
    const button = (label, cls, click) => {
        const b = node('button', cls, label); b.type = 'button'; b.addEventListener('click', click); return b;
    };
    const browse = a => {
        if (!a) return;
        void load({ action: 'browse', values: a.values });
    };
    const tabs = ['current', 'ended'].map(list => {
        const label = list === 'current' ? '当前计划' : '已结束';
        const b = button(label, 'workflow-filter', () => { if (position.list !== list) browse(targets[list]); });
        return { list, label, b };
    });
    const refresh = button('刷新', 'workflow-refresh', () => {
        if (targets.refresh) browse(targets.refresh);
        else if (!view || position.list === 'current' && position.page === 0) void load();
    });
    const previous = button('上一页', 'workflow-page-button', () => browse(targets.previous));
    const next = button('下一页', 'workflow-page-button', () => browse(targets.next));
    let targets = {};
    filters.append(...tabs.map(t => t.b)); toolbar.append(filters, refresh);
    pager.append(previous, pageLabel, next); container.append(toolbar, notice, records, pager);
    const updateControls = () => {
        const actions = view?.actions.filter(workflowPage) ?? [];
        const page = a => Number(a.values.page ?? 0);
        const same = actions.filter(a => a.values.list === position.list);
        targets = { previous: same.find(a => page(a) < position.page), next: same.find(a => page(a) > position.page),
            refresh: same.find(a => page(a) === position.page) };
        const meta = view?.progressPage;
        const note = meta ? undefined : view?.note?.match(/^(当前计划|已结束) · (\d+) 项(?: · (.*))?$/);
        for (const { list, label, b } of tabs) {
            const selected = list === position.list;
            targets[list] = actions.find(a => a.values.list === list && page(a) === 0);
            const count = meta ? meta[list] : selected && note?.[1] === label ? note[2] : !selected ?
                targets[list]?.label.match(/[（(](\d+)[）)]$/)?.[1] : undefined;
            b.replaceChildren(node('span', '', label), ...(count !== undefined ? [node('span', 'workflow-count', String(count))] : []));
            b.setAttribute('aria-label', count !== undefined ? `${label}（${count}）` : label);
            b.setAttribute('aria-pressed', String(selected)); b.disabled = !selected && !targets[list];
        }
        refresh.hidden = Boolean(view && !targets.refresh && (position.list !== 'current' || position.page !== 0));
        pager.hidden = !targets.previous && !targets.next;
        previous.disabled = !targets.previous; next.disabled = !targets.next;
        pageLabel.textContent = `第 ${position.page + 1} 页`;
        return note;
    };
    const render = () => {
        const active = document.activeElement;
        const note = updateControls();
        const meta = view.progressPage;
        const summary = meta ? meta.notice ?? '' :
            note?.[3]?.split(' · ').filter(s => s !== '暂无记录' && s !== '此页已变化').join(' · ') ?? (note ? '' : view.note || '');
        const rows = view.rows.map(r => {
            const row = node('article', 'workflow-record'), head = node('div', 'workflow-record-head');
            head.append(node('h3', 'workflow-record-title', r.title));
            if (r.status) {
                const status = node('span', 'workflow-record-status', r.status);
                status.dataset.tone = r.statusTone ?? legacyWorkflowTone(r.status); head.append(status);
            }
            row.append(head);
            if (r.detail) row.append(node('p', 'workflow-record-detail', r.detail));
            return row;
        });
        if (rows.length) records.replaceChildren(...rows);
        else {
            const empty = node('div', 'workflow-empty'), ended = position.list === 'ended';
            const stale = meta ? meta.empty === 'changed' : note?.[3]?.startsWith('此页已变化');
            empty.append(node('h3', '', stale ? '本页记录已变化' : ended ? '暂无已结束计划' : '暂无当前计划'),
                node('p', '', stale ? '请返回上一页查看剩余计划。' : ended ? '已完成、停止或被接替的计划会显示在这里。' : '可以切换到「已结束」查阅以往的计划。'));
            records.replaceChildren(empty);
        }
        notice.textContent = summary;
        if (active && container.contains(active) && (active.disabled || active.hidden || (pager.hidden && pager.contains(active))))
            tabs.find(t => t.list === position.list).b.focus({ preventScroll: true });
    };
    const load = async body => {
        if (busy || abort.signal.aborted) return;
        busy = true;
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]);
        container.setAttribute('aria-busy', 'true'); notice.dataset.error = 'false'; notice.textContent = view ? '正在刷新…' : '正在读取工作流…';
        try {
            const data = await request(body, signal);
            signal.throwIfAborted();
            if (data.confirmation || data.view?.form || data.view?.toggle) throw Error('工作流仅支持浏览');
            const next = validateResourceView(data.view);
            if ((next.progressPage !== undefined && !progressPage(next.progressPage)) ||
                next.rows.some(r => r.statusTone !== undefined && !statusTone(r.statusTone)))
                throw Error('Invalid workflow presentation');
            view = next;
            if (body) position = { list: body.values.list, page: Number(body.values.page ?? 0) };
            render();
        } catch (error) {
            if (!abort.signal.aborted) {
                notice.dataset.error = 'true';
                notice.textContent = signal.aborted ? '读取超时，请手动刷新本页。' : error.message || '无法读取工作流';
            }
        } finally {
            busy = false;
            if (!abort.signal.aborted) container.removeAttribute('aria-busy');
        }
    };
    updateControls(); void load();
    return () => { abort.abort(); toolbar.remove(); notice.remove(); records.remove(); pager.remove(); container.removeAttribute('aria-busy'); };
}

/** Generic bounded records/forms/actions; all content is text, never plugin HTML. */
export function mountResource(container, feature, resourceId, options = {}) {
    const base = `/api/plugin-resources/${encodeURIComponent(feature.pluginId)}/${encodeURIComponent(resourceId)}`;
    let disposed = false, busy = false, refreshing = true, view, editing = false, epoch = 0;
    let reviewDialog = null;
    const noticeId = 'resource-toggle-status-' + (++noticeSequence);
    const restoreToggleFocus = () => queueMicrotask(() => {
        // Replacing a switch or removing its dialog loses focus. Restore only
        // while focus is unclaimed; a late response must not steal it elsewhere.
        if (options.inlineToggle && !disposed && !reviewDialog && document.activeElement === document.body)
            content.querySelector('button:not(:disabled)')?.focus();
    });
    const closeReview = () => { const d=reviewDialog, focused=d?.contains(document.activeElement); reviewDialog=null; if(d?.contains(feedback))container.append(feedback); d?.remove(); if(focused)restoreToggleFocus(); };
    const abort = new AbortController();
    const feedback = node('p', 'plugins-message');
    feedback.setAttribute('role', 'status');
    feedback.setAttribute('aria-live', 'polite');
    const content = node('div', 'extension-resource');
    container.append(content, feedback);
    if(options.inlineToggle)container.classList.add('resource-toggle-host');
    const request = async (body) => {
        // Only reads get a deadline: an uncertain mutation must never be retried as a read.
        const deadline = body ? null : new AbortController();
        const timer = deadline ? setTimeout(() => deadline.abort(new Error(local('读取超时，稍后自动重试', 'Read timed out; retrying shortly'))), 15000) : undefined;
        try {
            const signal = deadline ? AbortSignal.any([abort.signal, deadline.signal]) : abort.signal;
            if(options.request) return await options.request(body,signal);
            const response = await fetch(base, { signal, method: body ? 'POST' : 'GET', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
            const data = await response.json();
            if (!response.ok)
                throw Error(data.error || 'Plugin unavailable');
            return data;
        }
        finally {
            clearTimeout(timer);
        }
    };
    const button = (a) => { const b = node('button', 'p-btn extension-resource-action', a.label); b.type = 'button'; b.addEventListener('click', () => void send({ action: a.id, values: a.values })); return b; };
    const display = data => {
        if (disposed)
            return;
        feedback.textContent = '';
        if (data.confirmation) {
            editing = true;
            let target=content;
            if(options.inlineToggle){
                closeReview();
                const d=node('dialog','resource-toggle-confirm');reviewDialog=d;
                target=node('div','extension-resource resource-toggle-review');
                target.tabIndex=0;
                target.setAttribute('role','region');
                target.setAttribute('aria-label',local('授权说明','Authorization summary'));
                d.addEventListener('keydown',event=>event.stopPropagation());
                d.addEventListener('cancel',event=>{event.preventDefault();if(!busy){closeReview();editing=false;render(view);}});
            } else content.replaceChildren();
            const p = data.confirmation.preview;
            const title = node('h3', 'extension-resource-title', p.title);
            title.id = noticeId + '-title';
            if (!reviewDialog) target.append(title);
            const review = fields => {
                const dl = node('dl', 'extension-resource-review');
                for (const f of fields) dl.append(node('dt', '', f.label), node('dd', '', f.value));
                return dl;
            };
            target.append(review(p.fields));
            if (Array.isArray(p.details) && p.details.length) {
                const details = node('details', 'extension-authorization-details');
                details.append(node('summary', '', local('授权详情', 'Authorization details')), review(p.details));
                target.append(details);
            }
            const actions = node('div', 'extension-resource-actions extension-resource-confirm');
            const yes = node('button', 'p-btn-primary', local('确认', 'Confirm')), no = node('button', 'p-btn', local('取消', 'Cancel'));
            yes.type = no.type = 'button';
            yes.addEventListener('click', () => void send({ confirm: data.confirmation.id }));
            no.addEventListener('click', () => { closeReview(); editing = false; render(view); });
            actions.append(no, yes);
            if (reviewDialog) {
                const footer = node('div', 'resource-toggle-footer');
                footer.append(feedback, actions);
                reviewDialog.setAttribute('aria-labelledby', title.id);
                reviewDialog.append(title, target, footer);
                document.body.append(reviewDialog);
                reviewDialog.showModal();
            } else target.append(actions);
            yes.focus({ preventScroll: !!reviewDialog });
            return;
        }
        const next = validateResourceView(data.view);
        closeReview();
        if (!editing && view && JSON.stringify(next) === JSON.stringify(view))
            return;
        view = next;
        render(view);
    };
    const send = async (body) => {
        if (busy || disposed)
            return;
        const focused = content.contains(document.activeElement) || reviewDialog?.contains(document.activeElement);
        busy = true;
        ++epoch;
        feedback.textContent = '';
        content.setAttribute('aria-busy', 'true');
        for (const e of [...content.querySelectorAll('button,input,select,textarea'),...(reviewDialog?.querySelectorAll('button,input,select,textarea')??[])])
            e.disabled = true;
        try {
            const data = await request(body);
            busy = false;
            display(data);
            if (!disposed && !data.confirmation && data.view?.openConversation && options.onComplete)
                await options.onComplete(data.view.openConversation);
        }
        catch (e) {
            if (!disposed) {
                feedback.textContent = e.message;

            }
        }
        finally {
            busy = false;
            content.removeAttribute('aria-busy');
            // An unchanged response may reuse the DOM; restore only applicable controls.
            for (const el of [...content.querySelectorAll('button,input,select,textarea'),...(reviewDialog?.querySelectorAll('button,input,select,textarea')??[])])
                el.disabled = el.dataset.unavailable === 'true' || (!!reviewDialog && content.contains(el)) || !!el.closest('label[hidden]');
            if (focused) restoreToggleFocus();
        }
    };
    const render = v => {
        if (!v || disposed)
            return;
        const focused = content.contains(document.activeElement);
        content.replaceChildren();
        editing = !!v.form || v.refresh === false;
        if(options.inlineToggle){
            if(v.toggle){
                const a=v.actions.find(a=>a.id===v.toggle.action),b=node('button','resource-inline-toggle');
                b.type='button';b.setAttribute('role','switch');b.setAttribute('aria-label',v.toggle.label);b.setAttribute('aria-checked',String(v.toggle.checked));
                b.disabled=!a;b.dataset.unavailable=String(!a);
                b.title=v.toggle.label+' · '+local(v.toggle.checked?'已开启':'已关闭',v.toggle.checked?'On':'Off')+(v.toggle.status?' · '+v.toggle.status:'')+(!a?' · '+(v.note||local('当前不可更改','Currently unavailable')):'');
                b.addEventListener('click',()=>{if(a)void send({action:a.id,values:a.values});});
                content.append(b);
                if(v.manage && options.onManage && v.actions.some(a=>a.id!==v.toggle.action)) {
                    const manage=node('button','resource-inline-setup resource-inline-manage','···');
                    manage.type='button';manage.setAttribute('aria-label',local('对话选项','Conversation options'));manage.setAttribute('aria-haspopup','dialog');
                    manage.onclick=()=>options.onManage();
                    content.append(manage);
                }
                if(v.toggle.status){
                    const status=node('span','resource-inline-status',v.toggle.status);status.id=noticeId;status.setAttribute('role','status');status.setAttribute('aria-live','polite');
                    b.setAttribute('aria-describedby',noticeId);content.append(status);
                }
            }else{
                const b=node('button','resource-inline-setup','···');b.type='button';b.setAttribute('aria-label',local('设置对话','Set up conversation'));b.onclick=()=>options.onManage?.();content.append(b);
            }
            if (focused) restoreToggleFocus();
            return;
        }
        const actions = node('div', 'extension-resource-actions');
        for (const [index, a] of v.actions.entries()) {
            const control = button(a);
            if (index === 0 && v.actions.length > 1) control.classList.replace('p-btn', 'p-btn-primary');
            actions.append(control);
        }
        content.append(actions);
        if (v.note)
            content.append(node('p', 'extension-text extension-resource-note', v.note));
        if (v.form) {
            const form = node('form', 'extension-resource-form'), controls = new Map(), conditions = [];
            const advanced = node('details', 'extension-resource-advanced');
            advanced.append(node('summary', '', local('高级选项', 'Advanced')));
            for (const f of v.form.fields) {
                const label = node('label', 'plugin-config-label', f.label), control = node(f.type === 'textarea' ? 'textarea' : f.type === 'select' ? 'select' : 'input', 'p-input extension-field');
                if (f.type === 'select')
                    for (const o of f.options) {
                        const opt = node('option', '', o.label);
                        opt.value = o.value;
                        control.append(opt);
                    }
                else if (f.type !== 'textarea')
                    control.type = f.type;
                if (f.type === 'checkbox')
                    control.checked = f.value === true;
                else
                    control.value = f.type === 'password' ? '' : String(f.value ?? '');
                if(f.type === 'password') control.autocomplete = 'current-password';
                if (f.type === 'textarea') {
                    control.rows = 4;
                    control.maxLength = 8000;
                }
                label.append(control);
                (f.advanced ? advanced : form).append(label);
                controls.set(f.id, { control, type: f.type });
                if (f.when)
                    conditions.push({ label, when: f.when });
            }
            const visibility = () => {
                for (const { label, when } of conditions) {
                    label.hidden = !when.values.includes(String(controls.get(when.field)?.control.value));
                    // Hidden alternatives must not participate in browser form validation.
                    for (const control of label.querySelectorAll('input,select,textarea'))
                        control.disabled = label.hidden || busy;
                }
            };
            form.addEventListener('change', visibility);
            visibility();
            if (advanced.children.length > 1)
                form.append(advanced);
            const save = node('button', 'p-btn-primary', v.form.submit);
            save.type = 'submit';
            form.append(save);
            form.addEventListener('submit', e => { e.preventDefault(); for (const f of v.form.fields) {
                const { control, type } = controls.get(f.id);
                f.value = type === 'checkbox' ? control.checked : control.value;
            } const values = { ...v.form.values }; for (const [key, { control, type }] of controls)
                values[key] = type === 'checkbox' ? control.checked : type === 'number' ? Number(control.value) : control.value; void send({ action: v.form.action, values }); });
            content.append(form);
        }
        const rows = node('div', 'extension-resource-rows');
        for (const r of v.rows) {
            const row = node('article', 'extension-resource-row');
            row.append(node('h3', 'extension-resource-title', r.title));
            if (r.detail)
                row.append(node('p', 'extension-resource-detail', r.detail));
            if (r.status)
                row.append(node('p', 'extension-resource-status', r.status));
            if (r.conversationId) {
                const link = node('a', 'extension-resource-link', local('查看对话', 'Open conversation'));
                link.href = '/' + encodeURIComponent(r.conversationId);
                if(options.openConversation) link.addEventListener('click',e=>{e.preventDefault();options.openConversation(r.conversationId);});
                row.append(link);
            }
            // Reference an existing action; presentation never adds authority.
            const primary = r.actions.find(a => a.id === r.primaryAction);
            if (primary) row.append(button(primary));
            const secondary = r.actions.filter(a => a !== primary);
            const menu = node('details', 'extension-resource-menu');
            const summary = node('summary', '', local('更多', 'More'));
            menu.append(summary);
            const menuActions = node('div', 'extension-resource-menu-actions');
            for (const a of secondary)
                menuActions.append(button(a));
            menu.append(menuActions);
            if (secondary.length)
                row.append(menu);
            rows.append(row);
        }
        content.append(rows);
    };
    const refresh = async () => {
        if (disposed || busy || refreshing || editing || document.hidden || container.closest('[hidden]'))
            return;
        refreshing = true;
        const token = ++epoch;
        try {
            const data = await request();
            if (token === epoch && !busy && !editing)
                display(data);
        }
        catch (e) {
            // Errors belong to the same request generation as successful snapshots.
            if (!disposed && token === epoch && !busy && !editing)
                feedback.textContent = e.message;
        }
        finally {
            refreshing = false;
        }
    };
    // Initial load even while the drawer is closed; refresh only visible idle views.
    const initial = ++epoch;
    void request().then(data => { if (initial === epoch)
        display(data); }).catch(e => { if (!disposed && initial === epoch)
        feedback.textContent = e.message; }).finally(() => { refreshing = false; });
    const timer = setInterval(() => void refresh(), 5000);
    return () => { disposed = true; ++epoch; abort.abort(); clearInterval(timer); closeReview(); content.remove(); feedback.remove(); };
}
