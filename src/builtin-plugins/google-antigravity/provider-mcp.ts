import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { LocalModelRequest } from '../../integrations.js';
import { isRecord } from './record.js';

export type Block = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
type Reply = (content: Block[], isError?: boolean) => void;
type Call = (name: string, args: Record<string, unknown>, reply: Reply) => void;

// Reject malformed wire arguments before they can reach a tool's formatter.
// Tool-specific constraints, path checks and approvals remain kernel-owned.
function matches(value: unknown, schema: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (!isRecord(schema)) return schema !== false;
  if (Array.isArray(schema.enum) && schema.enum.every(v => v === null || typeof v !== 'object') && !schema.enum.includes(value)) return false;
  // Validate the wire shapes used by alpha's nested workflow and batch
  // parameters. Leave arbitrary oneOf branches (patterns, refs, etc.) to
  // the owning tool: a partial validator cannot prove exclusivity there.
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some(s => matches(value, s, depth + 1))) return false;
  if (Array.isArray(schema.type)) return schema.type.some(type => typeof type === 'string' && matches(value, {...schema, type, anyOf: undefined}, depth + 1));
  if (isRecord(value) && Array.isArray(schema.oneOf) && schema.oneOf.every(s =>
    isRecord(s) && Object.keys(s).length === 1 && Array.isArray(s.required))) {
    if (schema.oneOf.filter(s => s.required.every((k: string) => Object.hasOwn(value, k))).length !== 1) return false;
  }
  if (typeof value === 'number' && ((typeof schema.minimum === 'number' && value < schema.minimum) ||
      (typeof schema.maximum === 'number' && value > schema.maximum))) return false;
  if (Array.isArray(value) && ((typeof schema.minItems === 'number' && value.length < schema.minItems) ||
      (typeof schema.maxItems === 'number' && value.length > schema.maxItems))) return false;
  switch (schema.type) {
    case 'object': {
      if (!isRecord(value)) return false;
      if (Array.isArray(schema.required) && schema.required.some(k => typeof k !== 'string' || !Object.hasOwn(value, k))) return false;
      const props = isRecord(schema.properties) ? schema.properties : {};
      return Object.entries(value).every(([k,v]) => matches(v, Object.hasOwn(props, k) ? props[k] : schema.additionalProperties, depth + 1));
    }
    case 'array': return Array.isArray(value) && value.every(v => matches(v, schema.items, depth + 1));
    case 'integer': return Number.isSafeInteger(value);
    case 'number': return Number.isFinite(value);
    case 'string': case 'boolean': return typeof value === schema.type;
    case 'null': return value === null;
    default: return true;
  }
}

// Only show declared field names and types, never submitted values or schema defaults.
function argumentHint(schema: unknown, depth = 0): string {
  if (!isRecord(schema) || depth > 3) return '…';
  if (schema.type === 'array') return `[${argumentHint(schema.items, depth + 1)}]`;
  if (schema.type !== 'object' || !isRecord(schema.properties)) {
    return typeof schema.type === 'string' && /^(string|integer|boolean|number|null)$/.test(schema.type) ? schema.type : '…';
  }
  const properties = schema.properties;
  const keys = Object.keys(properties);
  const fields = keys.slice(0, 6).map(key => {
    if (!/^[a-zA-Z_][\w-]{0,47}$/.test(key)) return '…';
    const required = Array.isArray(schema.required) && schema.required.includes(key);
    return `${key}${required ? '' : '?'}: ${argumentHint(properties[key], depth + 1)}`;
  });
  if (keys.length > 6) fields.push('…');
  return `{${fields.join(', ')}}`;
}

