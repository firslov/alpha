import type { AgentMessage, SessionEntry, ToolCall } from "./session-store.js";
import { extractText, isSystemNoteMessage, stripContextWrappers } from "./summarize.js";

const imageData = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/i;
const MAX_TRANSCRIPT_IMAGES = 8;
type TranscriptImage = { mimeType: string; data: string };

export interface TranscriptEntry {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly content: unknown;
}

/** A view of one leaf. Pass only IDs known to be visible in this view (e.g.
 * from navigation or a verified cursor bound to this store and scope).
 * These methods are not branch membership checks. */
export interface TranscriptIndex {
  readonly latest: string | undefined;
  readonly latestUser: string | undefined;
  readonly latestAssistant: string | undefined;
  readonly scope: string;
  before(id: string): string | undefined;
  entry(id: string): TranscriptEntry | undefined;
  textEntry(id: string): { id: string; role: TranscriptEntry['role']; text: string; timestamp: number; imageCount: number; activity?: TranscriptActivity; delivery?: true } | undefined;
  readonly trailingActivity?: TranscriptActivity;
  activityBefore(id: string): TranscriptActivity | undefined;
  /** IDs come from activity anchors or verified, scope-bound cursors. */
  toolResult(id: string): TranscriptToolResult | undefined;
  toolLink(id: string): (TranscriptActivity & { before?: string; callId?: string; name?: string; userId?: string }) | undefined;
  matchesRebuiltTool(id: string, name: unknown, input: unknown, output: string): boolean;
  image(id: string, index: number): { mimeType: string; data: string } | undefined;
}

export interface TranscriptActivity { id: string; count: number }
export interface TranscriptToolResult {
  id: string;
  before?: string;
  name: string;
  timestamp: number;
  input: string;
  output: string;
  imagesOmitted: number;
}

function transcriptTextPart(part: string | { type?: unknown; thought?: unknown; text?: unknown; content?: unknown } | null): string {
  if (typeof part === "string") return part;
  // Untyped text parts occur in old journals. Do not count typed thought,
  // tool, or media blocks as text even when they have a text property.
  if (!part || (part.type !== undefined && part.type !== "text" && part.type !== "input_text" && part.type !== "output_text")) return "";
  if (part.thought === true) return "";
  return typeof part.text === "string" ? part.text : typeof part.content === "string" ? part.content : "";
}

export function transcriptText(role: TranscriptEntry['role'], content: unknown): string {
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map(transcriptTextPart).join(" ") : "";
  return role === 'user' ? stripContextWrappers(text) : text;
}

/** Display only. Old journals have no private marker: require an exact solo
 * call, successful receipt and the unmodified echo on this same branch. */
export function isDeliveryReply(reply: AgentMessage, result?: AgentMessage, request?: AgentMessage): boolean {
  if (reply.role !== 'assistant' || reply.tool_calls?.length) return false;
  if (reply.meta?.ashubDelivery === true) return true;
  if (result?.role !== 'tool' || typeof result.content !== 'string' || result.meta?.isError ||
      request?.role !== 'assistant' || request.tool_calls?.length !== 1) return false;
  const call = request.tool_calls[0];
  if (!call?.id || call.id !== result.tool_call_id || call.function?.name !== 'conversation_deliver') return false;
  try {
    const args = JSON.parse(call.function.arguments ?? ''), receipt = JSON.parse(result.content);
    return args?.finish === true && typeof args.id === 'string' && !!args.id && receipt?.id === args.id &&
      receipt.submitted === true && !receipt.error && typeof args.summary === 'string' && args.summary === reply.content;
  } catch { return false; }
}

interface ToolRecord extends TranscriptActivity {
  readonly before?: string;
  readonly call?: ToolCall;
  readonly userId?: string;
  readonly timestamp: number;
  readonly message: AgentMessage;
}

