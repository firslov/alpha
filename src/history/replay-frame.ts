// Leave half the safe integer range for live allocation. A corrupt persisted
// counter at MAX_SAFE_INTEGER would make ++ repeat IDs for every session.
export function isRestorableFrameId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 2 ** 52;
}

/** Read the small metadata envelope without parsing a potentially multi-megabyte
 * tool result/image. Noncanonical legacy frames retain the general JSON path. */
export function replayEventName(frame: string): string {
  const firstLine = frame.startsWith('data: ');
  const marker = firstLine ? 0 : frame.indexOf('\ndata: ');
  if (marker < 0) return '';
  const start = marker + (firstLine ? 6 : 7);
  const name = (meta: unknown) => {
    const value = (meta as { name?: unknown } | null)?.name;
    return typeof value === 'string' ? value : '';
  };
  const end = frame.indexOf('\n', start);
  const lineEnd = end < 0 ? frame.length : end;
  // Only skip parsing the payload for large frames. A torn small event can
  // end in a nested '}' even when the envelope itself was never completed.
  if (lineEnd - start > 4096 && frame[lineEnd - 1] === '}' && frame.startsWith('{"meta":{', start)) {
    let depth = 0, quoted = false, escaped = false;
    const metaStart = start + 8;
    for (let i = metaStart; i < Math.min(lineEnd, metaStart + 4096); i++) {
      const c = frame[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        try {
          const event = name(JSON.parse(frame.slice(metaStart, i + 1)));
          // Restore uses these names alone to start, end or discard replies.
          if (event === 'hub:branch-switched' || event === 'agent:processing-done' ||
              event === 'agent:processing-start' || event === 'agent:error' || event === 'agent:cancelled') break;
          return event;
        } catch { break; }
      }
    }
  }
  try { return name(JSON.parse(frame.slice(start, end < 0 ? undefined : end)).meta); }
  catch { return ''; }
}

export type InterruptedReply = { text: string; terminal: 'agent:cancelled' | 'agent:error'; message?: string };

/** Only collect stopped replies with stable owners that finished before the
 * exact rewind target. Treat branch resets and new prompts as boundaries. */
export function interruptedRepliesBefore(frames: Iterable<string>, entryId?: string): Map<string, InterruptedReply> | undefined {
  type Turn = { entryId?: string; queryId?: string; reply?: InterruptedReply };
  const turns: Turn[] = [], tags = new Map<string, string | null>(), queryUses = new Map<string, number>();
  let open: Turn | undefined, segments: string[] = [];
  const end = () => { open = undefined; segments = []; };
  const payloadOf = (frame: string) => JSON.parse(frame.match(/^data: ([^\r\n]+)$/m)?.[1] ?? 'null')?.payload;
  for (const frame of frames) {
    const name = replayEventName(frame);
    if (name === 'hub:branch-switched') { turns.length = 0; tags.clear(); queryUses.clear(); end(); continue; }
    if (name === 'agent:processing-done') { end(); continue; }
    if (name === 'agent:response-segment') { if (open) segments.push(frame); continue; }
    if (name !== 'agent:query' && name !== 'agent:query-tagged' && (!open || (name !== 'agent:cancelled' && name !== 'agent:error'))) continue;
    try {
      const payload = payloadOf(frame);
      if (name === 'agent:query') {
        if (payload?.command) continue;
        end();
        open = {entryId: typeof payload?.entryId === 'string' ? payload.entryId : undefined,
          queryId: typeof payload?.queryId === 'string' ? payload.queryId : undefined};
        if (open.queryId) queryUses.set(open.queryId, (queryUses.get(open.queryId) ?? 0) + 1);
        turns.push(open);
      } else if (name === 'agent:query-tagged') {
        if (typeof payload?.queryId !== 'string' || typeof payload.entryId !== 'string') continue;
        const prior = tags.get(payload.queryId);
        tags.set(payload.queryId, prior === undefined || prior === payload.entryId ? payload.entryId : null);
      } else if (open && (name === 'agent:cancelled' || name === 'agent:error')) {
        const text = segments.map(segment => {
          const value = payloadOf(segment)?.text;
          return typeof value === 'string' ? value : '';
        }).join('');
        if (text.trim()) open.reply = {text, terminal:name,
          ...(typeof payload?.message === 'string' ? {message:payload.message} : {})};
        end();
      }
    } catch { end(); }
  }
  const ownerUses = new Map<string, number>();
  const owners = turns.map(turn => {
    // A late tag may belong to a query after the cutoff. Neither its query
    // ID nor its stable journal target can resolve an ambiguous occurrence.
    const tagged = turn.queryId && queryUses.get(turn.queryId) === 1 ? tags.get(turn.queryId) : undefined;
    // A conflicting tag invalidates this turn, not its evidence of a duplicate ID.
    const id = turn.entryId ?? tagged;
    if (id) ownerUses.set(id, (ownerUses.get(id) ?? 0) + 1);
    if (tagged === null || (tagged && turn.entryId && tagged !== turn.entryId)) return undefined;
    return id;
  });
  // An archive has no rewind cutoff; include the final interrupted turn.
  if (entryId !== undefined && ownerUses.get(entryId) !== 1) return;
  const at = entryId === undefined ? turns.length : owners.indexOf(entryId);
  const replies = new Map<string, InterruptedReply>();
  for (let i = 0; i < at; i++) {
    const id = owners[i], reply = turns[i]?.reply;
    if (id && reply && ownerUses.get(id) === 1) replies.set(id, reply);
  }
  return replies.size ? replies : undefined;
}

