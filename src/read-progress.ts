import { createHash } from 'node:crypto';
import { isDatasetListing } from './read-files.js';
import type { AgentMessage } from './history/session-store.js';

// Per consumed query, independent of model sessions and checkpoint boundaries.
// Compare actual receipts, never suppress a read on the basis of its path.
const reads = new Set(['read_file', 'read_files', 'locate_read', 'ls', 'glob', 'grep']);
// Only short, directed questions qualify. Never infer a budget for a broad
// review, an implementation request, quoted material or a delegated task.
function focusedQuestion(query: string) {
  const q = query.trim();
  return q.length <= 240 && /^(?:请)?(?:分析|判断|解释|为什么|为何|能否|是否|why\b|explain\b|analy[sz]e\b)/i.test(q)
    && /是否|能否|为何|为什么|原因|兼容|[?？]|\b(why|whether|compatibility)\b/i.test(q)
    && !/[\n`]|全面|完整|逐|所有|全部|深入|详细|每个|遍历|调研|修|改|实现功能|开发|增加|优化|执行|测试|验证|写|部署|提交|迭代|并行|协作|成员|工作流|\b(all|each|every|deep|full|comprehensive|fix|change|update|test|implement|write|run|add|build|deploy)\b/i.test(q);
}
// Compare delivered lines, not requested intervals: a truncated request does not
// cover its missing tail. This is advisory only, never a cache or a stop rule.
function measureOverlap(known: Map<string, string>, name: string, args: Record<string, unknown>, content: string) {
  let parts: { path: string; text: string }[];
  if (name === 'read_file' && typeof args.path === 'string' && content.length <= 12_000) {
    // Longer single reads can be projected to a head/tail preview on the wire.
    parts = [{ path: args.path, text: content }];
  } else if (name === 'locate_read') {
    try {
      const row = JSON.parse(content);
      if (row?.read!==true || typeof row.path!=='string' || typeof row.text!=='string') return;
      parts = [row];
    } catch { return; }
  } else if (name === 'read_files' && Array.isArray(args.files)) {
    const files = args.files;
    try {
      const rows = JSON.parse(content);
      if (!Array.isArray(rows) || rows.length !== files.length || !rows.every((r, i) =>
        r?.ok === true && typeof r.text === 'string' && typeof r.path === 'string' && r.path === files[i]?.path)) return;
      parts = rows;
    } catch { return; }
  } else return;

  let matched = 0, lines = 0, fresh = 0;
  const updates = new Map<string, string>();
  for (const { path, text } of parts) {
    if (text.endsWith('[Excerpt truncated within a line; use read_file for this line if needed.]')) continue;
    const file = createHash('sha256').update(path).digest('hex');
    for (const match of text.matchAll(/^(\d+)\t[^\n]*/gm)) {
      const key = `${file}:${match[1]}`;
      const digest = createHash('sha256').update(match[0]).digest('hex');
      if (known.get(key) === digest) matched++;
      else fresh += match[0].length;
      lines++;
      updates.set(key, digest);
    }
  }
  // Ranges in one parallel batch have no ordering or visibility guarantees.
  for (const [key, digest] of updates) {
    known.delete(key);
    known.set(key, digest);
    if (known.size > 2048) known.delete(known.keys().next().value!);
  }
  if (lines) return { matched, lines, fresh };
}

export class ReadProgress {
  private focused: boolean;
  private evidence = 0;
  private rounds = 0;
  private pendingRead = false;
  private followups = 0;
  constructor(query = '') { this.focused = focusedQuestion(query); }
  get opening() {
    if (!this.focused) return '';
    return 'Answer this focused question from representative evidence, not a repository inventory. Locate the entry point and decisive constraints. Give a provisional finding early, check only gaps that could change it, then answer.';
  }
  private recent = new Map<string, string>();
  private knownLines = new Map<string, string>();
  private overlap = false;
  private pathsOnly = false;
  private dataset = false;
  static readonly datasetHint = '可直接解析时不另取样或展开中间表；仅格式不明时按需看代表文件 limit=2。汇总须在授权范围内本地全量计算，不按样本推断。可合并计算与所需新文件生成，交付前独立回读核验，保留计数、异常与证据位置。';
  private advised?: WeakSet<AgentMessage>;
  private retryTail?: string;

  // Only this static advice can stay on a past receipt for the current query.
  // Key the original, not a regenerated preview or a reusable provider call ID.
  projectDatasetAdvice(original: AgentMessage[], view: AgentMessage[]) {
    const last = original.at(-1);
    if ((this.dataset || this.retryTail) && last?.role === 'tool' && typeof last.content === 'string'
        && typeof view.at(-1)?.content === 'string') {
      // Overflow may rebuild the same pending tail before any new tool runs.
      const key = createHash('sha256').update(JSON.stringify([last.tool_call_id,last.content])).digest('hex');
      if (this.hint === ReadProgress.datasetHint || key === this.retryTail) {
        (this.advised ??= new WeakSet()).add(last);
        this.retryTail = key;
      }
    }
    if (!this.advised) return view;
    let out: AgentMessage[] | undefined;
    for (let i = 0; i < original.length; i++) {
      if (!this.advised.has(original[i]!)) continue;
      const row = view[i]!;
      if (row.role !== 'tool' || typeof row.content !== 'string') continue;
      out ??= view.slice();
      out[i] = { ...row, content: `<dynamic_context>\n${ReadProgress.datasetHint}\n</dynamic_context>\n\n${row.content}` };
    }
    return out ?? view;
  }
  // Separate advisory window: intervening planning or writes must still reset
  // the consecutive-read guard. Keep only digests, never file contents.
  private window = new Map<string, string>();
  private hits = 0;
  private review = false;
  private repeats = 0;
  private duplicate = false;
  private warned = false;
  private consecutive = 0;
  private stalled = 0;
  record(name: string, args: Record<string, unknown> | undefined, content: string, error: boolean) {
    this.retryTail = undefined;
    // A recall or rejected delivery during finalization must not reopen the
    // entire tool catalog. A consumed steer creates a fresh ReadProgress.
    if (this.finish && (name === 'conversation_history' || name === 'conversation_deliver')) return;
    this.duplicate = this.overlap = this.pathsOnly = false;
    if (!reads.has(name) || !args || error || typeof content !== 'string') {
      this.dataset = false;
      if (!reads.has(name)) this.focused = false;
      this.recent.clear();
      this.knownLines.clear();
      this.repeats = this.consecutive = this.stalled = 0;
      this.warned = false;
      return;
    }
    // Batch property order and explicit defaults do not change a range.
    // Preserve file order and verify the actual response, never cache access.
    const identity = name === 'read_files' && Array.isArray(args.files)
      ? args.files.map(f => [f?.path, f?.offset ?? 1, f?.limit ?? 60])
      : Object.entries(args).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
    const key = createHash('sha256').update(JSON.stringify([name, identity])).digest('hex');
    const prior = this.recent.get(key);
    const result = prior && name === 'read_file' && content.startsWith('File unchanged since last read.')
      ? prior : createHash('sha256').update(content).digest('hex');
    // New evidence pays down prior repeats; sparse hits must not accumulate
    // indefinitely across hours of otherwise productive work.
    if (this.window.get(key) === result) {
      if (++this.hits >= 6) {
        this.review = true;
        this.hits = 0;
      }
    } else {
      this.hits = Math.max(0, this.hits - 1);
      this.review = false;
    }
    this.window.delete(key);
    this.window.set(key, result);
    if (this.window.size > 128) this.window.delete(this.window.keys().next().value!);
    this.recent.delete(key);
    this.recent.set(key, result);
    if (this.recent.size > 64) this.recent.delete(this.recent.keys().next().value!);
    if (!this.pendingRead) {
      if (this.checkpoint) this.followups++;
      this.rounds++;
      this.pendingRead = true;
    }
    this.consecutive++;
    // Keep the discovery hint across parallel reads of the accompanying rules.
    if (name === 'glob' && isDatasetListing(content)) this.dataset = true;
    const coverage = measureOverlap(this.knownLines, name, args, content);
    this.overlap = !!coverage && coverage.matched >= 8 && coverage.matched * 4 >= coverage.lines * 3;
    this.pathsOnly = name === 'grep' && (args.output_mode ?? 'files_with_matches') === 'files_with_matches' && content.trim().includes('\n');
    if (prior === result) {
      this.duplicate = true;
      this.repeats++;
      if (this.warned) this.stalled++;
    } else {
      if ((name === 'read_file' || name === 'read_files' || (name === 'locate_read' && coverage) ||
           (name === 'grep' && args.output_mode === 'content')) && !content.startsWith('File unchanged')) {
        this.evidence += Math.min(8000, coverage?.fresh ?? content.length);
      }
      this.stalled = 0;
      this.repeats = Math.max(0, this.repeats - 1);
    }
  }
  private get checkpoint() { return this.focused && this.rounds >= 8 && this.evidence >= 24000; }
  get finish() { return this.stalled >= 8 || (this.focused && this.followups >= 5); }
  get hint() {
    if (this.finish && this.stalled < 8) return 'Tools are paused. Deliver the analysis now with concrete sources, limitations and unanswered parts. Do not claim exhaustive coverage.';
    if (this.finish) return 'Repeated identical reads continued after a warning. Tools are paused. Answer now from available evidence; distinguish verified findings from gaps and incomplete work.';
    if (this.repeats >= 3) return 'Repeated identical reads this turn. Do not restart exploration after compaction. Summarize findings now; only investigate a specific remaining gap with a different query.';
    if (this.duplicate && this.repeats === 1 && this.pendingRead && !this.checkpoint) return 'Same read and result this turn. Reuse the evidence if available. If truncated, request only missing ranges; recheck when freshness or verification requires it.';
    if (this.review) return 'Several reads returned the same evidence across steps. Record progress, source IDs and remaining gaps. Reuse verified findings; recheck only when needed. If authorized, split independent gaps across workers without duplicating their review.';
    if (this.checkpoint) return `State your preliminary finding now, then answer. Only check a specific missing fact that might reverse it (${5 - this.followups} follow-up rounds left).`;
    if (this.focused && this.rounds === 4) return 'State the strongest finding so far and what remains uncertain before reading more.';
    if (this.pendingRead && this.overlap) return 'Most returned lines match earlier reads. Reuse them if available; check only missing lines, changed code or required verification.';
    if (this.pendingRead && this.pathsOnly) return 'These are paths only. If you need matching lines, use grep with output_mode:"content" and a little context instead of scanning files.';
    if (this.consecutive >= 12) return 'Give a brief progress update. Reuse evidence; check only specific gaps and finish when sufficient.';
    if (this.dataset) return ReadProgress.datasetHint;
    return '';
  }
  sent() {
    const notify = this.pendingRead && this.focused;
    this.pendingRead = false;
    this.dataset = false;
    this.review = false;
    if (this.repeats >= 3) this.warned = true;
    if (this.consecutive >= 12) this.consecutive = 0;
    if (!notify) return;
    if (this.finish) return '已暂停继续读取，正在根据已有材料整理结论和未核实项。';
    if (this.checkpoint && !this.followups) return '已进入补充核对阶段，仅检查可能影响结论的缺口。';
    if (this.rounds === 4) return '已完成 4 轮只读查询，正在核对关键依据。';
  }
}