interface Position {
  readonly latest?: string;
  /** Results since the last visible message. Each node belongs to exactly one journal path. */
  readonly activity?: ToolRecord;
  readonly batch?: { calls: ReadonlyMap<string, ToolCall | null>; userId?: string };
  readonly latestUser?: string;
  readonly latestAssistant?: string;
  /** Only used for non-leading legacy checkpoint markers, where imported
   * rows can have different predecessors than on their original branch. */
  readonly predecessors?: ReadonlyMap<string, string | undefined>;
  readonly rowActivity?: ReadonlyMap<string, ToolRecord | undefined>;
  readonly toolLinks?: ReadonlyMap<string, ToolRecord>;
}
const EMPTY: Position = {};

/** Append-only journal projection. Text navigation and tool detail use
 * separate links; a page of text never has to walk or serialize tool results. */
export class ConversationTranscript {
  private readonly positions = new Map<string, Position>();
  private readonly rows = new Map<string, { entry: TranscriptEntry; before: string | undefined; timestamp: number; activity?: ToolRecord; delivery?: true }>();
  private readonly tools = new Map<string, ToolRecord>();
  private readonly checkpointPrefixes = new Map<string, Position | undefined>();
  private readonly imageValidation = new WeakMap<object, { url: string; image: TranscriptImage | undefined }>();

  constructor(private readonly entries: ReadonlyMap<string, SessionEntry>) {}

  private *images(content: unknown): Generator<TranscriptImage> {
    if (!Array.isArray(content)) return;
    let count = 0;
    for (const part of content) {
      if (!part || typeof part !== 'object' || part.type !== 'image_url') continue;
      const url = part.image_url?.url;
      if (typeof url !== 'string' || url.length > 8 * 1024 * 1024 + 40) {
        this.imageValidation.delete(part);
        continue;
      }
      // Fresh views share an index, but reuse validation only for the same URL.
      let checked = this.imageValidation.get(part);
      if (checked?.url !== url) {
        const match = imageData.exec(url);
        checked = { url, image: match ? { mimeType: match[1]!, data: match[2]! } : undefined };
        this.imageValidation.set(part, checked);
      }
      if (!checked.image) continue;
      yield checked.image;
      if (++count === MAX_TRANSCRIPT_IMAGES) return;
    }
  }

  private visibleRole(message: AgentMessage): TranscriptEntry['role'] | undefined {
    const { role, content, meta } = message;
    if ((role !== 'user' && role !== 'assistant') || isSystemNoteMessage(message) ||
        meta?.hubPlaceholder === true || typeof meta?.ashubCheckpoint === 'string') return;
    if (transcriptText(role, content).trim() || (role === 'user' && !this.images(content).next().done)) return role;
  }

  add(e: SessionEntry): void {
    const parent = e.parentId === null ? EMPTY : this.positions.get(e.parentId) ?? EMPTY;
    let position = parent;
    if (e.type === "message" && e.message) {
      const marker = e.message.meta?.ashubCheckpoint;
      if (typeof marker === "string") {
        const prefix = this.checkpointPrefix(marker);
        if (prefix) {
          position = this.entries.get(e.parentId)?.type === "session"
            ? prefix : this.merge(parent, prefix);
        }
      } else {
        const role = this.visibleRole(e.message);
        if (role) {
          const result = role === 'assistant' && parent.activity?.call?.function?.name === 'conversation_deliver'
            ? this.entries.get(e.parentId) : undefined;
          const request = result?.type === 'message' ? this.entries.get(result.parentId) : undefined;
          const delivery = isDeliveryReply(e.message, result?.type === 'message' ? result.message : undefined,
            request?.type === 'message' ? request.message : undefined);
          this.rows.set(e.id, { entry: { id: e.id, role, content: e.message.content }, before: parent.latest,
            timestamp: e.timestamp, activity: parent.activity, ...(delivery && {delivery: true}) });
          position = this.extend(parent, e.id, role);
        }
        if (e.message.role === 'assistant') {
          const batch = new Map<string, ToolCall | null>();
          for (const call of e.message.tool_calls ?? []) {
            if (typeof call?.id === 'string' && call.id) batch.set(call.id, batch.has(call.id) ? null : call);
          }
          if (batch.size || position.batch) position = { ...position, batch: batch.size ? { calls: batch, userId: parent.latestUser } : undefined };
        } else if (e.message.role === 'tool') {
          const activity: ToolRecord = { id: e.id, before: parent.activity?.id, count: (parent.activity?.count ?? 0) + 1,
            call: e.message.tool_call_id ? parent.batch?.calls.get(e.message.tool_call_id) ?? undefined : undefined,
            userId: parent.batch?.userId, timestamp: e.timestamp, message: e.message };
          this.tools.set(e.id, activity);
          position = { ...position, activity };
        }
      }
    }
    this.positions.set(e.id, position);
  }