interface SubagentReplayOutcome {
  subagentOutcome: true;
  cancelled?: true;
  degraded?: 'budget' | 'iterations' | null;
  error?: string;
}

type InterruptedSubagent = { subagentId?: string; toolCallId?: string; task?: string };
type InterruptedSwarm = { swarmId: string; done: number; failed: number };
const childPresets = new Set(['plan', 'explore', 'review', 'research', 'implement', 'subagent_resume']);
const launchesChild = (name: string, action?: unknown) => name === 'spawn_agent' || childPresets.has(name) || (name === 'subagent_custom' && action === 'run');

/** A cold bridge owns no previous running children or continuation state.
 * Keep completed outcomes while removing expired handles, then settle the
 * children/launchers that were still active when their old bridge ended. */
export function recoverSubagentReplay(frames: string[]): { children: InterruptedSubagent[]; swarms: InterruptedSwarm[] } {
  // Historical bridges can reuse a child ID. Match distinct launches by
  // call ID while retaining the legacy single-owner fallback for untagged frames.
  const children = new Map<string, InterruptedSubagent[]>();
  const swarms = new Map<string, InterruptedSwarm>();
  const queued = new Map<string, { task?: string; batch: boolean }>();
  const launchOwners = new Map<string, Set<string>>();
  for (const [index, frame] of frames.entries()) {
    const name = replayEventName(frame);
    if (name !== 'subagent:started' && name !== 'subagent:done' && !name.startsWith('subagent:swarm-') && name !== 'agent:tool-started' &&
        !(name === 'agent:tool-completed' && queued.size)) continue;
    try {
      const event = JSON.parse(frame.match(/^data: ([^\r\n]+)$/m)?.[1] ?? 'null');
      const p = event?.payload;
      if (!p || typeof p !== 'object') continue;
      if (typeof p.swarmId === 'string' && name.startsWith('subagent:swarm-')) {
        if (name === 'subagent:swarm-started') swarms.set(p.swarmId, { swarmId: p.swarmId, done: 0, failed: 0 });
        else if (name === 'subagent:swarm-done') swarms.delete(p.swarmId);
        else if (name === 'subagent:swarm-progress') {
          const swarm = swarms.get(p.swarmId);
          if (swarm && Number.isSafeInteger(p.done) && p.done >= 0 && Number.isSafeInteger(p.failed) && p.failed >= 0) {
            swarm.done = p.done;
            swarm.failed = p.failed;
          }
        }
        continue;
      }
      const subagentId = typeof p.subagentId === 'string' && p.subagentId ? p.subagentId : undefined;
      const toolCallId = typeof p.toolCallId === 'string' && p.toolCallId ? p.toolCallId : undefined;
      const task = typeof p.task === 'string' ? p.task : undefined;
      if (name === 'subagent:started' && subagentId) {
        if (toolCallId) {
          // Each batch child has its own card; only a tool receipt or a
          // launcher cancellation can settle the separate aggregate card.
          if (!queued.get(toolCallId)?.batch) queued.delete(toolCallId);
          let owners = launchOwners.get(toolCallId);
          if (!owners) launchOwners.set(toolCallId, owners = new Set());
          owners.add(subagentId);
        }
        const active = children.get(subagentId);
        const child = { subagentId, toolCallId, task };
        if (!active) children.set(subagentId, [child]);
        else if (toolCallId && active.every(item => item.toolCallId && item.toolCallId !== toolCallId)) active.push(child);
      } else if (name === 'subagent:done') {
        if (subagentId) {
          // Even a late receipt from a previous launch has lost its handle.
          if (p.cancelled !== true && !p.error && p.resumable !== false) {
            p.resumable = false;
            frames[index] = frame.replace(/^data: [^\r\n]+$/m, () => 'data: ' + JSON.stringify(event));
          }
          const active = children.get(subagentId);
          if (!active) continue;
          const slot = toolCallId ? active.findIndex(item => !item.toolCallId || item.toolCallId === toolCallId) : active.length - 1;
          if (slot < 0) continue;
          active.splice(slot, 1);
          if (!active.length) children.delete(subagentId);
          if (toolCallId) launchOwners.get(toolCallId)?.delete(subagentId);
        } else if (toolCallId) queued.delete(toolCallId);
      } else if (toolCallId && name === 'agent:tool-started') {
        launchOwners.delete(toolCallId);
        queued.delete(toolCallId);
        if (launchesChild(p.name, p.rawInput?.action)) queued.set(toolCallId, {
          task: typeof p.rawInput?.task === 'string' ? p.rawInput.task : undefined,
          batch: p.name === 'spawn_agent' && Array.isArray(p.rawInput?.tasks),
        });
      } else if (toolCallId && name === 'agent:tool-completed') queued.delete(toolCallId);
    } catch { /* An unreadable event cannot identify an interrupted child. */ }
  }
  const interrupted: InterruptedSubagent[] = [];
  for (const group of children.values()) {
    // A reused launch ID must not cancel its new owner. Settle keyed children
    // first, then unwind untagged completions in the same order as the client.
    const untagged: InterruptedSubagent[] = [];
    for (const item of group) {
      if (item.toolCallId && item.subagentId && !launchOwners.get(item.toolCallId)?.has(item.subagentId))
        untagged.push({ subagentId: item.subagentId, task: item.task });
      else interrupted.push(item);
    }
    interrupted.push(...untagged.reverse());
  }
  for (const [toolCallId, { task }] of queued) interrupted.push({ toolCallId, task });
  return { children: interrupted, swarms: [...swarms.values()] };
}

