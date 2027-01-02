import { BackendUnavailable } from '../integrations.js';
import { committedReplayBytes, replayFrames } from '../history/replay-writer.js';
import { isRestorableFrameId, recoverSubagentReplay } from '../history/replay-frame.js';
import { createHistoryReader } from "../history/history-reader.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { isExternalConversationKind, type Bridge, type CompactionStrategyHook } from "../bridges/types.js";
import type { Session } from "./session-types.js";
import type { SessionLifecycleAdapters, SessionLifecycleOptions } from "./session-lifecycle-types.js";

// Without a sidecar, compare the ordered visible history, not just the last
// text: a repeated prompt must not make an old projection look current.
function staleLegacyReplay(tree: NonNullable<Session['store']>, bytes: Buffer) {
  if (tree.getBranch().length !== tree.getAllEntries().length) return true;
  const index = tree.getTranscript(), ids: string[] = [];
  for (let id = index.latest; id; id = index.before(id)) ids.push(id);
  for (const frame of replayFrames(bytes)) {
    try {
      const { meta, payload } = JSON.parse(frame.match(/^data: ([^\r\n]+)$/m)?.[1] ?? 'null');
      const query = meta?.name === 'agent:query' && !payload?.command;
      if (!query && meta?.name !== 'agent:response-segment') continue;
      const id = ids.pop(), row = id && index.textEntry(id);
      if (!row || row.role !== (query ? 'user' : 'assistant')) return true;
      if (payload?.entryId && payload.entryId !== id) return true;
      if ((query ? payload?.query : payload?.text) !== row.text) return true;
    } catch { return true; }
  }
  return ids.length !== 0;
}

// Undefined means there is no ordinary query evidence in the legacy replay.
function replayFirstTurnDone(replay: readonly string[], parseFrameName: (frame: string) => string): boolean | undefined {
  let observed = false, pending = false;
  for (const frame of replay) {
    switch (parseFrameName(frame)) {
      case "agent:query": {
        try {
          const payload = JSON.parse(frame.match(/^data: ([^\r\n]+)$/m)?.[1] ?? 'null')?.payload;
          if (payload?.steering) break;
          pending = typeof payload?.query === "string" && !payload.command;
          observed ||= pending;
        } catch { pending = false; }
        break;
      }
      case "agent:cancelled":
      case "agent:error":
        pending = false;
        break;
      case "agent:processing-done":
        if (pending) return true;
        break;
    }
  }
  return observed ? false : undefined;
}

/** Install the retryable lazy restore state machine. Disk repair completes before
 * backend setup; cancellation never revives a deleted/archived conversation. */