  private extend(parent: Position, id: string, role: TranscriptEntry["role"]): Position {
    return {
      latest: id,
      latestUser: role === "user" ? id : parent.latestUser,
      latestAssistant: role === "assistant" ? id : parent.latestAssistant,
      batch: parent.batch,
      predecessors: parent.predecessors,
      rowActivity: parent.rowActivity,
      toolLinks: parent.toolLinks,
    };
  }

  private checkpointPrefix(id: string): Position | undefined {
    if (this.checkpointPrefixes.has(id)) return this.checkpointPrefixes.get(id);
    const checkpoint = this.entries.get(id);
    // Native journals write the source and checkpoint before a marker. Do
    // not follow forward references in ambiguous legacy checkpoint graphs.
    if (checkpoint?.type !== "compaction" || !this.positions.has(id)) return;
    const seen = new Set<string>();
    let cursor: string | null = checkpoint.parentId;
    while (cursor && !seen.has(cursor)) {
      const entry = this.entries.get(cursor);
      if (!entry) break;
      if (entry.id === checkpoint.firstKeptId) {
        const prefix = entry.parentId === null ? EMPTY : this.positions.get(entry.parentId);
        this.checkpointPrefixes.set(id, prefix);
        return prefix;
      }
      seen.add(cursor);
      cursor = entry.parentId;
    }
    this.checkpointPrefixes.set(id, undefined);
  }

  private previous(position: Position, id: string): string | undefined {
    const links = position.predecessors;
    return links?.has(id) ? links.get(id) : this.rows.get(id)?.before;
  }

  private activityAt(position: Position, id: string) {
    return position.rowActivity?.has(id) ? position.rowActivity.get(id) : this.rows.get(id)?.activity;
  }

  private merge(parent: Position, prefix: Position): Position {
    if (!parent.latest) return prefix;
    if (!prefix.latest) return parent;
    // Non-leading markers can overlap existing sources. Keep first occurrence
    // order, with branch-local links only for the imported rows.
    const seen = new Set<string>();
    for (let id: string | undefined = parent.latest; id !== undefined; id = this.previous(parent, id)) seen.add(id);
    const imported: string[] = [];
    for (let id: string | undefined = prefix.latest; id !== undefined; id = this.previous(prefix, id)) {
      if (!seen.has(id)) imported.push(id);
    }
    if (!imported.length) return parent;
    const predecessors = new Map(parent.predecessors);
    const rowActivity = new Map(parent.rowActivity);
    const toolLinks = new Map(parent.toolLinks);
    // A fork may already contain part of the source tool chain. Keep each
    // result once and re-link only in this view, never in the journal.
    const used = new Set<string>();
    const collect = (from: Position, tail?: ToolRecord) => {
      const chain: ToolRecord[] = [];
      while (tail && !used.has(tail.id)) {
        used.add(tail.id);
        chain.push(tail);
        tail = tail.before ? from.toolLinks?.get(tail.before) ?? this.tools.get(tail.before) : undefined;
      }
      return chain.reverse();
    };
    collect(parent, parent.activity);
    for (const id of seen) collect(parent, this.activityAt(parent, id));
    const appendTools = (tail?: ToolRecord, source?: ToolRecord) => {
      for (const tool of collect(prefix, source)) {
        const count = (tail?.count ?? 0) + 1;
        tail = tool.before === tail?.id && tool.count === count ? tool : { ...tool, before: tail?.id, count };
        if (tail !== this.tools.get(tool.id)) toolLinks.set(tool.id, tail);
      }
      return tail;
    };
    let position: Position = { ...parent, predecessors, rowActivity, toolLinks };
    for (const id of imported.reverse()) {
      const tail = appendTools(position.activity, this.activityAt(prefix, id));
      if (tail !== this.rows.get(id)?.activity) rowActivity.set(id, tail);
      predecessors.set(id, position.latest);
      position = this.extend(position, id, this.rows.get(id)!.entry.role);
    }
    // Only import trailing tools when their visible predecessor was imported
    // as the new tail. Never attach them to an unrelated overlapping fork.
    if (position.latest === prefix.latest) return { ...position, activity: appendTools(undefined, prefix.activity), batch: prefix.batch };
    return position;
  }

