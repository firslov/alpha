import type { CompactionDiagnostic } from "./compaction-diagnostics.js";
import { createHash } from "node:crypto";
import type { Capture } from "./capture.js";
import type { AgentMessage, CompactionEntry, SessionStore } from "./session-store.js";
import type { CompactionStrategyHook } from "../bridges/types.js";
import { isSystemNoteMessage } from "./summarize.js";
import { projectToolCalls } from "./tool-call-projection.js";
import { estimateContextTokens, estimateToolTokens, measureContext, fallbackMemory, recoverMemory, anchorSummaryGoal, onlySourceReads, parseMemory, summaryInput, validateCheckpointMemory, type ContextCheckpoint } from "./context-memory.js";
import { previewToolResults } from './tool-result-preview.js';
import { assignmentMemory, indexArchived, projectAssignments, type AssignmentHistory } from './assignment-context.js';
import { SummaryOutputLimitError } from "./summary-client.js";
import { indexReceipts, restoreEvidence, withReceipts } from './receipt-memory.js';

export interface CompactResult { before: number; after: number; evictedCount: number }

export interface RequestBudgetInput {
  messages: readonly unknown[];
  tools?: readonly unknown[];
  availableTools?: readonly import('agent-sh').ToolDefinition[];
  baseURL?: string;
  promptScale?: number;
  codex?: boolean;
  toolPreviews?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  modelMaxTokens?: number;
  autoCompact?: boolean;
  /** Undefined means kernel defaults, not an explicitly configured ratio. */
  thresholdRatio?: number;
}

export interface RequestBudget {
  window: number;
  maxTokens: number;
  promptLimit: number;
  estimate: number;
  scale: number;
  codex?: boolean;
  toolPreviews?: boolean;
  opaqueReasoningBytes?: number;
  assignment?: AssignmentHistory & { inputs: number };
  projectImages?: (messages: AgentMessage[]) => AgentMessage[];
  ratio: number;
  threshold: number;
  target: number;
  shouldCompact: boolean;
  defaultThreshold?: boolean;
  summaryInputTokens: number;
  summaryOutputTokens: number;
}

