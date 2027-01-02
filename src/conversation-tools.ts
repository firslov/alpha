import type { ConversationAccess } from "./bridges/types.js";
import { MAX_TASK_WAIT_MS, MODEL_WAIT_MS, validDispatchKey, type TaskWaitUntil } from './collaboration.js';
import type { ToolDefinition } from "agent-sh";
import { unicodeSlice } from "./unicode.js";

function taskPageContent(page: unknown) {
  // The access layer already pages text at 8,000 UTF-16 units. With a bounded
  // error preview, even worst-case JSON escaping leaves the page readable
  // under the kernel's 100 KB cap without changing offsets or stored data.
  if (page && typeof page === "object" && "error" in page &&
      typeof page.error === "string" && page.error.length > 1000) {
    return JSON.stringify({ ...page, error: unicodeSlice(page.error, 0, 1000), errorTruncated: true });
  }
  return JSON.stringify(page);
}

type BatchItem = { id: string; message: string; requestKey: string };
type BatchSend = (item: BatchItem, admit: () => void, signal?: AbortSignal) => Promise<{reused?: boolean} | undefined>;

/** Group only independent direct sends. Workflow steps keep their own guarded
 * dispatch, evidence and review path. Each item goes through the named tool. */
export function conversationBatchTool(access: ConversationAccess, send: BatchSend): ToolDefinition | undefined {
  const prepare = access.prepareBatch;
  if (!prepare) return;
  return {
    name: 'conversation_send_batch', readOnly: false,
    description: 'Send 2–12 independent, authorized tasks to distinct ordinary members of this project, using exact IDs. The optional common preamble goes to every recipient. Busy members are not queued. Check receipts and the unsent suffix; on interruption or uncertainty, look up original requestKeys with conversation_task without resending. Keep per-item keys and text unchanged. Do not use this tool for dependent steps.',
    input_schema: { type:'object', additionalProperties:false, required:['items'], properties:{
      common: {type:'string', maxLength:4000, description:'Optional shared task constraints, explicitly intended for every recipient'},
      items: {type:'array', minItems:2,maxItems:12, items:{type:'object',additionalProperties:false,required:['id','message','requestKey'],properties:{
        id:{type:'string',minLength:1,maxLength:80}, message:{type:'string',minLength:1,maxLength:8000},
        requestKey:{type:'string',pattern:'^[A-Za-z0-9_-]{8,100}$'},
      }}},
    } },
    async execute(args, _chunk, ctx) {
      try {
        const signal = ctx?.signal;
        signal?.throwIfAborted();
        const { items, common = '' } = args as {items?: unknown; common?: unknown};
        if (Object.keys(args).some(k => k !== 'items' && k !== 'common') || !Array.isArray(items) || items.length < 2 || items.length > 12 ||
            typeof common !== 'string' || common.length > 4000) throw Error('Expected 2–12 independent sends and an optional shared preamble');
        const ids = new Set<string>(), keyPositions = new Map<string, number>();
        const normalized: BatchItem[] = items.map((value, index) => {
          if (!value || typeof value !== 'object' || Object.keys(value).some(k => !['id','message','requestKey'].includes(k))) throw Error('Invalid batch item');
          const {id, message, requestKey} = value;
          if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id) || typeof message !== 'string' || !message.trim() ||
              !validDispatchKey(requestKey)) throw Error('Invalid batch recipient or dispatch key');
          const first = keyPositions.get(requestKey);
          if (first !== undefined) throw Error(`Batch items ${first} and ${index + 1} have a duplicate requestKey (1-based)`);
          if (ids.has(id)) throw Error('Invalid or duplicate batch recipient or dispatch key');
          const body = common ? common + '\n\n' + message : message;
          if (body.length > 8000) throw Error('Each combined message must be at most 8000 characters');
          ids.add(id); keyPositions.set(requestKey, index + 1);
          return Object.freeze({id, message:body, requestKey});
        });
        const binding = prepare([...ids], signal);
        // Reject inconsistent keys and invalid recipients before any dispatch.
        const existing = normalized.map(item=>binding.receipt(item));
        const results: Array<{id:string; requestKey:string; state:'accepted'|'busy'|'not_started'|'receipt_pending'; taskId?:string; taskState?:string; reused?:boolean; nextAction?:string}> = [];
        for (const [index,item] of normalized.entries()) {
          // Cancellation between items leaves the whole suffix unattempted.
          if (signal?.aborted) break;
          const {id, requestKey} = item;
          const taskId = binding.taskId(requestKey);
          let admitted=false, idleCheckFailed=false;
          try {
            const current = binding.receipt(item);
            if (current) { results.push({id, requestKey, taskId, state:'accepted', taskState:current.state, reused:true}); continue; }
            if (existing[index]) throw Error('Previously confirmed receipt is unavailable');
            if (binding.check(id).busy) { results.push({id, requestKey, state:'busy'}); continue; }
            const sent=await send(item, () => {
              if (binding.check(id).busy) { idleCheckFailed=true; throw Error('Batch recipient is busy'); }
              admitted=true;
            }, signal);
            const committed = binding.receipt(item);
            if (!committed) throw Error('Receipt not available');
            results.push({id, requestKey, taskId, state:'accepted', taskState:committed.state,...(sent?.reused?{reused:true}:{})});
          } catch {
            if (idleCheckFailed && !signal?.aborted) { results.push({id, requestKey, state:'busy'}); continue; }
            // A downstream failure can occur after an actual durable send.
            // Inspect the existing key once; never issue another send here.
            let committed:ReturnType<typeof binding.receipt>=null;
            try { committed=binding.receipt(item); } catch { /* Scope or receipt became unavailable. */ }
            if (committed) results.push({id,requestKey,taskId,state:'accepted',taskState:committed.state});
            else if (admitted || existing[index]) results.push({
              id,requestKey,taskId,state:'receipt_pending',
              nextAction:'Call conversation_task with only this item’s original requestKey. Do not resend, even if not_found.',
            });
            else results.push({id,requestKey,state:'not_started'});
            break;
          }
        }
        const suffix = normalized.slice(results.length);
        return {content:JSON.stringify({
          results,
          notAttempted:suffix.map(item=>item.id),
          notAttemptedRequestKeys:Object.fromEntries(suffix.map(({id,requestKey})=>[id,requestKey])),
        }),exitCode:0,isError:false};
      } catch (err) { return {content:String(err),exitCode:1,isError:true}; }
    },
  };
}