// One authenticated connection per isolated ACP session. This process has no capability
// to execute tools: a call is an offer to the kernel, not an approval.
export async function openModelMcp(tools: LocalModelRequest['tools'], call: Call, fail: (err: Error) => void, rejected?: () => void) {
  const visible = new Map((tools ?? []).flatMap(tool => tool.type === 'function' ? [[tool.function.name, {
    name: tool.function.name, description: tool.function.description,
    inputSchema: tool.function.parameters ?? { type: 'object', properties: {} },
  }] as const] : []));
  if (!visible.size) return;
  const name = `alpha_${randomBytes(5).toString('hex')}`;
  const prefix = `mcp_${name}_`;
  const key = randomBytes(32).toString('hex');
  let peer: Socket | undefined, initialized = false, listed = false, closed = false;
  const sockets = new Set<Socket>();
  const active = new Set<number | string>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      sockets.delete(socket);
      if (!closed && peer === socket) fail(Error('Antigravity tool channel disconnected'));
    });
    socket.setTimeout(5000, () => socket.destroy());
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      while (!closed && buffer.includes('\n')) {
        const end = buffer.indexOf('\n');
        if (end > 2 * 1024 * 1024) return socket.destroy();
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (socket !== peer) {
          if (peer || Buffer.byteLength(line) !== key.length || !timingSafeEqual(Buffer.from(line), Buffer.from(key))) return socket.destroy();
          peer = socket;
          socket.setTimeout(0);
          continue;
        }
        try { dispatch(JSON.parse(line), socket); }
        catch { socket.destroy(); return; }
      }
      if (buffer.length > 2 * 1024 * 1024) socket.destroy();
    });
  });
  function dispatch(message: unknown, socket: Socket) {
    if (!isRecord(message) || message.jsonrpc !== '2.0') return;
    const { id, method, params } = message;
    const input = isRecord(params) ? params : {};
    if (method === 'notifications/cancelled' && active.has(input.requestId as string)) {
      fail(Error('Antigravity cancelled the tool request')); return;
    }
    if (typeof id !== 'string' && typeof id !== 'number') return;
    const send = (data: object) => {
      if (!closed && !socket.destroyed) socket.write(JSON.stringify({ jsonrpc: '2.0', id, ...data }) + '\n');
    };
    const error = (code: number, message: string) => send({ error: { code, message } });
    if (method === 'initialize' && !initialized) {
      initialized = true;
      const version = String(input.protocolVersion);
      send({ result: { protocolVersion: ['2025-11-25','2025-06-18','2025-03-26','2024-11-05'].includes(version) ? version : '2025-11-25',
        capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' } } });
      return;
    }
    if (!initialized) return error(-32002, 'Not initialized');
    if (method === 'ping') return send({ result: {} });
    if (method === 'tools/list') {
      listed = true;
      return send({ result: { tools: [...visible.values()] } });
    }
    if (method !== 'tools/call') return error(-32601, 'Method not found');
    const tool = typeof input.name === 'string' && visible.get(input.name);
    const args = input.arguments === undefined ? {} : input.arguments;
    if (!listed || !tool || !isRecord(args) || active.has(id) || active.size >= 16) {
      rejected?.();
      return error(-32602, 'Invalid or unavailable tool request');
    }
    if (!matches(args, tool.inputSchema)) {
      rejected?.();
      const hint = argumentHint(tool.inputSchema);
      return error(-32602, `Invalid tool arguments; not executed. Schema (? optional): ${hint.length > 320 ? hint.slice(0, 320) + '…' : hint}`);
    }
    active.add(id);
    call(tool.name, args, (content, isError = false) => {
      if (active.delete(id)) send({ result: { content, isError } });
    });
  }
  const close = () => {
    closed = true;
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  server.maxConnections = 4;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  } catch (error) { close(); throw error; }
  server.on('error', fail);
  const address = server.address();
  if (!address || typeof address === 'string') { close(); throw Error('Could not open Antigravity tool channel'); }
  return {
    close, listed: () => listed,
    // Lazy MCP clients may expose only call_mcp_tool, not its target names.
    toolNames: [...visible.keys()],
    // agy 1.5.18 sends `mcp_<server>_<tool>` in the structured name, not
    // _meta. Both names can contain underscores. Never infer identity from
    // the title, arguments or tool description; conflicting identities fail.
    authorize(tool: unknown) {
      if (closed || !listed || !isRecord(tool)) return false;
      // agy >=1.5.26 wraps lazy MCP tools. Only the dedicated wrapper can
      // use this path: never infer a grant from an arbitrary execute payload.
      if (tool.kind === 'execute' && tool.name === 'call_mcp_tool') {
        const { args, rawInput } = tool;
        return tool._meta === undefined && isRecord(args) && isRecord(rawInput) &&
          args.ServerName === name && rawInput.ServerName === name &&
          typeof args.ToolName === 'string' && rawInput.ToolName === args.ToolName && visible.has(args.ToolName);
      }
      if (tool.kind !== 'other') return false;
      const meta = tool._meta;
      if (meta !== undefined) {
        if (!isRecord(meta) || meta.serverName !== name || typeof meta.toolName !== 'string' || !visible.has(meta.toolName)) return false;
        return tool.name === undefined || tool.name === prefix + meta.toolName;
      }
      return typeof tool.name === 'string' && tool.name.startsWith(prefix) && visible.has(tool.name.slice(prefix.length));
    },
    descriptor: {
      name, command: process.execPath, args: [fileURLToPath(new URL('./provider-stdio.js', import.meta.url))],
      env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }, { name: 'ALPHA_MCP_PORT', value: String(address.port) }, { name: 'ALPHA_MCP_KEY', value: key }],
    },
  };
}