export interface CompactionRequest {
  reason: "auto" | "overflow" | "manual";
  budget: RequestBudget;
  measureAfter(): number;
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function requestBudget(input: RequestBudgetInput): RequestBudget {
  const window = positiveInt(input.contextWindow, 60000);
  const modelMax = positiveInt(input.modelMaxTokens, 65536);
  const maxOutput = Math.min(positiveInt(input.maxTokens, modelMax), modelMax);
  // On short windows reserve at most a quarter, and apply the same ceiling
  // to the request. Larger windows respect the provider cap with room for input.
  const maxTokens = Math.min(maxOutput, Math.max(1, Math.floor(window / 4)));
  const promptLimit = Math.max(0, window - maxTokens);
  const ratio = typeof input.thresholdRatio === "number" && input.thresholdRatio >= 0 && input.thresholdRatio <= 1
    ? input.thresholdRatio : 0.85;
  const threshold = Math.floor(promptLimit * ratio);
  const target = Math.max(1, Math.floor(promptLimit * Math.min(0.6, ratio * 0.8)));
  const scale = Math.min(2, Math.max(1, input.promptScale || 1));
  const toolTokens = estimateToolTokens(input.tools);
  const { tokens, opaqueReasoningBytes } = measureContext(input.messages, input.codex === true, true);
  const estimate = Math.ceil((tokens + toolTokens) * scale);
  // Summary calls have their own output cap, not the remaining turn allowance.
  const summary = summaryBudget(window, modelMax, scale);
  return { window, maxTokens, promptLimit, estimate, scale, ratio, threshold, target,
    ...(input.codex ? { codex: true, opaqueReasoningBytes } : {}), ...(input.toolPreviews ? { toolPreviews: true } : {}),
    defaultThreshold: input.thresholdRatio === undefined,
    shouldCompact: input.autoCompact !== false && estimate > threshold, ...summary };
}

function summaryBudget(window: number, maxOutput: number, scale = 1) {
  const summaryOutputTokens = Math.min(maxOutput, 8192, Math.max(1, Math.floor(window / 4)));
  const margin = Math.min(2048, Math.ceil(window / 16));
  return { summaryOutputTokens, summaryInputTokens: Math.min(32000, Math.max(0, Math.floor((window - summaryOutputTokens - margin) / scale))) };
}

export function meaningfulSavings(before: number, after: number): boolean {
  return Number.isFinite(after) && after >= 0 && before - after >= Math.max(128, Math.ceil(before * 0.05));
}

/** Cut between completed tool interactions, including parallel batches. */
export function safeCutPoints(messages: AgentMessage[]): number[] {
  const points: number[] = [], pending = new Map<string, number>();
  let unknownCall = false;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    // Legacy batches may repeat an ID. Each result settles just one call,
    // and a later assistant batch cannot settle an earlier one.
    if (m.role === "assistant" && pending.size) return [];
    if (i > 0 && !pending.size && !unknownCall && m.role !== "tool" && !isSystemNoteMessage(m)) points.push(i);
    for (const call of m.tool_calls ?? []) {
      if (call.id) pending.set(call.id, (pending.get(call.id) ?? 0) + 1); else unknownCall = true;
    }
    if (m.role === "tool" && m.tool_call_id) {
      const count = pending.get(m.tool_call_id) ?? 0;
      if (count > 1) pending.set(m.tool_call_id, count - 1);
      else pending.delete(m.tool_call_id);
    }
  }
  return pending.size ? [] : points;
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function comparable(message: AgentMessage): string {
  // Ignore only host/kernel entry tags at the message level. A nested `meta`
  // in tool payloads and checkpoint markers are part of the context.
  const { meta, ...rest } = message;
  if (!meta) return JSON.stringify(rest);
  const { treeEntryId: _tree, entryId: _kernel, ...metadata } = meta;
  return JSON.stringify(Object.keys(metadata).length ? { ...rest, meta: metadata } : rest);
}

function alignContext(raw: AgentMessage[], ids: (string | null)[], durable: ReturnType<SessionStore["readBranchContext"]>, settled: boolean | undefined) {
  const projected = projectToolCalls(durable.messages);
  const messages = raw.slice();
  let j = 0, usedProjection = false;
  for (let i = 0; i < raw.length; i++) {
    const message = raw[i]!;
    if (isSystemNoteMessage(message) && ids[i] === null) continue;
    const original = durable.messages[j], normalized = projected.messages[j], id = durable.entryIds[j];
    const liveText = comparable(message);
    const originalText = original && comparable(original);
    const projectedText = normalized === original ? originalText : normalized && comparable(normalized);
    const fail = (reason: string) => ({ mismatch: fingerprint([reason, id, ids[i], originalText, liveText]) });
    if (!original || !normalized || ids[i] !== id || (liveText !== originalText && liveText !== projectedText)) return fail("different");
    if (liveText !== projectedText) {
      if (projected.ambiguous.has(j)) return fail("ambiguous");
      if (settled !== true) return fail("pending");
      usedProjection = true;
      // Start with the live message to retain its entry tags in this view.
      messages[i] = { ...normalized, ...(message.meta ? { meta: message.meta } : {}) };
    }
    j++;
  }
  if (j !== durable.messages.length) return { mismatch: fingerprint(["missing", durable.entryIds[j], durable.messages[j]]) };
  // A supported runtime explicitly reports a live batch (even if its
  // assistant message hasn't been appended to the history yet).
  if (settled === false) return { mismatch: "pending-tool-batch" };
  return { messages, usedProjection };
}

// Keep semantic work off the critical path beyond this independent allowance.
const SUMMARY_DEADLINE_MS = 15_000, SUMMARY_COOLDOWN_MS = 10 * 60_000, SUMMARY_FAILURE_LIMIT = 2;

export function createCompactionStrategy(
  getStore: () => SessionStore | null,
  getCapture: () => Capture | null,
  onWarn?: (msg: string) => void,
  onCompacted?: (liveView: AgentMessage[], entryIds: (string | null)[]) => void | Promise<void>,
  runLocked?: <T>(fn: () => Promise<T>) => Promise<T>,
  summaryPolicy: { timeoutMs?: number; cooldownMs?: number } = {},
): CompactionStrategyHook {
  const locked = <T>(fn: () => Promise<T>) => runLocked ? runLocked(fn) : fn();
  // Scale with the bounded summary request, not the full conversation.
  const deadline = (tokens: number) => positiveInt(summaryPolicy.timeoutMs,
    SUMMARY_DEADLINE_MS + Math.min(30_000, Math.ceil(tokens / 1024) * 1500));
  const cooldownMs = positiveInt(summaryPolicy.cooldownMs, SUMMARY_COOLDOWN_MS);
  let running = false, summaryPending = false, lastUnproductive = "", lastMismatch = "";
  let health: { context: string | undefined; recent: boolean[]; until: number } | undefined;
  return async (helpers, opts, next) => {
    const options = opts as { target?: number; force?: boolean; request?: CompactionRequest; strategy?: { kind?: string; target?: number; keepRecent?: number; force?: boolean } } | undefined;
    const request = options?.request, budget = request?.budget;
    if (options?.strategy?.kind === "rewind" || options?.strategy?.kind === "replace") return await next(opts);
    const store = getStore(), capture = getCapture();
    if (!store || !capture) return await next(opts);
    if (running || helpers.signal?.aborted) return null;
    running = true;
    const started = Date.now();
    const diagnostic: CompactionDiagnostic = { outcome: "unchanged" };
    const progress = (phase: import('../request-diagnostics.js').CompactionPhase) => {
      if (helpers.signal?.aborted || !request || request.reason === 'manual') return;
      try { helpers.progress?.(phase); } catch { /* UI failures cannot change a checkpoint. */ }
    };
    progress('compacting');
    let recoveryFailed = false, reportDiagnostic = true;
    try {
      // The kernel budget belongs to the model at entry, not the model after capture I/O.
      const contextKey = helpers.contextKey?.();
      const snapshot = await locked(async () => {
        await capture.flush();
        const serialized = JSON.stringify(helpers.getMessages());
        const raw = JSON.parse(serialized) as AgentMessage[];
        const ids = raw.map((_, i) => capture.getEntryIdAt(i));
        return { raw, fingerprint: createHash("sha256").update(serialized).digest("hex"), ids,
          alignment: alignContext(raw, ids, store.readBranchContext(), helpers.toolCallsSettled?.()),
          leaf: store.getActiveLeaf(), revision: store.getRevision(), branch: store.getBranch(), sources: store.getHistoryEntries(),
          before: budget?.estimate ?? helpers.estimatePromptTokens(), contextKey };
      });
      const { alignment, raw, branch, before } = snapshot;
      Object.assign(diagnostic, { sourceLeaf: snapshot.leaf, revision: snapshot.revision, before });
      if (request && budget) Object.assign(diagnostic, { trigger: request.reason, window: budget.window,
        threshold: budget.threshold, promptLimit: budget.promptLimit, outputReserve: budget.maxTokens,
        opaqueReasoningBytes: budget.opaqueReasoningBytes });
      if (raw.length < 4 || helpers.signal?.aborted) return null;
      if (helpers.contextKey?.() !== contextKey) {
        diagnostic.outcome = "stale";
        return null;
      }
      const force = options?.force || options?.strategy?.force;
      if ("mismatch" in alignment) {
        diagnostic.outcome = "stale";
        diagnostic.reason = "unaligned-context";
        reportDiagnostic = !!force || lastMismatch !== alignment.mismatch;
        lastMismatch = alignment.mismatch;
        if (reportDiagnostic) onWarn?.("compaction skipped: live context is not aligned with durable history or tools are still active");
        return null;
      }
      lastMismatch = "";
      const { messages } = alignment;
      const contextStillMatches = () => {
        const settled = helpers.toolCallsSettled?.();
        return settled !== false && (!alignment.usedProjection || settled === true)
          && helpers.contextKey?.() === snapshot.contextKey && fingerprint(helpers.getMessages()) === snapshot.fingerprint;
      };
      const scale = budget?.scale ?? 1;
      const assignment = budget?.assignment;
      const scope = (value: AgentMessage[]) => assignment ? projectAssignments(value, assignment) : value;
      const project = (value: AgentMessage[]) => {
        const preview = budget?.toolPreviews ? previewToolResults(value) : value;
        return budget?.projectImages?.(preview) ?? preview;
      };
      // Fold whole assignments once. Only unchanged source rows are cut points:
      // cutting inside a folded block would reintroduce its orphaned tail.
      const visible = scope(messages);
      const positions = visible === messages ? undefined : new Map(visible.map((m,i) => [m,i]));
      const projected = project(visible);
      const historyTokens = (value: AgentMessage[]) => {
        // Match LiveView.forLLM: the reasoning alias is a history cost, not
        // permanent system-prompt overhead after those messages are evicted.
        const normalize = budget && value.some(m => m.role === 'assistant' &&
          ('reasoning' in m || 'reasoning_content' in m || 'reasoning_details' in m));
        const wire = !normalize ? value : value.map(m => m.role !== 'assistant' || 'reasoning_content' in m ? m :
          { ...m, reasoning_content: 'reasoning' in m ? m.reasoning ?? '' : '' });
        return Math.ceil(estimateContextTokens(wire, budget?.codex) * scale);
      };
      const overhead = Math.max(0, before - historyTokens(alignment.usedProjection ? project(scope(raw)) : projected));
      // Removing an earlier image or identical read can expand the first
      // retained copy. Price that tail, not stale references to evicted rows.
      const reproject = projected !== visible && visible.some((m, i) => projected[i] !== m &&
        (Array.isArray(m.content) || String(projected[i]?.content).startsWith('[alpha: identical ')));
      const tailAt = (cut: number) => {
        const start = positions ? positions.get(messages[cut])! : cut;
        return reproject ? project(visible.slice(start)) : projected.slice(start);
      };
      // The kernel's context:compact event wraps a caller-supplied strategy
      // with target: 0 (the default sentinel). Prefer the explicit strategy.
      const requested = options?.strategy?.target ?? options?.target;
      const target = typeof requested === "number" && Number.isFinite(requested) && requested > 0
        ? Math.min(requested, budget?.promptLimit ?? Infinity) : budget?.target ?? 20000 + overhead;
      diagnostic.target = target;
      const defaultAuto = !force && request?.reason === 'auto' && budget?.defaultThreshold === true &&
        budget.shouldCompact && target === budget.target && (!requested || requested === target);
      if (!force && request?.reason !== "overflow" && before <= target && requested !== 0) { diagnostic.reason = "below-target"; return null; }
      const key = `${snapshot.revision}:${snapshot.contextKey}:${target}:${budget?.codex}:${budget?.toolPreviews}:${snapshot.fingerprint}`;
      if (key === lastUnproductive) return null;
      const allEntries = snapshot.sources, sourcePositions = new Map<string, number>();
      // Preserve findIndex's first match even if a source ID repeats.
      allEntries.forEach((entry, i) => {
        if (!sourcePositions.has(entry.id)) sourcePositions.set(entry.id, i);
      });
      // Context deletion can copy the synthetic summary into a new branch.
      // Its retained marker, not just journal ancestors, carries working state.
      let previousEntry: CompactionEntry | undefined;
      for (const entry of [...branch].reverse()) {
        const marker = entry.type === "message" ? entry.message.meta?.ashubCheckpoint : undefined;
        const candidate = entry.type === "compaction" ? entry : typeof marker === "string" ? store.getEntry(marker) : undefined;
        if (candidate?.type === "compaction") { previousEntry = candidate; break; }
      }
      // A branch rewrite gives the retained tail new IDs, so firstKeptId may
      // no longer be on this branch. Identify the already summarized originals
      // from the checkpoint's source branch. Without valid notes, summarize the
      // full available evidence instead of silently skipping the old prefix.
      const previousSources = previousEntry ? store.getHistoryEntries(previousEntry.parentId) : [];
      const previousEnd = previousEntry ? previousSources.findIndex(e => e.id === previousEntry.firstKeptId) : -1;
      const previousPrefix = previousEnd >= 0 ? previousSources.slice(0, previousEnd) : [];
      // Validate against the checkpoint's own evicted evidence, not the whole
      // current conversation: restore rejects references into its retained tail.
      const retainedPrefix = previousPrefix.filter(e => sourcePositions.has(e.id));
      const valid = validateCheckpointMemory(previousEntry?.checkpoint, new Set(retainedPrefix.map(e => e.id)));
      const previous = valid && previousEntry?.checkpoint?.mode === 'fallback' ? recoverMemory(valid, retainedPrefix) : valid ?? undefined;
      const summarizedIds = new Set(previous ? previousPrefix.map(e => e.id) : []);
      const splitReceipts = indexReceipts(allEntries.filter(e => !summarizedIds.has(e.id)));
      const archived = assignment && indexArchived(allEntries, assignment.previous, assignment.inputs);
      const boundaries = safeCutPoints(messages).filter(i => i >= 2 && snapshot.ids[i] && (!positions || positions.has(messages[i])));
      const window = budget?.window ?? helpers.contextWindow?.() ?? 60000;
      const minTail = Math.min(4000, Math.max(256, Math.floor(window * 0.1)));
      // toolPreviews is enabled only when the real branch-scoped history tool
      // is available. Reserve roughly a quarter of the target for older quotes.
      const userQuotes = budget?.toolPreviews ? {
        chars: Math.max(4096, Math.min(24000, Math.floor(target))),
        currentId: allEntries.reduce<string | undefined>((id,e) => e.message.role === 'user' ? e.id : id, undefined),
      } : undefined;
      const allowLocalReads = request?.reason === 'auto' && !force && userQuotes && (!previousEntry || previous);
      let chosen: { cut: number; firstKeptId: string; evicted: typeof allEntries; delta: typeof allEntries;
        receipts: ReturnType<typeof splitReceipts>; memory: ReturnType<typeof fallbackMemory>; estimate: number; readsOnly: boolean } | undefined;
      // A fixed projection only shrinks as the cut advances. Skip tails that
      // alone exceed the target AND cannot trigger the minimum-tail stop.
      // Keep the original best-effort search if even the shortest viable
      // candidate cannot fit after accounting for receipts and memory.
      let start = 0;
      if (!reproject && !positions && boundaries.length >= 12) {
        let hi = boundaries.length;
        while (start < hi) {
          const mid = (start + hi) >>> 1;
          const tokens = estimateContextTokens(tailAt(boundaries[mid]), budget?.codex);
          if (tokens >= minTail && overhead + Math.ceil(tokens * scale) > target) start = mid + 1;
          else hi = mid;
        }
      }
      // Only deepen a source-only cut on a long, recoverable Codex run. Keep
      // the normal candidate if another batch contains a decision, failure,
      // correction, or would cut substantially past 55%. Bound extra scans.
      const deeper = defaultAuto && budget?.codex && allowLocalReads && !assignment && !reproject &&
        budget.promptLimit >= 100_000 && messages.at(-1)?.role === 'tool'
        ? Math.floor(budget.promptLimit * 0.55) : 0;
      const search = (from: number) => {
        let best: typeof chosen, normal: typeof chosen;
        let extra = 0;
        for (const cut of boundaries.slice(from)) {
          const firstKeptId = snapshot.ids[cut]!;
          const end = sourcePositions.get(firstKeptId) ?? -1;
          if (end < 1) continue;
          const evicted = allEntries.slice(0, end), delta = evicted.filter(e => !summarizedIds.has(e.id));
          // Price receipts and the exact memory before accepting any cut.
          const receipts = splitReceipts(delta);
          const readsOnly = !!allowLocalReads && onlySourceReads(delta, previous ? undefined : userQuotes?.currentId);
          const memory = withReceipts(fallbackMemory(receipts.residual, previous, readsOnly), receipts.notes, previous), tail = tailAt(cut);
          const estimate = overhead + historyTokens([{ role: "user", content: assignmentMemory(evicted, memory, "fallback", userQuotes, archived) }, ...tail]);
          if (!best || estimate < best.estimate) best = { cut, firstKeptId, evicted, delta, receipts, memory, estimate, readsOnly };
          if (normal && (!readsOnly || estimate < deeper - 2048 || ++extra > 8 || estimateContextTokens(tail, true) < minTail)) return normal;
          if (estimate <= target) {
            if (normal && estimate <= deeper) diagnostic.adaptiveTarget = deeper;
            if (!deeper || !readsOnly || estimate <= deeper) break;
            normal ??= best;
          }
          if (estimateContextTokens(tail, budget?.codex) < minTail) return normal ?? best;
        }
        if (normal && best && best.estimate > deeper) return normal;
        return best;
      };
      chosen = search(start);
      if (start && (!chosen || chosen.estimate > target)) chosen = search(0);
      // When protected history leaves little room, a tool result can trigger a
      // new fallback checkpoint almost every step. During summary backoff only,
      // coalesce small savings within half the *default* safety margin. Never
      // defer explicit thresholds, user turns, forced or overflow compaction.
      const shallowRepeat = chosen && !force && request?.reason === 'auto' && budget?.defaultThreshold
        && previous && messages.at(-1)?.role === 'tool' && health && health.context === contextKey && Date.now() < health.until
        && before < (budget.threshold + budget.promptLimit) / 2
        && before - chosen.estimate < (budget.threshold - target) / 2;
      if (shallowRepeat) {
        // Do not cache this decision: an immediate manual/overflow request for
        // the same messages must still be able to compact them.
        diagnostic.reason = 'insufficient-savings';
        return null;
      }
      if (!chosen || !meaningfulSavings(before, chosen.estimate) || (request?.reason === "overflow" && chosen.estimate > budget!.promptLimit)) {
        lastUnproductive = key;
        diagnostic.reason = "insufficient-savings";
        onWarn?.("compaction skipped: protected user inputs and complete recent interactions leave insufficient savings");
        return null;
      }
      const summaryLimits = budget ?? summaryBudget(window, 8192);
      const parent = helpers.signal;
      const manual = request ? request.reason === "manual" : !!force;
      // A rejected/legacy checkpoint has no trusted incremental base. Rebuild
      // from the originals with the full recovery budget instead of losing the head.
      const rebuild = !!previousEntry && !previous;
      const {residual, notes, omitted} = chosen.receipts;
      const kept = chosen.memory.history;
      const useResidual = !manual && !rebuild && notes.every(note => kept.includes(note));
      const structured = useResidual && notes.length > 0 && residual.every(e => e.message.role === 'user');
      const recent = health && health.context === snapshot.contextKey ? health : undefined;
      const degraded = recent && recent.recent.filter(ok => !ok).length * 2 >= recent.recent.length;
      let mode: ContextCheckpoint["mode"] = "fallback", memory = chosen.memory;
      let attempted = false, inputTokens = 0, omittedRecords = useResidual ? omitted : 0;
      if (structured) diagnostic.reason = 'structured-history';
      else if (chosen.readsOnly) diagnostic.reason = 'read-only-history';
      else if (helpers.summarize && !parent?.aborted) {
        const cooling = recent && Date.now() < recent.until;
        if (summaryPending || (!manual && cooling)) {
          diagnostic.reason = "summary-backoff";
          if (manual) {
            onWarn?.("compaction skipped: previous semantic request has not settled; no manual checkpoint applied");
            return null;
          }
        } else {
          const input = summaryInput(useResidual ? residual : chosen.delta, previous,
            rebuild ? summaryLimits.summaryInputTokens : Math.min(summaryLimits.summaryInputTokens, degraded && !manual ? 4096 : 8192), !!userQuotes);
          omittedRecords += input.omittedRecords;
          if (input.usable) {
            const controller = new AbortController();
            const onCancel = () => controller.abort(parent?.reason);
            parent?.addEventListener("abort", onCancel, { once: true });
            if (parent?.aborted) onCancel();
            const timedOut = new Error("Semantic summary deadline exceeded");
            // Bound a silent provider separately from a visibly progressing
            // stream. Partial JSON is never accepted. Even a trickle hits a
            // fixed wall and a late callback cannot resurrect either timer.
            const idleMs = deadline(input.inputTokens), summaryStart = Date.now();
            const expire = (hardLimit: boolean) => {
              if (controller.signal.aborted) return;
              diagnostic.summaryWait = hardLimit ? 'hard-limit' : diagnostic.firstTextMs === undefined ? 'first-text' : 'after-text';
              controller.abort(timedOut);
            };
            const idle = setTimeout(() => expire(false), idleMs);
            const hard = setTimeout(() => expire(true), Math.min(85_000, idleMs * 2));
            const onText = () => {
              if (!controller.signal.aborted) {
                diagnostic.firstTextMs ??= Date.now() - summaryStart;
                idle.refresh();
              }
            };
            let rejectAbort!: (reason: unknown) => void;
            const abort = new Promise<never>((_, reject) => { rejectAbort = reject; });
            const onAbort = () => rejectAbort(controller.signal.reason);
            controller.signal.addEventListener("abort", onAbort, { once: true });
            if (controller.signal.aborted) onAbort();
            summaryPending = true;
            let activeRun: Promise<string> | undefined;
            // Release the gate on actual settlement, not on either abort race.
            // Only this detached chain can wait for a noncooperative transport.
            const summarize = Promise.resolve().then(() => {
              controller.signal.throwIfAborted();
              if (helpers.contextKey?.() !== contextKey) return null;
              progress('summarizing');
              controller.signal.throwIfAborted();
              attempted = true;
              inputTokens = input.inputTokens;
              return helpers.summarize!(input.messages, summaryLimits.summaryOutputTokens, controller.signal,
                run => { activeRun = run; }, onText);
            }).finally(async () => {
              if (activeRun) await activeRun.catch(() => {});
              summaryPending = false;
            });
            try {
              const rawSummary = await Promise.race([summarize, abort]);
              controller.signal.throwIfAborted();
              if (rawSummary === null) { diagnostic.outcome = "stale"; return null; }
              const result = parseMemory(rawSummary, input.allowedIds);
              if (result.memory) { memory = result.memory; mode = "semantic"; }
              else { diagnostic.reason = "summary-invalid"; diagnostic.summaryValidation = result.reason; }
            } catch (error) {
              if (!parent?.aborted) {
                if (controller.signal.reason === timedOut) diagnostic.reason = "summary-timeout";
                else if (error instanceof SummaryOutputLimitError) {
                  diagnostic.reason = "summary-invalid";
                  diagnostic.summaryValidation = error.reason;
                } else diagnostic.reason = "summary-unavailable";
              }
            } finally {
              clearTimeout(idle);
              clearTimeout(hard);
              diagnostic.summaryMs = Date.now() - summaryStart;
              parent?.removeEventListener("abort", onCancel);
              controller.signal.removeEventListener("abort", onAbort);
            }
          }
        }
      }
      if (parent?.aborted) return null;
      progress('checkingContext');
      const estimate = (m: typeof memory, kind: typeof mode) => overhead + historyTokens([
        { role: "user", content: assignmentMemory(chosen!.evicted, m, kind, userQuotes, archived) }, ...tailAt(chosen!.cut),
      ]);
      diagnostic.omittedRecords = omittedRecords;
      // A default automatic cut is a soft target, never a larger model budget.
      // Keep at least 98% of the planned runway; explicit targets remain strict.
      if (mode === 'semantic') {
        // A syntactically valid summary can still omit the newest instruction
        // or copy an older goal. Pin the actual input before accepting the cut.
        const lastUser = chosen.evicted.slice().reverse().find(e => e.message.role === 'user');
        if (lastUser) anchorSummaryGoal(memory, lastUser);
        const merged = restoreEvidence(memory, chosen.memory);
        const validMerge = merged && validateCheckpointMemory({version:1,mode,memory:merged} as ContextCheckpoint, new Set(sourcePositions.keys()));
        const size = validMerge ? estimate(validMerge, mode) : Infinity;
        const slack = defaultAuto && budget && chosen.estimate <= target
          ? Math.max(0, Math.min(1024, Math.floor((Math.min(budget.threshold, budget.promptLimit) - target) * 0.02))) : 0;
        if (Number.isFinite(size)) diagnostic.summaryOverTarget = Math.max(0, size - target);
        const rejection = !merged ? 'merge' : !validMerge ? 'evidence'
          : size > Math.max(target + slack, chosen.estimate) || (budget && size > budget.promptLimit) ? 'budget'
          : !meaningfulSavings(before, size) ? 'savings' : undefined;
        if (rejection || !merged) {
          diagnostic.summaryFit = rejection;
          memory = chosen.memory; mode = 'fallback'; diagnostic.reason = 'summary-too-large';
        } else {
          if (size > Math.max(target, chosen.estimate)) diagnostic.summaryFit = 'elastic';
          memory = merged;
        }
      }
      const checkpoint: ContextCheckpoint = { version: 1, sourceLeaf: snapshot.leaf, mode, memory, userQuotes,
        diagnostics: { target, estimatedAfter: estimate(memory, mode), elapsedMs: Date.now() - started,
          inputTokens, omittedRecords, ...(attempted ? { deadlineMs: deadline(inputTokens) } : {}),
          ...(diagnostic.reason ? { reason: diagnostic.reason } : {}) } };
      if (!validateCheckpointMemory(checkpoint, new Set(chosen.evicted.map(e => e.id)))) {
        diagnostic.outcome = "failed";
        onWarn?.("compaction skipped: checkpoint evidence could not be verified");
        return null;
      }
      return await locked(async () => {
        if (helpers.signal?.aborted || getStore() !== store || getCapture() !== capture
          || store.getRevision() !== snapshot.revision || store.getActiveLeaf() !== snapshot.leaf
          || !contextStillMatches()) {
          diagnostic.outcome = "stale";
          onWarn?.("compaction skipped: conversation changed while preparing checkpoint");
          return null;
        }
        let applied: ReturnType<SessionStore['buildBranchWithIds']> | undefined;
        let id: string | null;
        try {
          id = await store.appendCompaction(chosen.firstKeptId, before, checkpoint, snapshot.revision, {
            // The store's append queue may have yielded after the outer check.
            isCurrent: () => !helpers.signal?.aborted && getStore() === store && getCapture() === capture && contextStillMatches(),
            apply: (view) => {
              const expected = fingerprint(view.messages);
              helpers.replaceMessages(view.messages);
              if (fingerprint(helpers.getMessages()) !== expected) throw Error("live checkpoint replacement was not applied");
              capture.resetTo(view.entryIds);
              applied = view;
            },
            rollback: () => {
              try {
                helpers.replaceMessages(snapshot.raw);
                if (fingerprint(helpers.getMessages()) !== snapshot.fingerprint) throw Error("live checkpoint rollback was not applied");
                capture.resetTo(snapshot.ids);
              } catch { recoveryFailed = true; helpers.failClosed?.(); }
            },
          });
        } catch (error) {
          if (store.needsRecovery && !recoveryFailed) { recoveryFailed = true; helpers.failClosed?.(); }
          throw error;
        }
        if (!id || !applied) { diagnostic.outcome = "stale"; return null; }
        if (onCompacted) {
          try { await onCompacted(applied.messages, applied.entryIds); }
          catch { onWarn?.("compaction: replay refresh failed; durable checkpoint retained"); }
        }
        // Count failures only once a current checkpoint actually commits. A
        // discarded, cancelled, or stale attempt does not poison later work.
        if (attempted) {
          // Local fit is not a provider failure; a valid answer can exceed a
          // tight cut even when the summary service is healthy.
          const ok = mode === 'semantic' || diagnostic.reason === 'summary-too-large';
          const outcomes = manual && ok ? [true] : [...(recent?.recent ?? []), ok].slice(-4);
          const failed = outcomes.filter(success => !success).length;
          const pause = !ok && (diagnostic.reason === 'summary-timeout' ||
            (failed >= SUMMARY_FAILURE_LIMIT && failed * 2 >= outcomes.length));
          const delay = pause ? Math.min(60 * 60_000, cooldownMs * 2 ** (failed - 1)) : 0;
          health = { context: snapshot.contextKey, recent: outcomes, until: Date.now() + delay };
        }
        if (diagnostic.reason === "summary-timeout") onWarn?.("compaction: semantic summary timed out; using source-backed fallback");
        else if (diagnostic.reason === "summary-invalid") onWarn?.("compaction: invalid semantic checkpoint; using source-backed fallback");
        else if (diagnostic.reason === "summary-unavailable") onWarn?.("compaction: summary unavailable; using source-backed fallback");
        lastUnproductive = "";
        let after = checkpoint.diagnostics.estimatedAfter;
        try { after = request?.measureAfter() ?? helpers.estimatePromptTokens(); }
        catch { /* The checkpoint is already committed; retain its planning estimate. */ }
        Object.assign(diagnostic, { outcome: "applied", mode, after, inputTokens: checkpoint.diagnostics.inputTokens });
        return { before, after, evictedCount: chosen.cut };
      });
    } catch (error) {
      // Never fall through to an unpersisted compactor on a managed tree.
      diagnostic.outcome = "failed";
      onWarn?.("compaction skipped: checkpoint could not be committed");
      if (recoveryFailed) throw error;
      return null;
    } finally {
      running = false;
      // Closing an unrecoverable bridge also aborts its signal; that is a
      // consequence of the failure, not a user cancellation.
      if (helpers.signal?.aborted && !recoveryFailed && diagnostic.outcome !== "applied") diagnostic.outcome = "cancelled";
      if ((diagnostic.outcome === "cancelled" || diagnostic.outcome === "stale") && diagnostic.reason?.startsWith("summary-")) {
        delete diagnostic.reason;
        delete diagnostic.summaryValidation;
      }
      diagnostic.elapsedMs = Date.now() - started;
      try { if (reportDiagnostic) helpers.diagnostic?.(diagnostic); } catch { /* diagnostic sinks cannot break compaction */ }
    }
  };
}