  view(leaf: string, scope: string): TranscriptIndex {
    const position = this.positions.get(leaf) ?? EMPTY;
    const { latest, latestUser, latestAssistant, predecessors, activity, toolLinks } = position;
    const anchor = (value?: ToolRecord) => value && { id: value.id, count: value.count };
    return Object.freeze({
      latest, latestUser, latestAssistant, scope, trailingActivity: anchor(activity),
      activityBefore: (id: string) => anchor(this.activityAt(position, id)),
      before: (id: string) => predecessors?.has(id) ? predecessors.get(id) : this.rows.get(id)?.before,
      entry: (id: string) => {
        const row = this.rows.get(id)?.entry;
        // Return unprojected content without handing out a mutable journal object.
        return row && { ...row, content: structuredClone(row.content) };
      },
      textEntry: (id: string) => {
        const row = this.rows.get(id);
        if (!row) return;
        let imageCount = 0;
        if (row.entry.role === 'user') for (const _ of this.images(row.entry.content)) imageCount++;
        return { id, role: row.entry.role, text: transcriptText(row.entry.role, row.entry.content), timestamp: row.timestamp,
          imageCount, activity: anchor(this.activityAt(position, id)),
          ...(row.delivery && { delivery: row.delivery }) };
      },
      toolLink: (id: string) => {
        const item = toolLinks?.get(id) ?? this.tools.get(id);
        return item && { id, count: item.count, before: item.before, callId: item.call?.id, name: item.call?.function?.name, userId: item.userId };
      },
      matchesRebuiltTool: (id: string, name: unknown, input: unknown, output: string) => {
        const item = toolLinks?.get(id) ?? this.tools.get(id);
        if (!item?.call || (item.call.function?.name ?? 'tool') !== name) return false;
        // Branch replay serializes the kernel's textual representation. The
        // history detail instead exposes a clean transcript and an image count.
        let args: unknown;
        try { if (item.call.function?.arguments) args = JSON.parse(item.call.function.arguments); } catch { /* Same fallback as branch replay. */ }
        return JSON.stringify(args) === JSON.stringify(input) && extractText(item.message.content) === output;
      },
      toolResult: (id: string) => {
        const item = toolLinks?.get(id) ?? this.tools.get(id);
        if (!item) return undefined;
        const { message, call, before, timestamp } = item;
        const content = Array.isArray(message.content) ? message.content.filter(p => p?.type !== 'image_url') : message.content;
        return { id, before, timestamp, name: typeof call?.function?.name === 'string' ? call.function.name
          : typeof message.name === 'string' ? message.name : '',
          input: typeof call?.function?.arguments === 'string' ? call.function.arguments : '',
          output: transcriptText('assistant', content),
          imagesOmitted: Array.isArray(message.content) ? message.content.filter(p => p?.type === 'image_url').length : 0 };
      },
      image: (id: string, imageIndex: number) => {
        const entry = this.rows.get(id)?.entry;
        if (entry?.role !== 'user' || !Number.isInteger(imageIndex) || imageIndex < 0 || imageIndex >= MAX_TRANSCRIPT_IMAGES) return;
        for (const image of this.images(entry.content)) {
          if (imageIndex-- === 0) return { ...image }; // Never share the cached object with callers.
        }
      },
    });
  }
}
