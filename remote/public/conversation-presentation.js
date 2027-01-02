/* Shared verbatim with remote/public/conversation-presentation.js. Pure presentation and lifecycle rules; callers own session and transport state. */
(() => {
  // Event schema v1: completion means execution ended, not that the user's
  // overall task succeeded. A failed child/tool attempt never changes the
  // main turn's outcome. Legacy providers may express failure in any of
  // these fields; lightweight replay must retain them.
  function diagnosticState(result) {
    if (!result || typeof result !== 'object') return 'pending';
    if (result.cancelled === true) return 'cancelled';
    if (result.success === false || result.isError === true || result.error
      || (Number.isFinite(result.exitCode) && result.exitCode !== 0)) return 'failed';
    if (result.degraded === 'budget' || result.degraded === 'iterations') return 'partial';
    return 'ended';
  }

  // Replayed children can share an ID across launches. Only an untagged
  // legacy/recovery event may fall back to the latest outstanding launch.
  function childLaunch(active, id, name, toolId) {
    const group = active.get(id);
    if (name === 'subagent:started') {
      if (group?.some(row => !row.toolId || !toolId || row.toolId === toolId)) return;
      const row = { toolId };
      if (group) group.push(row);
      else active.set(id, [row]);
      return row;
    }
    if (!group) return;
    const index = toolId ? group.findIndex(row => !row.toolId || row.toolId === toolId) : group.length - 1;
    if (index < 0) return;
    const row = group[index];
    if (name === 'subagent:done') {
      group.splice(index, 1);
      if (!group.length) active.delete(id);
    }
    return row;
  }

  // Cleanup can emit processing-done after an error or cancellation. The
  // terminal outcome is sticky until an explicit new processing-start.
  function turnLifecycle(name, previous = '') {
    if (name === 'agent:processing-start') return { started: true, outcome: '' };
    if (name === 'agent:error') return { started: false, outcome: 'error' };
    if (name === 'agent:cancelled') return { started: false, outcome: 'stopped' };
    if (name === 'agent:processing-done') return { started: false,
      outcome: previous === 'error' || previous === 'stopped' ? previous : 'done' };
    return null;
  }

  // Async collaborators may outlive a normally completed main turn. A
  // stopped/failed turn never resumes its indicator because of late events.
  function activityState({ finished = '', sealed = false, pending = 0,
    thinking = false, delegated = 0, waiting = false } = {}) {
    const running = !finished ? !sealed || pending > 0 || thinking || delegated > 0
      : finished === 'done' && delegated > 0;
    return running ? waiting ? 'waiting' : 'running' : 'settled';
  }

  // Branch reconstruction timestamps describe the rebuild, not the original work.
  function activityTimestamp(meta) {
    if (!meta || /^hub:.*:branch:\d+$/.test(meta.id || '')) return null;
    const value = meta.ts;
    if ((typeof value !== 'number' && typeof value !== 'string') || value === '') return null;
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return null;
    const pad = n => String(n).padStart(2, '0');
    const label = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
    return { iso: date.toISOString(), label,
      title: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${label}` };
  }

  function renderActivityTime(node, value) {
    node.hidden = !value;
    node.textContent = value?.label || '';
    node.dateTime = value?.iso || '';
    node.title = value?.title || '';
  }

  function toolActivityKey(tool) {
    const name = tool?.name || tool?.toolName || '', kind = tool?.kind;
    if (name === 'conversation_wait') return 'activity.collaboration.wait';
    if (/^conversation_(send|read|list|task|deliver)$/.test(name)) return 'activity.delegating';
    if (kind === 'read' || /^(read|read_files?|locate_read|ls|list_files)$/.test(name)) return 'activity.reading';
    if (kind === 'search' || /^(grep|glob|search|web_search|web_fetch)$/.test(name)) return 'activity.searching';
    if (kind === 'edit' || kind === 'write' || /^(write|edit|write_file|edit_file|apply_patch)$/.test(name)) return 'activity.writing';
    return 'activity.working';
  }

  // Named operations take precedence: reconstructed branches report every kind as execute.
  const operations = {
    conversation_wait: ['collab', '等待协作结果', 'Wait for collaborators'],
    conversation_send: ['collab', '发送协作消息', 'Send collaboration message'],
    conversation_send_batch: ['collab', '批量发送协作消息', 'Send collaboration messages'],
    conversation_read: ['collab', '查看对话进展', 'Read conversation progress'],
    conversation_history: ['collab', '查看对话历史', 'Read conversation history'],
    conversation_list: ['collab', '查看项目成员', 'List project members'],
    conversation_task: ['collab', '查看协作结果', 'Read collaboration result'],
    conversation_deliver: ['collab', '提交协作成果', 'Submit collaboration result'],
    spawn_agent: ['collab', '启动子代理', 'Start subagent'],
    subagent_custom: ['collab', '启动子代理', 'Start subagent'],
    read: ['read', '读取文件', 'Read file'], read_file: ['read', '读取文件', 'Read file'],
    read_files: ['read', '读取文件', 'Read files'],
    locate_read: ['read', '定位并读取', 'Locate and read'],
    ls: ['read', '查看目录', 'List directory'], list_files: ['read', '查看目录', 'List directory'],
    grep: ['search', '搜索代码', 'Search code'], glob: ['search', '查找文件', 'Find files'],
    search: ['search', '搜索资料', 'Search sources'],
    web_search: ['search', '搜索网页', 'Search the web'], web_fetch: ['search', '读取网页', 'Read web page'],
    write: ['edit', '写入文件', 'Write file'], write_file: ['edit', '写入文件', 'Write file'],
    edit: ['edit', '编辑文件', 'Edit file'], edit_file: ['edit', '编辑文件', 'Edit file'],
    apply_patch: ['edit', '修改文件', 'Apply changes'], bash: ['exec', '运行命令', 'Run command'],
    workflow_python: ['exec', '运行 Python', 'Run Python'],
    workflow_debug: ['exec', '调试工作流', 'Debug workflow'],
    display_images: ['mcp', '展示图片', 'Show images'],
  };
  function namedOperation(name) {
    if (Object.hasOwn(operations, name)) return operations[name];
    if (/^desktop_/.test(name)) return ['desktop', '本机应用', 'Desktop app'];
    if (/^browser_/.test(name)) return ['browser', '浏览网页', 'Browse the web'];
    if (/^project_work_/.test(name)) return ['collab', '编排工作流', 'Orchestrate workflow'];
    if (/^(conversation_|project_management_)/.test(name)) return ['collab', '协作处理', 'Coordinate tasks'];
    if (/^workflow_/.test(name) || name === 'run_workflow') return ['exec', '运行工作流', 'Run workflow'];
    return null;
  }
  function toolCategory(tool) {
    const name = tool?.name || tool?.toolName || '';
    const operation = namedOperation(name);
    if (operation) return operation[0];
    if (/^(mcp[._:]|plugin_)/.test(name)) return 'mcp';
    switch (tool?.kind) {
      case 'execute': case 'exec': return 'exec';
      case 'write': case 'edit': return 'edit';
      case 'desktop': case 'browser': case 'read': case 'search': case 'collab': return tool.kind;
      default: return 'mcp';
    }
  }

  const failedOperations = {
    desktop: ['本机操作失败', 'Desktop action failed'], browser: ['网页操作失败', 'Browser action failed'],
    edit: ['编辑失败', 'Edit failed'], exec: ['命令失败', 'Command failed'],
    read: ['读取失败', 'Read failed'], search: ['搜索失败', 'Search failed'],
    collab: ['协作失败', 'Collaboration failed'], mcp: ['调用失败', 'Tool call failed'],
  };
  // Labels describe an operation, never claim that it succeeded.
  function toolDisplayName(tool, language = 'en') {
    const name = tool?.name || tool?.toolName || '', zh = language === 'zh';
    if (tool?.failed === true) {
      if (/^(workflow_|project_work_|run_workflow$)/.test(name)) return zh ? '工作流失败' : 'Workflow failed';
      if (/^write(_file)?$/.test(name)) return zh ? '写入失败' : 'Write failed';
      return failedOperations[toolCategory(tool)][zh ? 0 : 1];
    }
    const operation = namedOperation(name);
    return operation ? operation[zh ? 1 : 2] : String(tool?.title || name || (zh ? '工具调用' : 'Tool call'));
  }

  function formatStepDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    if (ms < 1) return '<1ms';
    if (ms < 1000) return `${ms}ms`;
    const tenths = Math.round(ms / 100);
    if (tenths < 600) return `${tenths / 10}s`;
    const seconds = Math.round(ms / 1000);
    return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  }

  // Settled text only. Categories count successful calls; total and returned can
  // include failures. The caller displays diagnostics and duration separately.
  function summarizeActivityHeader(stats, language = 'zh') {
    const zh = language === 'zh';
    const count = key => Number.isSafeInteger(stats?.[key]) && stats[key] > 0 ? stats[key] : 0;
    const quantity = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
    const total = count('total'), returned = count('returned');
    if (stats?.finished === 'stopped' || stats?.finished === 'error') {
      const stopped = stats.finished === 'stopped';
      return zh ? `${stopped ? '已停止' : '回复中断'} · 已完成 ${returned} 步`
        : `${stopped ? 'Stopped' : 'Reply interrupted'} · ${quantity(returned, 'step')} completed`;
    }

    const desktop = count('desktop'), browser = count('browser'), collab = count('collab');
    const read = count('read'), search = count('search'), files = count('files');
    const edit = count('edit'), exec = count('exec'), mcp = count('mcp');
    const parts = [];
    if (desktop) {
      const app = typeof stats.app === 'string' ? stats.app.trim().replace(/\s+/g, ' ') : '';
      parts.push(zh ? (app ? `操作 ${app}` : '操作本机应用') : `used ${app || 'desktop'}`);
    }
    if (browser) parts.push(zh ? `操作网页 ${browser} 次` : `browsed the web ${browser === 1 ? 'once' : quantity(browser, 'time')}`);
    if (collab) parts.push(zh ? `协同 ${collab} 项任务` : `coordinated ${quantity(collab, 'task')}`);
    if (search) parts.push(zh ? `查阅 ${read + search} 份资料` : `searched ${quantity(read + search, 'source')}`);
    else if (read) parts.push(zh ? `查阅 ${read} 份文件` : `read ${quantity(read, 'file')}`);
    // Only distinct paths from successful diffs are evidence of updated files.
    if (files) parts.push(zh ? `更新 ${files} 份文件` : `updated ${quantity(files, 'file')}`);
    else if (edit) parts.push(zh ? `调用编辑工具 ${edit} 次` : `made ${quantity(edit, 'editing tool call')}`);
    if (exec) parts.push(zh ? `运行 ${exec} 条命令` : `ran ${quantity(exec, 'command')}`);
    if (mcp) parts.push(zh ? `调用工具 ${mcp} 次` : `made ${quantity(mcp, 'tool call')}`);

    if (!parts.length) {
      if (returned) return zh ? `已返回 ${returned} 步` : `${quantity(returned, 'step')} returned`;
      if (!total && stats?.thinking) return zh ? '已思考' : 'Thought';
      return zh ? '处理记录' : 'Work log';
    }
    const more = parts.length > 3;
    const shown = more ? parts.slice(0, 2) : parts;
    if (zh) return `已${shown.join('、')}${more && total ? `等 ${total} 步` : ''}`;
    shown[0] = shown[0][0].toUpperCase() + shown[0].slice(1);
    const text = shown.length === 3 ? `${shown[0]}, ${shown[1]}, and ${shown[2]}` : shown.join(' and ');
    return more && total ? `${text} (${quantity(total, 'step')} total)` : text;
  }

  function thinkingPreview(text) {
    // Preview only: full source remains available in the expanded content.
    const plain = String(text ?? '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/(?:\*\*|__)([\s\S]*?)(?:\*\*|__)/g, '$1')
      .replace(/`([^`]+)`/g, '$1').replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/\s+/g, ' ').trim();
    const chars = Array.from(plain);
    return chars.length > 100 ? chars.slice(0, 100).join('') + '…' : plain;
  }

  function renderThinkingContent(target, text) { renderProse(target, text, null); }
  function renderHistoryContent(target, text, bindFile, math) { renderProse(target, text, { bindFile, math }); }

  // Render only the formulas found by the shared extractor. Opaque markers
  // let the HTML renderer keep treating all source HTML as plain text.
  function historyMath(raw, math) {
    if (!math?.extractMath || !math?.renderMathIn) return null;
    // Markdown decodes numeric entities, so checking the raw text alone cannot rule out a collision.
    const marker = `\uE000${crypto.getRandomValues(new Uint32Array(3)).join(':')}:`;
    const pattern = new RegExp(`${marker}(\\d+)\uE001`, 'g');
    const formulas = [];
    const source = math.extractMath(raw, (tex, display, original) => {
      const index = formulas.push({ tex, display, original }) - 1;
      return `${marker}${index}\uE001`;
    });
    if (!formulas.length) return null;
    const restore = value => typeof value === 'string'
      ? value.replace(pattern, (token, index) => formulas[index]?.original ?? token) : value;
    return { source, restore, render(target) {
      const nodes = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      const matches = [];
      for (let node; (node = nodes.nextNode());) if (node.data.includes(marker)) matches.push(node);
      for (const node of matches) {
        if (node.parentElement?.closest('code, pre')) { node.data = restore(node.data); continue; }
        const parts = document.createDocumentFragment();
        let end = 0;
        for (const match of node.data.matchAll(pattern)) {
          const formula = formulas[match[1]];
          if (!formula) continue;
          parts.append(node.data.slice(end, match.index));
          const span = document.createElement('span'); span.className = 'math-tex'; span.dataset.tex = formula.tex;
          if (formula.display) span.dataset.display = '1';
          parts.append(span); end = match.index + match[0].length;
        }
        parts.append(node.data.slice(end)); node.replaceWith(parts);
      }
      math.renderMathIn(target);
    } };
  }

  function renderProse(target, text, history) {
    const formatted = history ? 'history-formatted' : 'thinking-formatted';
    const raw = String(text ?? '');
    target.classList?.remove(formatted);
    target.textContent = raw;
    const parser = globalThis.marked, purifier = globalThis.DOMPurify;
    if (!parser?.parse || !parser.Renderer || !purifier?.sanitize) return;
    const escape = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[ch]);
    const formulas = historyMath(raw, history?.math);
    const restore = value => formulas ? formulas.restore(value) : value;
    const renderer = new parser.Renderer();
    renderer.checkbox = ({ checked }) => checked ? '☑ ' : '☐ ';
    renderer.html = ({ text }) => escape(restore(text));
    const tags = ['p','strong','em','del','code','pre','ul','ol','li','blockquote','br','hr','table','thead','tbody','tr','th','td'];
    const attrs = ['start', 'align']; // Preserve Markdown table alignment on replay.
    const snapshots = []; // Keep private schemes out of sanitized HTML; pass only an index.
    if (history) {
      // Only published snapshots get a placeholder for the owning client.
      // Workspace files and external URLs never get an implicit image request.
      const ref = (label, href, title) => `<span data-history-file="${escape(restore(href))}"${title ? ` title="${escape(restore(title))}"` : ''}>${label}</span>`;
      renderer.link = function ({ tokens, href, title }) { return ref(this.parser.parseInline(tokens) || escape(restore(title || href)), href, title); };
      renderer.image = function ({ tokens, href, title }) {
        const label = this.parser.parseInline(tokens) || escape(restore(title) || (document.documentElement.lang.startsWith('zh') ? '图片' : 'Image'));
        if (globalThis.AsHubImageResources?.parse(href)) return `<span data-image-ref="${snapshots.push(href) - 1}">${label}</span>`;
        return ref(label, href, title);
      };
      tags.push('span','h1','h2','h3','h4','h5','h6'); attrs.push('data-history-file','data-image-ref','title');
    } else {
      // Diagnostics intentionally expose their reference addresses as inert text.
      renderer.link = function ({ tokens, href, title }) {
        const label = this.parser.parseInline(tokens), address = escape(href);
        return label + (label === address ? '' : ' (' + address + ')') + (title ? ' — ' + escape(title) : '');
      };
      renderer.image = ({ text, href, title }) => escape(text) + ' (' + escape(href) + ')' + (title ? ' — ' + escape(title) : '');
      renderer.heading = function ({ tokens }) { return '<p><strong>' + this.parser.parseInline(tokens) + '</strong></p>\n'; };
    }
    try {
      target.innerHTML = purifier.sanitize(parser.parse(formulas?.source ?? raw, { renderer }), { ALLOWED_TAGS: tags, ALLOWED_ATTR: attrs, ALLOW_DATA_ATTR: false });
      if (history) for (const node of target.querySelectorAll('[data-history-file],[data-image-ref]')) {
        if (node.dataset.imageRef) {
          node.className = 'image-resource';
          node.dataset.imageRef = snapshots[Number(node.dataset.imageRef)];
          node.dataset.imageCaption = restore(node.textContent);
          continue;
        }
        const a = document.createElement('a');
        // A linked image has one activation target, not two nested controls.
        try { if (!node.closest('a') && !node.querySelector('[data-image-ref]')) history.bindFile?.(a, node.dataset.historyFile); } catch { /* Malformed references stay plain labels. */ }
        if (a.hasAttribute('href')) {
          if (node.title) a.title = node.title;
          a.append(...node.childNodes); node.replaceWith(a);
        } else node.replaceWith(...node.childNodes);
      }
      formulas?.render(target);
      target.classList?.add(formatted);
    } catch { target.textContent = raw; }
  }

  function usageMetrics(usage = {}, contextWindow = 0) {
    const finite = value => Number.isFinite(value) && value >= 0;
    const count = value => finite(value) ? value : 0;
    const input = count(usage.prompt_tokens), output = count(usage.completion_tokens);
    const cacheHit = count(usage.prompt_cache_hit_tokens), cacheMiss = count(usage.prompt_cache_miss_tokens);
    const cacheTotal = cacheHit + cacheMiss;
    const cacheRatio = cacheTotal > 0 ? cacheHit / cacheTotal : 0;
    // A grouped receipt reports cumulative input. Explicit null means the
    // request estimate is unavailable; only ungrouped receipts use input.
    const estimate = usage.estimated_context_tokens;
    const contextEstimated = estimate !== undefined;
    const contextTokens = contextEstimated ? (finite(estimate) ? estimate : null) : input;
    return {
      input, output, contextTokens, contextEstimated,
      // Some providers include additional billable tokens in the total.
      total: finite(usage.total_tokens) ? usage.total_tokens : input + output,
      cacheHit, cacheMiss, cacheRatio,
      cacheReported: usage.cache_reported !== false,
      hasCache: cacheTotal > 0,
      // A near-perfect hit rate must not round up to a perfect 100%.
      cachePercent: Math.floor(cacheRatio * 1000) / 10,
      contextPercent: contextTokens !== null && finite(contextWindow) && contextWindow > 0 ? Math.round(contextTokens * 100 / contextWindow) : null,
    };
  }

  function notePart(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // Only the kernel's exact terminal notice, never arbitrary UI info or model prose.
  function backgroundJob(message, locale = 'zh') {
    if (typeof message !== 'string' || !message.startsWith('Background job #')) return null;
    const match = /^Background job #(\d+) \(([\s\S]*)\) (done|failed|cancelled); the agent sees it on your next message\.$/.exec(message);
    if (!match) return null;
    const [, id, label, state] = match;
    const zh = locale === 'zh';
    const status = zh ? { done: '已完成', failed: '失败', cancelled: '已取消' }[state]
      : { done: 'Completed', failed: 'Failed', cancelled: 'Cancelled' }[state];
    const count = /^(\d+) parallel: /.exec(label)?.[1];
    const name = count ? (zh ? `${count} 项并行` : `${count} parallel tasks`)
      : /^resume s\d+$/.test(label) ? (zh ? '续跑子代理' : 'Resumed agent')
      : label.startsWith('$ ') ? (zh ? '终端命令' : 'Shell command') : label;
    const row = notePart('details', 'job-note');
    row.dataset.status = state;
    const head = notePart('summary', 'job-summary');
    head.append(notePart('span', 'job-id', `${zh ? '后台任务' : 'Background job'} #${id}`),
      notePart('span', 'job-status', status), notePart('span', 'job-name', name));
    row.append(head, notePart('div', 'job-label', label), notePart('div', 'job-hint', zh
      ? '下次发送消息时，模型可查看任务结果。' : 'The agent can check the result on your next message.'));
    return row;
  }

  // Keep member prose separate from the original wire data. The diagnostic
  // Markdown renderer escapes HTML and never fetches linked resources.
  function deliveryProse(text, className = '') {
    const node = notePart('div', className);
    renderProse(node, text, null);
    return node;
  }

  // Task transcripts separate tool steps with a blank line. Hide just the
  // exact submitted echo, not a quote in the middle or a later correction.
  function deliveryPreamble(text, summary) {
    if (typeof summary !== 'string' || !summary) return;
    const end = text.endsWith(summary) ? text.length : text.endsWith(summary + '\n') ? text.length - 1 : -1;
    if (end < 0) return;
    const prefix = text.slice(0, end - summary.length);
    if (!prefix || prefix.endsWith('\n\n')) return prefix;
  }

  // Only host-confirmed deliveries, not JSON examples or query prefixes.
  // A member report is not coordinator approval.
  function renderDelivery(target, text, locale, confirmed) {
    if (confirmed !== true) return false;
    if (typeof text !== 'string' || text.length > 2000 || !text.trimStart().startsWith('{')) return false;
    let report;
    try { report = JSON.parse(text); } catch { return false; }
    const { checks, roundResult: round } = report;
    const only = (item, keys) => item && Object.keys(item).every(k => keys.includes(k));
    if (!only(report, ['checks', 'roundResult']) || !Array.isArray(checks) || !checks.length || checks.length > 8) return false;
    const zh = locale === 'zh';
    const states = zh ? { met: '符合预期', unmet: '不符合预期', unverified: '未验证' }
      : { met: 'Met', unmet: 'Not met', unverified: 'Unverified' };
    const rounds = zh ? { met: '本轮达标', progress: '本轮有进展', stalled: '本轮无新进展' }
      : { met: 'Round target met', progress: 'Progress made', stalled: 'No new progress' };
    if (round !== undefined && (!only(round, ['outcome', 'progressKey']) || typeof round.outcome !== 'string' || !Object.hasOwn(rounds, round.outcome) ||
        (round.outcome === 'progress' ? typeof round.progressKey !== 'string' || !/^[A-Za-z0-9._:-]{1,96}$/.test(round.progressKey) : 'progressKey' in round))) return false;
    const seen = new Set();
    for (const item of checks) {
      if (!only(item, ['criterion', 'outcome', 'observation', 'evidence']) || !Number.isInteger(item.criterion) ||
          item.criterion < 1 || item.criterion > 8 || seen.has(item.criterion) || typeof item.outcome !== 'string' || !Object.hasOwn(states, item.outcome) ||
          typeof item.observation !== 'string' || !item.observation.trim() || typeof item.evidence !== 'string' ||
          (item.outcome !== 'unverified' && !item.evidence.trim())) return false;
      seen.add(item.criterion);
    }
    const view = notePart('div', 'delivery-report');
    const title = notePart('div', 'delivery-heading', zh ? '成员自评' : 'Member report');
    if (round) title.append(notePart('span', 'delivery-round', rounds[round.outcome]));
    view.append(title);
    for (const item of checks) {
      const line = notePart('div', 'delivery-check');
      line.dataset.outcome = item.outcome;
      line.append(notePart('span', 'delivery-index', `${zh ? '检查' : 'Check'} ${item.criterion}`),
        notePart('span', 'delivery-outcome', states[item.outcome]));
      const observation = item.observation;
      const long = observation.length > 280;
      const lead = long && observation.match(/^.{1,220}?(?:[。！？]|[.!?](?=\s)|(?=\n))/u)?.[0];
      const preview = long ? lead || Array.from(observation).slice(0, 160).join('') + '…' : observation;
      view.append(line, deliveryProse(preview, 'delivery-observation'));
      if (long || item.evidence) {
        const detail = notePart('details', 'delivery-detail');
        const label = long ? (zh ? '完整分析' : 'Full analysis') : (zh ? '核查依据' : 'Evidence');
        detail.append(notePart('summary', '', label));
        if (long) detail.append(deliveryProse(observation));
        if (item.evidence) detail.append(notePart('div', '', (long ? (zh ? '依据：' : 'Evidence: ') : '') + item.evidence));
        view.append(detail);
      }
    }
    const original = notePart('details', 'delivery-detail delivery-original');
    original.append(notePart('summary', '', zh ? '原始 JSON' : 'Original JSON'), notePart('div', '', text));
    view.append(original);
    target.replaceChildren(view);
    return true;
  }

  function parseCompactionNotice(message) {
    if (typeof message !== 'string') return null;
    const match = /^\((?:compacted|auto-compacted|context overflow — compacted):? ~(\d+|\d{1,3}(?:,\d{3})+) → ~(\d+|\d{1,3}(?:,\d{3})+) tokens(?:, evicted \d+|, retrying)?\)$/.exec(message);
    if (!match) return null;
    const beforeTokens = Number(match[1].replaceAll(',', '')), afterTokens = Number(match[2].replaceAll(',', ''));
    return Number.isSafeInteger(beforeTokens) && beforeTokens > 0 && Number.isSafeInteger(afterTokens) && afterTokens >= 0
      ? { beforeTokens, afterTokens } : null;
  }

  // Chunks and their replay segment share a sequence space. Keep one
  // high-water mark per epoch, not per event type, message or text value.
  const responseEvents = new Set(['agent:response-chunk', 'agent:response-segment', 'agent:response-done']);
  function responseText(payload) {
    return payload.blocks.map(b => b?.type === 'text' ? b.text : b?.type === 'code-block'
      ? `\n\`\`\`${b.language ?? ''}\n${b.code ?? ''}\n\`\`\`\n` : '').join('');
  }
  function consumeResponse(watermarks, meta, payload) {
    // A content-free delta must not consume the sequence of its saved text.
    if (meta?.name === 'agent:response-chunk' && payload !== undefined &&
        (!Array.isArray(payload?.blocks) || !payload.blocks.some(b => b?.type === 'code-block' || (b?.type === 'text' && b.text)))) return 'empty';
    const stamp = meta?.timeline;
    if (!stamp || !responseEvents.has(meta.name)) return 'legacy';
    const { epoch, seq } = stamp;
    if (typeof epoch !== 'string' || !epoch || !Number.isSafeInteger(seq) || seq < 1) return 'legacy';
    if (seq <= (watermarks.get(epoch) ?? 0)) return 'duplicate';
    watermarks.set(epoch, seq);
    return 'new';
  }

  const compactionStates = new WeakMap();
  const compactionBoundaries = new Set(['agent:query', 'agent:processing-start', 'agent:processing-started', 'agent:processing-done', 'agent:cancelled', 'agent:error', 'hub:compaction-gap']);
  function observeCompaction(owner, name, payload) {
    const state = compactionStates.get(owner);
    if (!state) return;
    if (compactionBoundaries.has(name) || (name === 'agent:response-segment' && payload?.text?.trim?.()) ||
        (name === 'agent:response-chunk' && Array.isArray(payload?.blocks) && payload.blocks.some(b => b?.type === 'text' && b.text?.trim?.())) ||
        (name === 'agent:response-done' && payload?.response?.trim?.())) state.last = null;
  }
  function resetCompactions(owner) { compactionStates.delete(owner); }

  function renderCompaction(records, locale, node) {
    const payload = records.at(-1);
    const zh = locale === 'zh', pick = (a,b) => zh ? a : b;
    const valid = n => Number.isFinite(n) && n >= 0;
    const short = n => n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(Math.round(n));
    const opened = node.open, focused = node.contains(document.activeElement);
    node.className = 'compaction-marker';
    const summary = document.createElement('summary');summary.className = 'cm-summary';
    const title = document.createElement('span');title.className = 'cm-title';title.textContent = records.length > 1 ? pick(`本轮已整理 ${records.length} 次`,`${records.length} compactions this turn`) : pick('上下文已整理','Context compacted');
    const info = [];
    if (Number.isSafeInteger(payload.evictedCount) && payload.evictedCount > 0) info.push(pick(`累计覆盖 ${payload.evictedCount} 条记录`,`${payload.evictedCount} records covered`));
    if (valid(payload.beforeTokens) && payload.beforeTokens > 0 && valid(payload.afterTokens)) info.push(`~${short(payload.beforeTokens)} → ~${short(payload.afterTokens)}`);
    const metrics = document.createElement('span');metrics.className = 'cm-metrics';metrics.textContent = info.join(' · ');
    summary.append(title,metrics);
    const body = document.createElement('div');body.className = 'cm-details';
    for (const [i, entry] of records.entries()) {
      const rows = [];
      const time = activityTimestamp({ts: entry.ts});
      if (records.length > 1 || time) rows.push([records.length > 1 ? pick(`第 ${i + 1} 次`,`Run ${i + 1}`) : pick('时间','Time'), time?.label || '—']);
      if (records.length > 1 && Number.isSafeInteger(entry.evictedCount) && entry.evictedCount > 0)
        rows.push([pick('累计覆盖','Records covered'), String(entry.evictedCount)]);
      if (valid(entry.beforeTokens) && entry.beforeTokens > 0 && valid(entry.afterTokens)) rows.push([pick('上下文估算','Estimated context'),`${Math.round(entry.beforeTokens).toLocaleString()} → ${Math.round(entry.afterTokens).toLocaleString()} tokens`]);
      if (entry.mode === 'semantic' || entry.mode === 'fallback') rows.push([pick('整理方式','Method'),entry.mode === 'semantic' ? pick('语义整理','Semantic summary') : pick('保底整理','Fallback summary')]);
      if (valid(entry.elapsedMs)) rows.push([pick('整理耗时','Duration'),`${(entry.elapsedMs / 1000).toFixed(1)} s`]);
      const dl = document.createElement('dl');
      for (const [label,value] of rows) { const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=value;dl.append(dt,dd); }
      body.append(dl);
    }
    const note=document.createElement('p');note.textContent=payload.checkpointId
      ? pick('整理只影响模型上下文，不会删除聊天记录。Token 为估算值。','Compaction changes the model context, not the saved chat. Token counts are estimates.')
      : pick('Token 为上下文估算值，不代表实际计费。','Token counts estimate context size, not billed usage.');
    body.append(note);node.replaceChildren(summary,body);node.open=opened;
    node.onCompactionUpdate?.();
    if (focused) summary.focus({preventScroll:true});
  }

  function appendCompaction(owner, root, payload = {}, locale = 'zh', ts, insert = node => root.appendChild(node)) {
    if (!root) return false;
    const { checkpointId, evictedCount, beforeTokens, afterTokens, mode, elapsedMs } = payload ?? {};
    const data = { checkpointId, evictedCount, beforeTokens, afterTokens, mode, elapsedMs, ts };
    let state = compactionStates.get(owner);
    if (!state) compactionStates.set(owner, state = { seen: new Set(), last: null });
    // Distinct checkpoints can have identical token counts. Legacy notices
    // without an ID are never deduplicated or grouped by matching numbers.
    const id = typeof data.checkpointId === 'string' && data.checkpointId;
    if (id && state.seen.has(id)) return false;
    const previous = state.last;
    const group = id && previous?.records.at(-1)?.checkpointId && (previous.node.isConnected || root.contains(previous.node))
      ? previous : { node: document.createElement('details'), records: [] };
    if (id) state.seen.add(id);
    group.records.push(data);
    state.last = group;
    renderCompaction(group.records, locale, group.node);
    if (!group.node.parentNode) insert(group.node);
    return true;
  }

  function applyCompactionNotice(owner, root, message, locale = 'zh', ts, insert) {
    const stats = parseCompactionNotice(message);
    if (!stats || !root) return false;
    const group = compactionStates.get(owner)?.last;
    const last = group?.records.at(-1);
    if (group?.records.some(record => record.matchedNotice === message)) return true;
    if (last?.checkpointId && last.beforeTokens === stats.beforeTokens) {
      if (!last.matchedNotice) {
        Object.assign(last, stats, { matchedNotice: message });
        renderCompaction(group.records, locale, group.node);
        return true;
      }
    }
    appendCompaction(owner, root, stats, locale, ts, insert);
    return true;
  }

  async function readHistoryImage(first, read) {
    const chunks = [];
    let cursor = first, mime, length = 0;
    const seen = new Set();
    while (cursor && !seen.has(cursor) && seen.size < 64) {
      seen.add(cursor);
      const page = await read(cursor);
      if (!page) return null;
      const image = page.image;
      if (!/^image\/(?:png|jpe?g|gif|webp)$/i.test(image?.mimeType) || (mime && mime !== image.mimeType) ||
          typeof image?.data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) throw Error('Invalid history image');
      mime = image.mimeType;
      length += image.data.length;
      if (length > 8 * 1024 * 1024) throw Error('History image too large');
      chunks.push(image.data);
      cursor = typeof page.more === 'string' ? page.more : null;
    }
    if (cursor || !mime) throw Error('Incomplete history image');
    return `data:${mime};base64,${chunks.join('')}`;
  }

  function historyActivity(info, { read, change, language = 'zh', stale = () => {}, onRecords }) {
    if (typeof info?.cursor !== 'string' || !Number.isSafeInteger(info.count) || info.count < 1) return null;
    const zh = language !== 'en';
    const make = (tag, cls, text = '') => Object.assign(document.createElement(tag), { className: cls, textContent: text });
    const label = (en, cn) => zh ? cn : en;
    const root = make('details', 'history-activity');
    const title = make('summary', 'history-activity-title', label(`Tool history · ${info.count}`, `历史处理记录 · ${info.count} 项`));
    const list = make('div', 'history-activity-list');
    let next = info.cursor, loaded = false;
    const control = (parent, text, operation) => {
      const go = make('button', 'history-activity-more', text);
      go.type = 'button';
      const notice = make('span', 'history-activity-status'); notice.setAttribute('role', 'status');
      let pending = false;
      const run = async () => {
        if (pending || go.hidden || !go.isConnected) return;
        pending = true;
        go.setAttribute('aria-disabled', 'true'); notice.textContent = label('Loading…', '正在读取…');
        try { await operation(go); notice.textContent = ''; }
        catch (error) {
          if (go.isConnected && error?.name !== 'AbortError') {
            const expired = error?.stale || error?.status === 409;
            notice.textContent = expired ? label('History position expired. Reopen the conversation.', '历史位置已失效，请重新同步对话。')
              : label('Could not load. Try again.', '读取失败，请重试。');
            if (expired) stale();
          } else notice.textContent = '';
        } finally { pending = false; go.removeAttribute('aria-disabled'); }
      };
      go.addEventListener('click', run); parent.append(go, notice); return run;
    };
    const hide = go => {
      if (document.activeElement === go) {
        const head = title.hidden ? root.parentElement?.querySelector(':scope > .execution-activity-head') : title;
        head?.focus({ preventScroll: true });
      }
      go.hidden = true;
    };
    const field = (parent, caption, value) => {
      if (typeof value?.text !== 'string' || !value.text) return;
      const section = make('div', 'history-activity-field');
      const pre = make('pre', '', value.text);
      section.append(make('div', 'history-activity-label', caption), pre); parent.append(section);
      let cursor = value.more;
      if (typeof cursor === 'string') control(section, label('Read more', '继续展开'), async go => {
        const result = await read(cursor);
        if (!result || !go.isConnected) return;
        if (typeof result.text !== 'string' || !result.text || result.more === cursor) throw Error('Invalid tool history detail');
        change(() => { pre.append(document.createTextNode(result.text)); cursor = result.more; if (!cursor) hide(go); });
      });
    };
    root.append(title, list);
    const load = control(root, label('Load tool records', '读取处理记录'), async go => {
      const page = await read(next);
      if (!page || !root.isConnected) return;
      if (!Array.isArray(page.records) || !page.records.length || page.more === next) throw Error('Invalid tool history page');
      change(() => {
        const batch = document.createDocumentFragment();
        for (const record of page.records) {
          const item = make('div', 'history-activity-item');
          if (onRecords && record.callId) {
            item.dataset.callId = record.callId;
            item.dataset.toolName = record.name;
          }
          item.append(make('div', 'history-activity-name', record.name ? toolDisplayName({ name: record.name }, language) : label('Tool', '工具')));
          field(item, label('Arguments', '参数'), record.input);
          field(item, label('Result', '结果'), record.output);
          if (record.imagesOmitted) item.append(make('div', 'history-activity-label', label('Image output not shown', '此处不加载工具图片')));
          batch.append(item);
        }
        const items = onRecords && Array.from(batch.children);
        list.prepend(batch); loaded = true; next = page.more;
        if (items) onRecords(root, items, page.records);
        go.textContent = label('Load older tool records', '读取更早的处理记录');
        if (!next) hide(go);
      });
    });
    root.addEventListener('toggle', () => { if (root.open && !loaded) void load(); });
    return root;
  }

  // One per open /tasks list. Buffer SSE while the first RPC is in flight.
  function taskReport(zh) {
    const rows = new Map();
    let node, epoch, synced = false;
    const live = t => t.status === 'running' || t.status === 'queued';
    function paint() {
      if (!node) return;
      const lines = [...rows.values()].map(t => {
        const status = zh && ({queued:'排队中',running:'运行中',done:'已完成',cancelled:'已取消',failed:'失败',stopped:'已停止'})[t.status] || t.status;
        return [t.id, status, t.background && (zh?'后台':'background'), t.label, `${t.tokens ?? 0} tokens`, t.activity?.slice(0,160),
          t.pendingSteers && `${t.pendingSteers} ${zh?'条补充待消费':'pending'}`,
          t.undelivered && `${t.undelivered} ${zh?'条补充未消费':'undelivered'}`].filter(Boolean).join(' · ');
      });
      node.textContent = lines.length ? lines.join('\n') + '\n\n/tasks transcript <id> | /tasks cancel <id> | /tasks steer <id> <text>' : zh ? '当前会话暂无任务' : 'No tasks in this conversation.';
    }
    function put(t) {
      if (!t?.id || t.epoch !== epoch) return;
      const prev = rows.get(t.id);
      if (prev && ((!live(prev) && live(t)) || (prev.revision != null && prev.revision >= (t.revision ?? 0)))) return;
      rows.set(t.id,t);
      const ended = [...rows.values()].filter(r => !live(r));
      if (ended.length > 40) rows.delete(ended.reduce((a,b) => a.endedAt < b.endedAt ? a : b).id);
    }
    return {
      mount(target, result) {
        node = target;
        if (!synced) epoch = result.epoch;
        const pending = [...rows.values()]; rows.clear();
        if (result.epoch === epoch) {
          for (const t of result.tasks) if (!synced || synced.has(t.id)) put(t);
        }
        pending.forEach(put);
        paint();
        return epoch === result.epoch;
      },
      update(t) { epoch ??= t.epoch; put(t); paint(); },
      sync(p) {
        synced = new Set(p.ids); epoch = p.epoch;
        for (const [id,t] of rows) if (t.epoch !== epoch || !synced.has(id)) rows.delete(id);
        paint();
      }
    };
  }
  // A classic script on remote and a side-effect ESM import on desktop.
  globalThis.AsHubConversationPresentation = Object.freeze({ eventVersion: 1, taskReport, consumeResponse, responseText, diagnosticState, childLaunch, turnLifecycle, activityState, activityTimestamp, renderActivityTime, toolActivityKey, usageMetrics, toolDisplayName, toolCategory, formatStepDuration, summarizeActivityHeader, thinkingPreview, renderThinkingContent, renderHistoryContent, backgroundJob, renderDelivery, deliveryPreamble, parseCompactionNotice, observeCompaction, resetCompactions, appendCompaction, applyCompactionNotice, readHistoryImage, historyActivity });
})();
