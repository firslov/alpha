import * as fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

// Fresh images have priority in this budget; they are never removed, even
// when they exceed it. Only repeated history images may become references.
export const HISTORY_IMAGE_BYTES = 2 * 1024 * 1024;
const extensions: Record<string, string> = { png: "png", jpeg: "jpg", webp: "webp", gif: "gif" };
type Message = { role?: string; content?: unknown };
type Options = { messages?: Message[]; [key: string]: unknown };

// A reference is plain text on the wire. Only this immutable, host-created
// instance can stand in for an image during in-process history comparison.
// Never trust a pasted path/marker, or retain the image itself while idle.
export class ImageReference {
  readonly type = 'text';
  #identity: string;
  constructor(readonly text: string, image: unknown) {
    this.#identity = ImageReference.digest(image);
    Object.freeze(this);
  }
  private static digest(image: unknown) {
    return createHash('sha256').update(JSON.stringify(image)).digest('hex');
  }
  static historyPart(part: unknown) {
    if (part instanceof ImageReference) return ['image', part.#identity];
    if ((part as { type?: string } | null)?.type === 'image_url') return ['image', ImageReference.digest(part)];
    return ['other', part];
  }
}

/** Keep a lossless local reference before removing an old inline image from a
 * request. Use the existing session upload lifecycle (including deletion). */
export function imageContext(options: Options, uploads: string, sessionId: string, budget = HISTORY_IMAGE_BYTES): Options {
  if (!Array.isArray(options.messages)) return options;
  const project = imageProjector(options.tools, uploads, sessionId, budget);
  if (!project) return options;
  const messages = project(options.messages);
  return messages === options.messages ? options : { ...options, messages };
}

/** Request-scoped: admission and candidate cuts share verified references, but
 * the transport checks storage again. No image bytes are retained across calls. */
export function imageProjector(tools: unknown, uploads: string, sessionId: string, budget = HISTORY_IMAGE_BYTES) {
  if (!/^[\w-]+$/.test(sessionId) || !Array.isArray(tools) || !tools.some(t => t?.function?.name === 'read_file')) return;
  const references = new Map<string, string>();
  // Candidate cuts share immutable message parts within this one snapshot.
  const parts = new WeakMap<object, ImageReference>();
  return <T extends Message>(messages: T[]): T[] => projectImages(messages, uploads, sessionId, budget, references, parts);
}

function projectImages<T extends Message>(messages: T[], uploads: string, sessionId: string, budget: number,
  references: Map<string, string>, parts: WeakMap<object, ImageReference>): T[] {
  let lastAssistant = -1, lastUser = -1;
  messages.forEach((m, i) => { if (m.role === "assistant") lastAssistant = i; if (m.role === "user") lastUser = i; });
  const replacements = new Map<number, unknown[]>();
  let remaining = Math.max(0, budget);
  // Do not add a full history allowance on top of a large fresh image batch.
  // Keep all new images lossless and let older images be read back as needed.
  messages.forEach((message, i) => {
    if (!Array.isArray(message.content) || (i <= lastAssistant && i !== lastUser && ['user', 'tool'].includes(message.role ?? ''))) return;
    for (const part of message.content) {
      const url = typeof part?.image_url === 'string' ? part.image_url : part?.image_url?.url;
      if (part?.type === 'image_url' && typeof url === 'string' && url.startsWith('data:image/')) remaining = Math.max(0, remaining - url.length);
    }
  });
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    // Never discard unseen tool results, the current user's attachments, or
    // system/developer input. A later read_file result is fresh again.
    if (i > lastAssistant || i === lastUser || !["user", "tool"].includes(message.role ?? "") || !Array.isArray(message.content)) continue;
    for (let j = message.content.length - 1; j >= 0; j--) {
      const part = message.content[j];
      if (part?.type !== "image_url") continue;
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      if (typeof url !== "string") continue;
      // The rolling allowance belongs only to this turn. Once a new user
      // message starts, earlier turns have a stable, lossless representation.
      if (i > lastUser && url.startsWith('data:image/') && url.length <= remaining) { remaining -= url.length; continue; }
      let file = references.get(url);
      if (!file) {
        const match = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
        if (!match || match[2]!.length % 4) continue;
        try {
          const bytes = Buffer.from(match[2]!, 'base64');
          // read_file supports up to 5 MiB. Unsupported data stays in the request.
          if (!bytes.length || bytes.length > 5 * 1024 * 1024 || bytes.toString('base64') !== match[2]) continue;
          const digest = createHash('sha256').update(bytes).digest('hex');
          file = path.join(uploads, `${sessionId}_context_${digest}.${extensions[match[1]!]}`);
          const stat = fs.lstatSync(file, { throwIfNoEntry: false });
          if (stat) {
            if (!stat.isFile() || stat.size !== bytes.length || !fs.readFileSync(file).equals(bytes)) continue;
          } else {
            fs.mkdirSync(uploads, { recursive: true, mode: 0o700 });
            fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
          }
          references.set(url, file);
        } catch { continue; } // Fail open to the original, never a broken reference.
      }
      const content = replacements.get(i) ?? [...message.content];
      const text = `[Historical image preserved at ${JSON.stringify(file)}. To inspect it again, use read_file with this path and offset=1.]`;
      let ref = parts.get(part);
      if (!ref || ref.text !== text) {
        ref = new ImageReference(text, part);
        parts.set(part, ref);
      }
      content[j] = ref;
      replacements.set(i, content);
    }
  }
  if (!replacements.size) return messages;
  return messages.map((m, i) => replacements.has(i) ? { ...m, content: replacements.get(i) } : m);
}

const guarded = new WeakSet<object>();
/** The shared client also covers subagents and llm:invoke, which bypass the
 * main loop's conversation:prepare hook. Preserve stream/complete contracts. */
export function guardImageContext(value: unknown, uploads: string, sessionId: string): void {
  if (!value || typeof value !== "object" || guarded.has(value)) return;
  const client = value as { stream: (o: Options) => unknown; complete: (o: Options) => unknown };
  if (typeof client.stream !== "function" || typeof client.complete !== "function") return;
  for (const method of ["stream", "complete"] as const) {
    const original = client[method];
    client[method] = function (options) { return original.call(this, imageContext(options, uploads, sessionId)); };
  }
  guarded.add(value);
}