/** Called synchronously after the kernel has recorded a single successful
 * tool result. Neither a model's arguments nor a plugin response is proof. */
export function deliveryAnswer(access: ConversationAccess, result: { toolName: string; content: unknown }, raw: unknown) {
  if (result.toolName !== 'conversation_deliver' || typeof result.content !== 'string') return;
  try {
    const args = raw as import('./collaboration.js').TaskDelivery & { id: string; finish?: boolean };
    if (args?.finish !== true || typeof args.id !== 'string') return;
    const receipt = JSON.parse(result.content);
    if (receipt?.submitted !== true || receipt.id !== args.id || receipt.error || receipt.receiptPersisted === false ||
        'artifactDir' in args || 'artifactDir' in receipt) return;
    const saved = access.confirmedDelivery?.(args.id);
    if (!saved || saved.summary !== args.summary || JSON.stringify(saved.unresolved) !== JSON.stringify(args.unresolved) ||
        saved.artifacts.length !== args.artifacts.length || saved.artifacts.some((a,i) => a.path !== args.artifacts[i].path || a.label !== args.artifacts[i].label)) return;
    return saved.summary;
  } catch { return; } // Keep the ordinary model round on ambiguity or a stale task.
}

export function conversationTools(access: ConversationAccess, waitLimit?: () => number | undefined): ToolDefinition[] {
  const tools: ToolDefinition[] = ["list", "read", "send"].map(action => ({
    name: `conversation_${action}`,
    description: action === "list" ? "List available conversations in this conversation's project. Contexts remain independent."
      : action === "read" ? "Read recent user/assistant text from another conversation in the same project. Tool logs and attachments are omitted; long messages are truncated."
      : "Send a message to another conversation in the same project within the user's authorized task. Starts or queues a turn. If a requestKey was supplied, reuse the exact key, recipient and message on retry. A receipt is not the result. Never automatically reply to received messages.",
    readOnly: action !== "send",
    input_schema: {
      type: "object", properties: action === "list" ? {} : {
        id: { type: "string", description: "Exact conversation ID from conversation_list" },
        ...(action === "read" ? { limit: { type: "integer", minimum: 1, maximum: 40, description: "Recent messages; default 10" } } : {
          message: { type: "string", maxLength: 8000 },
          requestKey: { type: "string", pattern: "^[A-Za-z0-9_-]{8,100}$", description: "Optional stable identifier for one dispatch. Reuse only for the same attempt." },
        }),
      }, required: action === "list" ? [] : action === "read" ? ["id"] : ["id", "message"],
    },
    async execute(args, _onChunk, ctx) {
      try {
        if (ctx?.signal?.aborted) throw new Error("Cancelled");
        const a = args as { id: string; limit?: number; message: string; requestKey?: string };
        const result = action === "list" ? access.list() : action === "read" ? await access.read(a.id, a.limit ?? 10, ctx?.signal) : await access.send(a.id, a.message, ctx?.signal, a.requestKey);
        return { content: JSON.stringify(result), exitCode: 0, isError: false };
      } catch (e) { return { content: String(e), exitCode: 1, isError: true }; }
    },
  }));
  tools.push({
    name: "conversation_task", readOnly: true,
    description: "Read a collaboration transcript by task ID; use conversation_wait for concise delivery. Page by nextOffset and optionally wait up to 30 seconds. Completed is not verified." +
      (access.dispatchReceipt ? " If a keyed send was interrupted, specify only its original requestKey to read your own receipt metadata, without sending or waiting. not_found means no receipt was observed, not permission to resend." : ""),
    input_schema: { type: "object", properties: {
      id: { type: "string", description: "Task ID from a collaboration receipt" },
      offset: { type: "integer", minimum: 0, description: "Result character offset; use returned nextOffset" },
      waitMs: { type: "integer", minimum: 0, maximum: 30000, description: "Wait for completion or this task's blocker; default 0. A nonterminal wait returns reason attention or timeout." },
      ...(access.dispatchReceipt ? {requestKey:{type:"string",pattern:"^[A-Za-z0-9_-]{8,100}$",description:"Original send key; do not combine with id, offset or waitMs"}} : {}),
    }, ...(access.dispatchReceipt ? {oneOf:[{required:["id"]},{required:["requestKey"]}]} : {required:["id"]}), additionalProperties:false },
    async execute(args, _onChunk, ctx) {
      try {
        const a = args as { id?: string; requestKey?: string; offset?: number; waitMs?: number };
        ctx?.signal?.throwIfAborted();
        if (a.requestKey!==undefined) {
          if (!access.dispatchReceipt || !validDispatchKey(a.requestKey) || [a.id,a.offset,a.waitMs].some(v=>v!==undefined))
            throw Error('Specify only the original requestKey for a receipt lookup');
          const receipt=access.dispatchReceipt({requestKey:a.requestKey},ctx?.signal);
          return {content:JSON.stringify(receipt ? {taskId:receipt.taskId,recipientId:receipt.recipientId,state:receipt.state}
            : {state:'not_found'}),exitCode:0,isError:false};
        }
        if (typeof a.id!=='string' || !a.id) throw Error('Specify a task ID');
        return { content: taskPageContent(await access.task(a.id, a.offset ?? 0, a.waitMs ?? 0, ctx?.signal)), exitCode: 0, isError: false };
      } catch (e) { return { content: String(e), exitCode: 1, isError: true }; }
    },
  });
  tools.push({
    name: "conversation_wait", readOnly: true, showOutput: true, maxResultBytes: 128000,
    description: "Wait for any of 1–16 tasks, a blocking notification, steering input, or a deadline (default 10 min, max 20 min). Do not poll on a short timer. Use until:all only when no successful individual delivery can unlock work before the whole group finishes; failures, missing deliveries, unresolved issues and urgent events still return early. A waitSlice is a transport checkpoint, not completion: process deliveries, then continue with the remaining wait budget. Pass all returned cursors to avoid repeats; use waitMs:0 only for a snapshot or to drain hasMore pages. attention/input is not completion; handle the event before waiting again. deadlineReached may accompany partial deliveries in all mode. delivery:null means no explicit delivery; use conversation_task for the original transcript. Completion is not verification.",
    input_schema: { type: "object", properties: {
      targets: { type: "array", minItems: 1, maxItems: 16, items: { type: "object", properties: {
        id: { type: "string", description: "Task ID from conversation_send" },
        afterRevision: { type: "integer", minimum: 0, description: "Use the cursor returned for this task" },
        afterState: { type: "string", enum: ["queued", "running", "completed", "failed", "cancelled", "interrupted"], description: "Preserve the returned state cursor across restarts" },
      }, required: ["id"], additionalProperties: false } },
      until: { type: "string", enum: ["any", "all"], description: "Default any. Select all only for a group with no useful partial-success handoff." },
      waitMs: { type: "integer", minimum: 0, maximum: MAX_TASK_WAIT_MS, description: "Total wait deadline in ms; default 600000. 0 returns immediately." },
    }, required: ["targets"], additionalProperties: false },
    async execute(args, _onChunk, ctx) {
      try {
        ctx?.signal?.throwIfAborted();
        const a = args as { targets: import("./collaboration.js").TaskWatch[]; waitMs?: number; until?: TaskWaitUntil };
        const requested = a.waitMs === undefined ? MODEL_WAIT_MS : a.waitMs;
        if (!Number.isInteger(requested) || requested < 0 || requested > MAX_TASK_WAIT_MS)
          throw Error(`waitMs must be 0–${MAX_TASK_WAIT_MS}`);
        const ms = Math.min(requested, waitLimit?.() ?? requested);
        const result = await access.waitTasks(a.targets, ms, ctx?.signal, undefined, a.until);
        // Attention or input may win the final inspection even when the timer fired.
        // Only the transport slice expired. Keep the reason, partial deliveries and cursors.
        if (ms < requested && result && typeof result === 'object' && 'reason' in result &&
            (result.reason === 'timeout' || ('deadlineReached' in result && result.deadlineReached))) {
          return { content: JSON.stringify({ ...result, deadlineReached: undefined, waitSlice: {
            remainingMs: requested - ms, until: a.until ?? 'any',
            next: 'Wait slice only. Check results; drain hasMore first. If still waiting, use all cursors as targets with remainingMs as waitMs and the same until. Never redispatch.'
          } }), exitCode: 0, isError: false };
        }
        return { content: JSON.stringify(result), exitCode: 0, isError: false };
      } catch (e) { return { content: String(e), exitCode: 1, isError: true }; }
    },
  }, {
    name: "conversation_deliver", readOnly: false, showOutput: true,
    description: "Submit a concise delivery for THIS recipient's running task. Include conclusions, unverified artifact references and unresolved issues. Does not message the sender or accept work. May replace only during this running task." + (access.confirmedDelivery ? " To finish, include finish:true in the same complete delivery (id, summary, artifacts, unresolved), with no other tool calls. Omit finish to keep working." : ''),
    input_schema: { type: "object", properties: {
      ...(access.confirmedDelivery ? { finish: { type: 'boolean', description: 'End this turn only after a confirmed solo delivery and no pending input.' } } : {}),
      id: { type: "string", description: "Task ID of the incoming collaboration message" },
      summary: { type: "string", minLength: 1, maxLength: 2000 },
      artifacts: { type: "array", maxItems: 8, items: { type: "object", properties: {
        label: { type: "string", minLength: 1, maxLength: 120 }, path: { type: "string", minLength: 1, maxLength: 1000 },
      }, required: ["label", "path"], additionalProperties: false } },
      unresolved: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 300 } },
    }, required: ["id", "summary", "artifacts", "unresolved"], additionalProperties: false },
    async execute(args, _onChunk, ctx) {
      try {
        ctx?.signal?.throwIfAborted();
        // A stale compact call must not silently submit bare filenames.
        if ('artifactDir' in args) throw Error('Use full artifact paths instead of artifactDir.');
        const a = args as unknown as import("./collaboration.js").TaskDelivery & { id: string };
        return { content: JSON.stringify(await access.deliver(a.id, { summary: a.summary, artifacts: a.artifacts, unresolved: a.unresolved }, ctx?.signal)), exitCode: 0, isError: false };
      } catch (e) { return { content: String(e), exitCode: 1, isError: true }; }
    },
  });
  return tools;
}
