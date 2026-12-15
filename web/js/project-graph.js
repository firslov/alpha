import { lang, t } from './i18n.js';
import { allSessions } from './store.js';
import { projectSessionStatus } from './project-status.js';

const label = key => t('projects.graph.' + key);
const unknown = () => t('projects.usage.unknown');
const states = new Set(['waiting', 'ready', 'running', 'queued', 'review', 'accepted', 'revise', 'blocked', 'failed']);
const count = n => Number.isSafeInteger(n) && n >= 0;
const key = s => typeof s === 'string' && s.length > 0;
const keys = a => Array.isArray(a) && a.every(key) && new Set(a).size === a.length;

// Never present a partial sum as the step total, or choose between duplicate receipts.
function tokenTotal(step, usage, project) {
  if (!usage || (usage.completeMembers && !usage.completeMembers.has(step.member)) || !project.sessionIds.includes(step.member) ||
      !keys(step.taskIds) || !step.taskIds.length ||
      step.taskIds.length !== step.attempts) return unknown();
  let total = 0;
  for (const id of step.taskIds) {
    const rows = usage.tasks.get(id);
    if (rows?.length !== 1) return unknown();
    const { memberId, input, output } = rows[0];
    if (memberId !== step.member || !count(input) || !count(output)) return unknown();
    total += input + output;
  }
  return count(total) ? total.toLocaleString() : unknown();
}

// Longest path in the DAG. A predecessor at depth d-1 witnesses each level.
function layout(plan) {
  if (!key(plan.work) || !key(plan.owner) || !Array.isArray(plan.steps) || !keys(plan.steps.map(s => s.id))) throw Error();
  const nodes = new Map(plan.steps.map(step => [step.id, { step }]));
  const levels = [];
  function visit(node) {
    if (!node || node.visiting) throw Error();
    if (node.depth !== undefined) return node.depth;
    const { dependsOn, member } = node.step;
    if (!keys(dependsOn) || !(member === null || key(member))) throw Error();
    node.visiting = true;
    let depth = 0;
    for (const id of dependsOn) {
      const parent = nodes.get(id), next = visit(parent) + 1;
      if (next > depth) { depth = next; node.parent = parent; }
    }
    node.visiting = false;
    node.depth = depth;
    (levels[depth] ??= []).push(node);
    return depth;
  }
  for (const node of nodes.values()) visit(node);
  for (let n = levels.at(-1)?.[0]; n; n = n.parent) n.critical = true;
  return { levels, nodes };
}

function connect(board, nodes) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  board.prepend(svg);
  let skips = 0;
  for (const target of nodes.values()) for (const id of target.step.dependsOn) {
    if (target.depth > nodes.get(id).depth + 1) skips++;
  }
  const spacing = Math.min(6, 12 / Math.max(1, skips - 1));
  const observer = new ResizeObserver(() => {
    const paths = [];
    let lane = 0;
    for (const target of nodes.values()) for (const id of target.step.dependsOn) {
      const source = nodes.get(id), a = source.card, b = target.card;
      const x = a.offsetLeft + a.offsetWidth / 2, y = a.offsetTop + a.offsetHeight;
      const u = b.offsetLeft + b.offsetWidth / 2, v = b.offsetTop;
      let route;
      if (target.depth === source.depth + 1) {
        route = `C${x} ${v - 8} ${u} ${y + 8} ${u} ${v}`;
      } else {
        // Separate both turns as well as the vertical run in the left gutter.
        const offset = (lane++ - (skips - 1) / 2) * spacing;
        route = `V${y + 12 + offset} H${10 + offset} V${v - 12 - offset} H${u} V${v}`;
      }
      const path = document.createElementNS(svg.namespaceURI, 'path');
      path.setAttribute('d', `M${x} ${y} ${route} m-4 -6 l4 6 4 -6`);
      if (target.critical && target.parent === source) {
        path.classList.add('critical'); paths.push(path);
      } else paths.unshift(path);
    }
    svg.replaceChildren(...paths);
  });
  observer.observe(board);
  for (const n of nodes.values()) observer.observe(n.card);
  return observer;
}