export function installLazySessionRestore(
  sessions: Map<string, Session>, opts: SessionLifecycleOptions, session: Session,
  treePath: string, compactionStrategy: CompactionStrategyHook | undefined,
  adapters: SessionLifecycleAdapters,
): void {
  const id = session.id;
  const frameIdRe = /^id: (\d+)/;
  const { directory: SESSIONS_DIR, metadataPath: sessionMetaPath, saveMetadata: saveSessionMeta, persistReplay: persistReplayFile, advanceFrameSequence } = adapters.persistence;
  const { Store: SessionStore, createCapture, withContextLock, synthesizeBranchFrames, migrateLegacyQueryTags, tagLastQueryFrame } = adapters.history;
  const { routeEvent, sseFrame, isDroppedRestoreFrame, parseFrameName, replayFrameId } = adapters.events;
  const { syncAutoApprove } = adapters.configuration;
  const { stopIdleWatchdog, releaseClosedReplay } = adapters.runtime;
  session._ensureBridge = async () => {
    if (session._closing || session._closed || opts.signal?.aborted) throw new Error("session closing");
    if (session._restorePromise) return session._restorePromise;
    if (session.bridge) return;

    let restoreAborted = false;
    let rejectRestore!: (error: Error) => void;
    const cancelledRestore = new Promise<never>((_, reject) => { rejectRestore = reject; });
    void cancelledRestore.catch(() => {});
    const cancelRestore = () => { restoreAborted = true; rejectRestore(new Error("session closing")); };
    session._cancelRestore = cancelRestore;
    opts.signal?.addEventListener("abort", cancelRestore, { once: true });
    const registration = opts.backendIdentity?.(session.kind);
    const checkRestore = () => {
      if (restoreAborted || session._closing || session._closed || opts.signal?.aborted) throw new Error("session closing");
      if (registration !== opts.backendIdentity?.(session.kind)) throw new BackendUnavailable('Conversation backend changed; try again.');
    };
    const restoreTask = (async () => {
      let replayNeedsCheckpoint = false;
      // Old metadata can record a native kind with an ACP engine ID. Keep its
      // original replay as the source rather than replacing it with a tree.
      const treeReplay = session.kind === 'agent' && session.backendId !== 'acp';
      // ── Phase 2 lazy restore: load replay + messages from disk ──
      if (session._needsRestore) {
        try {
          let loadedReplay = false;
          let replayBytes: Buffer | undefined;
          // Keep bytes private until the checkpoint and branch are verified:
          // SSE can still serve session.replay when a restore rejects.
          try {
            const replayPath = path.join(SESSIONS_DIR, `${id}.replay.jsonl`);
            replayBytes = await Promise.race([fs.promises.readFile(replayPath), cancelledRestore]);
          } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }

          if (session._closing || session._closed) throw new Error("session closing");

          // Load / create SessionStore
          if (!session.store && session.kind === 'agent') {
            const historyOptions = { metaPath: sessionMetaPath(id), ...session._historyWriterLifecycle };
            try {
              if (fs.existsSync(treePath)) {
                session.store = new SessionStore(treePath, historyOptions);
              } else {
                session.store = new SessionStore(treePath, {
                  create: { cwd: session.cwd, sessionId: id },
                  ...historyOptions,
                });
              }
            } catch (err) {
              console.error(`[hub] lazy store init failed for ${id}:`, err);
              throw err;
            }
          }

          // All backends write a commit boundary. Only native sessions can
          // reconstruct a rejected projection from the active tree.
          {
            const tree = treeReplay ? session.store : undefined;
            const checkpoint = path.join(SESSIONS_DIR, `${id}.replay-state.json`);
            let raw: string | undefined;
            try {
              raw = await Promise.race([fs.promises.readFile(checkpoint, "utf-8"), cancelledRestore]);
              const saved = JSON.parse(raw);
              if (!saved || (typeof saved.leaf !== "string" && (tree || saved.leaf !== null))) throw new SyntaxError("invalid replay checkpoint");
              const committed = committedReplayBytes(replayBytes ?? Buffer.alloc(0), saved);
              replayNeedsCheckpoint = !!tree && committed.length !== replayBytes?.length;
              replayBytes = committed;
              if (tree && saved.leaf !== tree.getActiveLeaf()) {
                replayBytes = undefined;
                replayNeedsCheckpoint = true;
              }
            } catch (err) {
              const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
              if (!tree) {
                // Permit old files with no sidecar, but never overwrite the
                // only copy of an external conversation on a failed read.
                if (!missing) throw err;
              } else if (err instanceof SyntaxError || (missing && replayBytes?.length && fs.existsSync(treePath) && staleLegacyReplay(tree, replayBytes))) {
                // An unbound replay cannot identify the active fork after a
                // rewind. Preserve it before rebuilding from the journal.
                await withContextLock(session, async () => {
                  if (session._closing || session._closed) throw new Error("session closing");
                  const suffix = `.recovery-${Date.now()}-${randomBytes(4).toString("hex")}`;
                  if (!missing) await fs.promises.writeFile(checkpoint + suffix, raw ?? "", { flag: "wx" });
                  const replayPath = path.join(SESSIONS_DIR, `${id}.replay.jsonl`);
                  try { await fs.promises.copyFile(replayPath, replayPath + suffix, fs.constants.COPYFILE_EXCL); }
                  catch (backupError) { if ((backupError as NodeJS.ErrnoException).code !== "ENOENT") throw backupError; }
                });
                replayBytes = undefined;
              } else if (!missing) { throw err; }
              replayNeedsCheckpoint = !!tree;
            }
          }
          if (replayBytes) {
            const frames: string[] = [];
            let high = 0, ordered = true;
            for (const frame of replayFrames(replayBytes)) {
              if (isDroppedRestoreFrame(frame)) continue;
              const seq = replayFrameId(frame);
              if (!isRestorableFrameId(seq)) {
                // Keep the event in full history without advancing the client's cursor.
                ordered = false;
                frames.push(frame.replace(/^id:[^\n]*\n/, ''));
                continue;
              }
              if (seq <= high) ordered = false;
              else high = seq;
              frames.push(frame);
            }
            if (frames.some(f => !['session:title', 'agent:info'].includes(parseFrameName(f) ?? ''))) {
              session.replay = frames;
              session._replayUnordered = !ordered;
              loadedReplay = true;
              // A legacy tail may be unnumbered or out of order. Only committed,
              // safe IDs count toward the next live frame's high-water mark.
              advanceFrameSequence(high, true);
              if (high > session.lastFrameSeq) session.lastFrameSeq = high;
            }
          }
          if (session.store && !loadedReplay && treeReplay) {
            const { messages, entryIds } = session.store.buildBranchWithIds();
            session.replay = synthesizeBranchFrames(session, messages, entryIds);
          }

          // Detect dangling agent:processing-start (app closed mid-response)
          // and inject an agent:cancelled frame so UI doesn't get stuck thinking.
          if (session.replay.length > 0) {
            let hasDangling = false;
            for (let i = session.replay.length - 1; i >= 0; i--) {
              const name = parseFrameName(session.replay[i]!);
              if (name === "agent:processing-done" || name === "agent:cancelled" || name === "agent:error") break;
              if (name === "agent:processing-start") { hasDangling = true; break; }
            }
            if (hasDangling) {
              const frame = sseFrame(
                { source: id, ts: Date.now(), id: `hub:${id}:recovery`, name: "agent:cancelled" },
                {},
              );
              // A repaired checkpoint can include this marker. Track the
              // high-water mark even if no checkpoint is written this time.
              session.replay.push(frame);
              const m = frame.match(frameIdRe);
              if (m) session.lastFrameSeq = Math.max(session.lastFrameSeq, Number(m[1]));
            }
          }
          const recovered = recoverSubagentReplay(session.replay);
          const settleInterrupted = (name: string, handle: string | undefined, payload: object) => {
            const frame = sseFrame({ source: id, ts: Date.now(), id: `hub:${id}:child-recovery:${handle}`, name },
              { ...payload, cancelled: true });
            session.replay.push(frame);
            const m = frame.match(frameIdRe);
            if (m) session.lastFrameSeq = Math.max(session.lastFrameSeq, Number(m[1]));
          };
          for (const child of recovered.children) settleInterrupted("subagent:done", child.subagentId ?? child.toolCallId, { ...child, degraded: null });
          for (const swarm of recovered.swarms) settleInterrupted("subagent:swarm-done", swarm.swarmId, swarm);

          session._needsRestore = false;
          // Repair the projection even if the external backend fails to start.
          if (replayNeedsCheckpoint) await persistReplayFile(id, session.replay);
        } catch (err) {
          console.error(`[hub] lazy restore failed for ${id}:`, err);
          throw err;
        }
      }

      checkRestore();
      if (session.backendUnavailable) throw new BackendUnavailable(session.backendUnavailable);
      const ordinaryExternal = isExternalConversationKind(session.kind);
      if (ordinaryExternal && !session.firstTurnDone) {
        session.firstTurnDone = replayFirstTurnDone(session.replay, parseFrameName) ?? !!(
          registration && session.title && !session.userTitle &&
          session.title !== (registration.defaultTitle ?? registration.label) &&
          session.title !== session.backendLabel && session.title !== session.kind
        );
      }
      const storeRef = session.store;
      const leaf = storeRef?.getActiveLeaf(), revision = storeRef?.getRevision();
      const { messages: msgs, entryIds } = storeRef?.buildBranchWithIds() ?? {};
      const b = opts.makeBridge({ sessionId: id, ...(session.kind !== 'agent' ? {} : { conversationAccess: opts.conversationAccess?.(id), hostAccess: opts.hostAccess?.(id), imageResources: opts.imageResources?.(id), pluginConversation: (pluginId: string, keys: readonly string[]) => opts.pluginConversation?.(id, pluginId, keys) === true }), cwd: session.cwd, kind: session.kind, initialMessages: msgs, model: session.model, provider: session.provider, compactionStrategy, historyAccess: createHistoryReader(() => session.store ?? null), isRestored: true, restoreState: session.backendState, restoreBackend: session.backendId });
      if (session.backendId && b.backendId && session.backendId !== b.backendId) {
        b.close();
        throw new Error("This session belongs to another backend; restart with its original backend.");
      }
      session.bridge = b;
      if (!ordinaryExternal) session.firstTurnDone = !!(msgs?.length);
      b.onEvent((e) => {
        if (session.bridge !== b) return;
        try { routeEvent(session, e); } catch (err) { console.error("[hub] routeEvent error:", err); }
      });
      b.onClose(() => {
        if (session.bridge !== b) return;
        if (isExternalConversationKind(session.kind) && !session._restorePromise
          && !session._closing && !session._closed) {
          session.bridge = null as unknown as Bridge;
          installLazySessionRestore(sessions, opts, session, treePath, compactionStrategy, adapters);
          return;
        }
        try { if (session._restorePromise) { cancelRestore(); return; } session.collaboration?.stopSession(session.id); session._closed = true; stopIdleWatchdog(session); if (sessions.get(id) === session) sessions.delete(id); for (const r of session.sseClients) { try { r.end(); } catch {} } session.sseClients.clear(); releaseClosedReplay(session); } catch (err) { console.error("[hub] bridge onClose error:", err); }
      });
      b.onError((err) => {
        if (session.bridge !== b) return;
        try { routeEvent(session, { name: "agent:error", payload: { message: String(err) } }); } catch (e) { console.error("[hub] bridge onError error:", e); }
      });
      // The capture IDs must describe the exact branch handed to the bridge.
      // If synchronous setup changed it, retry the normal restore rather than
      // claiming alignment between old messages and new IDs.
      if (session.store !== storeRef || storeRef?.getActiveLeaf() !== leaf || storeRef?.getRevision() !== revision) {
        session._needsRestore = true;
        throw new Error("Conversation history changed during bridge setup; reopen to retry.");
      }
      if (entryIds) {
        session.capture = createCapture(session, b);
        session.capture.resetTo(entryIds);
      }
      await Promise.race([b.ready(), cancelledRestore]);
      checkRestore();
      syncAutoApprove(b);
      session.backendState = b.getRestoreState?.();
      await saveSessionMeta(session);
      checkRestore();
      if (migrateLegacyQueryTags(session)) await persistReplayFile(id, session.replay);
      await tagLastQueryFrame(session);
      checkRestore();
      session._restorePromise = undefined;
      session._ensureBridge = undefined;
    })();
    // On failure, clear _restorePromise so a later call can retry instead
    // of returning a permanently-rejected promise; still propagate the
    // error to this caller so the route can answer with a 500.
    session._restorePromise = restoreTask.catch((err) => {
      if (!(err instanceof BackendUnavailable)) console.error(`[hub] bridge restore failed for ${id}:`, err);
      const failed = session.bridge;
      session.bridge = null as unknown as Bridge;
      session.capture = undefined;
      try { failed?.close(); } catch {}
      session._restorePromise = undefined;
      throw err;
    }).finally(() => {
      opts.signal?.removeEventListener("abort", cancelRestore);
      if (session._cancelRestore === cancelRestore) session._cancelRestore = undefined;
    });
    return session._restorePromise;
  };
}