const toolKey = (entryId: string, callId: string) => JSON.stringify([entryId, callId]);

/** A branch rebuild can reuse a child only when the original launch and
 * the retained tool call both belong to the same user entry. */
export function subagentReplayState(frames: string[]) {
  type Child = { subagentId: string; toolCallId: string; task: string; type?: string; label?: string };
  const toolStarts = new Map<string, { entryId?: string; name?: string; task?: string; batch?: boolean; linked?: boolean; ambiguousQueue: boolean }>();
  const launches = new Map<string, Map<string, { entryId: string; batch?: boolean }>>();
  const running = new Map<string, { name: string; requestedTask?: string; payload: Child }>();
  const batches = new Map<string, { counts: Map<string, number>; children: Map<string, Child> }>();
  const taskCounts = (tasks: { task?: unknown }[]) => {
    const counts = new Map<string, number>();
    for (const item of tasks) if (typeof item?.task === 'string') counts.set(item.task, (counts.get(item.task) ?? 0) + 1);
    return counts;
  };
  const seen = new Set<string>(), ambiguous = new Set<string>();
  const saved = new Map<string, SubagentReplayOutcome>();
  const steeringEntries = new Set<string>();
  let entryId: string | undefined;
  for (const frame of frames) {
    const name = replayEventName(frame);
    if (name !== 'agent:query' && name !== 'agent:tool-started' && name !== 'subagent:started' && name !== 'subagent:done' &&
        !(name === 'agent:tool-completed' && frame.includes('"subagentOutcome":true'))) continue;
    try {
      const p = JSON.parse(frame.match(/^data: ([^\r\n]+)$/m)?.[1] ?? 'null')?.payload;
      if (!p || typeof p !== 'object') continue;
      if (name === 'agent:query') {
        if (p.command !== true) {
          entryId = typeof p.entryId === 'string' ? p.entryId : undefined;
          if (entryId && p.steering === true) steeringEntries.add(entryId);
        }
        continue;
      }
      const childId = typeof p.subagentId === 'string' && p.subagentId ? p.subagentId : undefined;
      const owners = childId ? launches.get(childId) : undefined;
      const callId = typeof p.toolCallId === 'string' && p.toolCallId ? p.toolCallId
        : name === 'subagent:done' && owners ? [...owners.keys()].at(-1) : undefined;
      if (!callId) continue;
      if (name === 'agent:tool-started') {
        const previous = toolStarts.get(callId);
        toolStarts.set(callId, {
          entryId, ambiguousQueue: !!previous && !previous.linked,
          ...(launchesChild(p.name, p.rawInput?.action) ? {
            name: p.name, task: typeof p.rawInput?.task === 'string' ? p.rawInput.task : undefined,
            batch: p.name === 'spawn_agent' && Array.isArray(p.rawInput?.tasks),
          } : {}),
        });
        if (entryId) {
          const key = toolKey(entryId, callId);
          if (seen.has(key)) { ambiguous.add(key); saved.delete(key); }
          seen.add(key);
          if (toolStarts.get(callId)?.batch) batches.set(key, { counts: taskCounts(p.rawInput.tasks), children: new Map() });
        }
        continue;
      }
      const start = toolStarts.get(callId);
      if (name === 'subagent:started') {
        const owner = start ? start.entryId : entryId;
        if (owner && childId && !owners?.has(callId) && (!start?.linked || start.batch)) {
          const group = owners ?? new Map();
          group.set(callId, { entryId: owner, batch: start?.batch });
          if (!owners) launches.set(childId, group);
          if (start) start.linked = true;
          const key = toolKey(owner, callId);
          const payload: Child = {
            subagentId: p.subagentId, toolCallId: callId, task: typeof p.task === 'string' ? p.task : '',
            ...(typeof p.type === 'string' ? { type: p.type } : {}),
            ...(typeof p.label === 'string' ? { label: p.label } : {}),
          };
          const requestedTask = start?.name === 'subagent_custom' ? start.task?.trim() : start?.task;
          if (start?.batch) {
            batches.get(key)?.children.set(childId, payload);
          } else if (start?.name && (requestedTask !== undefined && requestedTask === p.task ||
              start.name === 'spawn_agent' && requestedTask === undefined)) {
            running.set(key, { name: start.name, requestedTask, payload });
          }
        }
        continue;
      }
      let owner: string | undefined;
      if (name === 'subagent:done') {
        const launch = owners?.get(callId);
        if (childId && owners && launch) {
          owners.delete(callId);
          if (!owners.size) launches.delete(childId);
          owner = launch.entryId;
          if (launch.batch) {
            // A child outcome must never replace the aggregate tool result.
            batches.get(toolKey(owner, callId))?.children.delete(childId);
            continue;
          }
          running.delete(toolKey(owner, callId));
        }
        // A queued preset or batch launcher can be cancelled independently
        // of any individual child. Keep it attached to the original tool.
        else if (!p.subagentId && p.cancelled === true && start && (!start.linked || start.batch) && !start.ambiguousQueue) {
          owner = start.entryId;
          start.linked = true;
        }
      } else if (p.subagentOutcome === true) {
        owner = entryId;
        if (start?.entryId === owner && start) start.linked = true;
      }
      if (!owner) continue;
      const key = toolKey(owner, callId);
      if (ambiguous.has(key)) continue;
      saved.set(key, {
        subagentOutcome: true,
        ...(p.cancelled === true ? { cancelled: true } : {}),
        ...(p.degraded === 'budget' || p.degraded === 'iterations' || p.degraded === null ? { degraded: p.degraded } : {}),
        ...(typeof p.error === 'string' ? { error: p.error } : {}),
      });
    } catch { /* An unreadable frame cannot establish a terminal status. */ }
  }
  return {
    steeringEntries,
    outcome: (userEntry: string, callId: string) => saved.get(toolKey(userEntry, callId)),
    activeBatch(userEntry: string, callId: string, tasks: unknown): Child[] {
      const key = toolKey(userEntry, callId);
      const batch = batches.get(key);
      if (!batch || ambiguous.has(key) || !Array.isArray(tasks)) return [];
      // A trimmed set of identical prompts cannot identify which child survived.
      const retained = taskCounts(tasks);
      return [...batch.children.values()].filter(child => retained.has(child.task) && retained.get(child.task) === batch.counts.get(child.task));
    },
    active(userEntry: string, callId: string, name: string | undefined, task: unknown) {
      const key = toolKey(userEntry, callId);
      if (ambiguous.has(key)) return undefined;
      const child = running.get(key);
      const requestedTask = name === 'subagent_custom' && typeof task === 'string' ? task.trim() : task;
      if (child && child.name === name && child.requestedTask === requestedTask) return child.payload;
      return undefined;
    },
  };
}