export function mountGraph(view, getProject, read, el, button) {
  const { node, content, heading, close } = view;
  node.classList.add('project-graph-dialog');
  const refresh = button('', () => update(true));
  close.before(refresh);
  const body = el('div', 'graph-body');
  content.append(body);
  const controller = new AbortController();
  let graph, usage, usageError, pending, fingerprint, usagePending = false;
  let localOnly = false;
  let savedScroll;
  const observers = [];
  function disconnect() { for (const observer of observers.splice(0)) observer.disconnect(); }

  function draw() {
    if (!node.open) return;
    const project = getProject();
    if (!project) { node.close(); return; }
    const ids = new Set(project.sessionIds);
    const members = new Map(allSessions.peek().filter(s => ids.has(s.instanceId))
      .map(s => [s.instanceId, [s.title, projectSessionStatus(s)]]));
    const snapshot = JSON.stringify([project.name, project.sessionIds, [...members], { graph }, localOnly, usageError, t('projects.graph')]);
    if (snapshot === fingerprint) return;
    fingerprint = snapshot;
    const describe = id => {
      if (id === null) return label('local');
      const [name, status] = members.get(id) || [];
      return `${name || id} · ${status ? t('projects.status.' + status) : unknown()}`;
    };
    heading.textContent = t('projects.graph');
    close.setAttribute('aria-label', t('close'));
    refresh.textContent = t('refresh');
    // Keep one snapshot across error redraws; never sample the error placeholder.
    const { top, left } = savedScroll ?? {
      top: body.scrollTop,
      left: new Map([...body.querySelectorAll('.graph-scroll')].map(s => [s.dataset.planKey, s.scrollLeft]))
    };
    savedScroll = graph ? undefined : { top, left };
    disconnect();
    body.replaceChildren(el('strong', '', project.name));
    if (!graph) {
      const message = localOnly
        ? (lang.value === 'zh' ? '工作流图仅本机可用。' : 'The workflow graph is only available locally.')
        : graph === null ? label('error') : t('loading');
      body.append(el('p', '', message)); return;
    }
    body.append(el('p', 'usage-note graph-legend', label('legend')), el('p', 'usage-note', label('scope')));
    if (graph.partial || usage?.assignmentsPartial) body.append(el('span', 'usage-warning', t('projects.usage.partial')));
    if (usageError) body.append(el('span', 'usage-warning', t('projects.usage.error')));
    // Membership can change before the next graph response arrives.
    const plans = graph.plans.filter(plan => ids.has(plan?.owner));
    if (!plans.length) body.append(el('p', '', label('empty')));
    for (const plan of plans) {
      const section = el('section', 'graph-plan');
      body.append(section);
      try {
        const { levels, nodes } = layout(plan);
        const title = el('h3', '', plan.work);
        if (count(plan.round)) title.append(el('span', '', `${t('projects.usage.round')} ${plan.round}${count(plan.maxRounds) ? ' / ' + plan.maxRounds : ''}`));
        section.append(title, el('div', 'usage-note', `${label('owner')}: ${describe(plan.owner)}`));
        if (!levels.length) { section.append(el('p', '', label('empty'))); continue; }
        const scroll = el('div', 'graph-scroll'), board = el('div', 'graph-board');
        section.append(scroll); scroll.append(board);
        for (const level of levels) {
          const row = el('div', 'graph-level');
          board.append(row);
          for (const n of level) {
            const s = n.step, removed = s.member !== null && !ids.has(s.member);
            const state = !removed && states.has(s.state) ? s.state : 'unknown';
            const card = n.card = el('article', 'graph-step' + (n.critical ? ' critical' : ''));
            card.dataset.state = state;
            const member = removed ? null : s.member;
            const assignee = member === null && state === 'unknown' ? unknown() : describe(member);
            card.title = member || assignee;
            const head = el('div', 'graph-step-head');
            head.append(el('strong', '', s.id), el('span', '', state === 'unknown' ? unknown() : label(state)));
            card.append(head, el('div', '', assignee));
            if (s.dependsOn.length) card.append(el('div', 'usage-note', `${label('after')}: ${s.dependsOn.join(', ')}`));
            card.append(el('footer', '', `${label('attempts')}: ${count(s.attempts) ? s.attempts : unknown()} · Token: ${tokenTotal(s, usage, project)}`));
            row.append(card);
          }
        }
        scroll.dataset.planKey = JSON.stringify([plan.owner, plan.work]);
        scroll.scrollLeft = left.get(scroll.dataset.planKey) ?? (scroll.scrollWidth - scroll.clientWidth) / 2;
        observers.push(connect(board, nodes));
      } catch { section.replaceChildren(el('p', 'usage-warning', label('error'))); }
    }
    body.scrollTop = top;
  }

  function update(manual) {
    if (!node.open || pending || (manual ? refresh.disabled : localOnly || document.hidden)) return;
    const project = getProject();
    if (!project) return draw();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    pending = signal;
    if (manual) usagePending = true;
    refresh.disabled = true;
    read('graph', signal).then(data => {
      graph = data?.projectId === project.id && typeof data.partial === 'boolean' && Array.isArray(data.plans) ? data : null;
      localOnly = false;
    }).catch(error => {
      graph = null;
      localOnly = error?.status === 403;
    }).finally(() => {
      pending = null;
      refresh.disabled = usagePending;
      draw();
    });
    if (manual) read('usage', signal).then(data => {
      if (data?.projectId !== project.id || !Array.isArray(data.tasks)) throw Error();
      usage = {
        assignmentsPartial: data.assignmentsPartial === true,
        tasks: Map.groupBy(data.tasks, task => task?.taskId),
        completeMembers: data.members === undefined ? null : new Set(
          [...Map.groupBy(data.members, m => m?.id)]
            .filter(([id, rows]) => id && rows.length === 1 && rows[0].partial === false).map(([id]) => id))
      };
      usageError = false;
    }).catch(() => { usage = null; usageError = true; }).finally(() => {
      usagePending = false;
      refresh.disabled = !!pending;
      fingerprint = null; draw();
    });
  }
  document.addEventListener('langchange', draw, { signal: controller.signal });
  document.addEventListener('ash:project-sessions-refreshed', draw, { signal: controller.signal });
  node.addEventListener('close', () => { controller.abort(); disconnect(); }, { once: true });
  draw(); update(true);
  return { draw, poll: () => update(false) };
}
