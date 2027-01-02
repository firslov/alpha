import './alpha-home.js';
import { createSelfDebug, type DebugHost, type DebugTurn, type RestartTicket } from './services/self-debug.js';
import { ComposerInputs } from './extensions/composer-inputs.js';
import { BackendConnections, type PluginSecretStore } from './extensions/backends.js';
import { ConversationEntries } from './extensions/conversation-entries.js';
import { PluginBackground } from './extensions/background.js';
import { interruptedRepliesBefore, isRestorableFrameId, replayEventName, subagentReplayState, type InterruptedReply } from './history/replay-frame.js';
import { committedReplayBytes, replayFrames, ReplayWriter } from './history/replay-writer.js';
import { getSseWriter } from './transport/sse-writer.js';
import { PluginActivities } from './services/plugin-activities.js';
import { ExtensionMessages } from './services/extension-messages.js';
import { PluginInteractions } from './extensions/interactions.js';
import { SessionLifecycle } from "./services/session-lifecycle.js";
import type { RestoredSession } from "./services/session-lifecycle-types.js";
import { readBodyWithSignal } from "./transport/body-reader.js";
import { createProviderBalanceService } from "./services/provider-balance.js";
import { codexLogin } from './services/codex-quota.js';
import { createSkillsMarketplaceService } from "./services/skills-marketplace.js";
import { handleFeatureRequest, type FeatureServices } from "./transport/feature-http.js";
import { ApplicationExtensionRegistry, type ApplicationExtensionContext } from "./extensions/application.js";
import { isProjectManagementBroker } from './project-management-broker.js';
import { installedApplicationDefinitions } from "./extensions/installed.js";
import { handleProjectRequest } from "./transport/project-http.js";
import type { HostSnapshot } from "./services/host-contract.js";
import type { Session, QueuedMessage } from "./services/session-types.js";
import { createHostAccess } from "./services/host-service.js";
import { createConversationAccess, dispatchId } from "./services/conversation-service.js";
import type { ApplicationCollaborationService } from "./extensions/services.js";
import { SessionService } from "./services/session-service.js";
import { ProjectService } from "./services/project-service.js";
import { HostEvents } from "./services/host-events.js";
import { handleHostQuery, HOST_CAPABILITIES } from "./transport/host-http.js";
import { PluginInstaller, MAX_PLUGIN_ZIP } from './plugin-installer.js';
import { currentBranch } from './worktrees.js';
import { HostOperations, type HostAccess } from "./host-operations.js";
import { reasoningProfile, SessionThinking } from "./providers/reasoning.js";
import { mobileReplayStart, mobileReplayFrame } from "./remote/replay.js";
import { readNetworkPolicy, writeNetworkPolicy } from "./network-policy.js";
import { approvalOrigin, listWorkflowRequests } from './services/workflow-requests.js';
import { CollaborationTasks, validDispatchKey } from "./collaboration.js";
import { serveArtifact, openArtifact } from "./artifacts.js";
import { ImageResources } from "./image-resources.js";
/**
 * Hub: spawns and supervises Bridges (one per session), exposes them
 * through the web UI on a single port. Path-based routing
 * (/<id>/events, /<id>/submit) matches the embedded web-renderer
 * extension so the same client works.
 *
 * The hub is bridge-agnostic: it consumes BusEvents and delegates
 * lifecycle to whatever Bridge factory the CLI selected (AshBridge,
 * AcpBridge, or anything else conforming to ./bridges/types.ts).
 */
import { ProjectStore } from "./projects.js";
import { CustomSubagentError, CustomSubagentStore, customWriteTargetAllowed, prepareCustomWriteGrant } from "./custom-subagents.js";
import { isExternalConversationKind, isRetiredSessionKind, ModelSwitchBusyError, type ConversationAccess } from "./bridges/types.js";
import { SharedConversations, type ArchivedMessage, type ResolveArchiveCwd } from './extensions/shared-conversations.js';
import { DeviceMigrationConflict, legacyMobileFeature, loadLegacyMobile, migrateDeviceInterconnect } from './remote/migration.js';
import type { MobileAccessExtension } from "./remote/extension.js";
import type { RemoteSecretStore } from "./remote/connector.js";
import { DEEPSEEK_MODELS } from "./providers/deepseek.js";
import { BackendUnavailable, allowsProvider, integrationAvailabilityRevision, integrationProviders, localModelsRefreshAt, localProvider, optionalProvider, refreshLocalModels, reservedProvider, type DesktopIntegrations, type ConversationBackend } from './integrations.js';
import { codexCatalogVersion, codexStatus } from "./providers/codex.js";
import { anthropicModels } from './providers/anthropic.js';
import * as http from "node:http";
import { settingsValidationError } from "./config-validation.js";
import { PLUGIN_AUTO_APPROVE, canAutoApprovePlugin, pluginAutoApprovalIds, setPluginAutoApproval } from "./plugin-approvals.js";
import { pluginCatalog, pluginHost, getPluginConfig, savePluginConfig, PluginConfigConflict, restorableApps, BUNDLED_REMOVED, BUNDLED_ENABLED, PLUGIN_DISABLED, managedIdentityKeys, pinManagedPlugins } from "./plugins.js";
import { updateSettingsFile } from "./settings-store.js";
import { createAccessGuard } from "./http-auth.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomBytes, createHash, createHmac, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { execFile } from "node:child_process";
import { isIP, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import type { BackgroundModelSelection, Bridge, BridgeFactory, BusEvent, SessionKind, PermissionOutcome } from "./bridges/types.js";
import { resolveProvider, getProviderNames, getSettings } from "agent-sh/settings";
import { listAllProviders, resolveApiKey, reloadKeysFile, KEYS_PATH } from "agent-sh/auth";
import { SessionStore, type AgentMessage, type HistoryWriterLifecycle } from "./history/session-store.js";
import { createCapture, tagMessagesWithEntryIds, readEntryIdTags } from "./history/capture.js";
import { extractText, extractImages, stripContextWrappers, isSystemNoteMessage } from "./history/summarize.js";
import { createCompactionStrategy } from "./history/compaction-strategy.js";
import { requestPhases } from './request-diagnostics.js';
import { clipHeadTail } from "./unicode.js";
import { conversationHistoryWindow, desktopHistory, historyPage, linkSubmission, submissionTimes, type HistoryView } from "./history/desktop-history.js";
import { isDeliveryReply, transcriptText } from "./history/conversation-transcript.js";
import { invalidateGlobalSkillsCache } from "agent-sh/skills";

export interface HubOpts {
  selfDebug?: DebugHost;
  prepareTypeScript?: () => Promise<void>;
  enableBrowserPages?: (plugin: string, signal: AbortSignal, vision: boolean) => void;
  onConversationTurnSettled?: (id: string) => void;
  confirmReplayRetry?: () => Promise<boolean>;
  conversationAccess?: (id: string) => ConversationAccess;
  pluginConversation?: (sessionId: string, pluginId: string, entryKeys: readonly string[]) => boolean;
  imageResources?: (id: string) => import("./image-resources.js").ImageResourceAccess;
  hostAccess?: (id: string) => HostAccess;
  collaboration?: CollaborationTasks;
  port: number;
  remoteSecretStore?: RemoteSecretStore;
  pluginSecretStore?: PluginSecretStore;
  openBackendWorkspace?(id: string, label: string): Promise<void> | void;
  revealPluginResource?(plugin: string, resource: string): Promise<void> | void;
  host: string;
  webRoot: string;
  /** Factory the hub uses to spawn one bridge per session. */
  makeBridge: BridgeFactory;
  conversationBackends?: readonly ConversationBackend[];
  desktopIntegrations?: DesktopIntegrations;
  backendIdentity?: (kind: SessionKind) => ConversationBackend | undefined;
  backendUnavailable?: (target: { kind: SessionKind; provider?: string; model?: string; projectWorker?: boolean }) => string | undefined;
  /** Legacy embedding hook. */
  makeAntigravityBridge?: BridgeFactory;
  /** Internal lifecycle signal: prevents late creation after shutdown. */
  signal?: AbortSignal;
  historyWriterLifecycle?: (id: string) => HistoryWriterLifecycle;
}


const AUTO_APPROVE_KEY = "ashub.permissions.autoApprove";
const AUTO_APPROVE_SCOPE = "ashub.permissions.autoApproveScope";
// Preserve old preferences on disk for downgrades, outside the editable config.
const retiredSettings = ['subagentModels', 'subagentBudgets', 'disabledBuiltins', 'ashub.integrations.disabled'];
const independentlySavedSettings = [AUTO_APPROVE_KEY, AUTO_APPROVE_SCOPE, "ashub.network", BUNDLED_REMOVED, BUNDLED_ENABLED, PLUGIN_DISABLED, ...managedIdentityKeys, PLUGIN_AUTO_APPROVE, ...retiredSettings, "ashub.features.disabled"];

let frameSeq = 0;
// Match the entire SSE field: a fractional or exponent suffix changes the client cursor.
const frameIdRe = /^id: ?(\d+)\r?\n/;

function replayFrameId(frame: string): number | null {
  const m = frameIdRe.exec(frame);
  return m ? Number(m[1]) : null;
}

function parseFrameName(frame: string): string {
  return replayEventName(frame);
}
// NOTE: agent:thinking-chunk is deliberately NOT replayed/persisted — it is
// by far the largest frame source (one frame per reasoning delta) and would
// drown out real history.  Live clients still receive chunks via the direct
// SSE write in pushFrame; restored sessions simply show no thinking blocks.
//
// Frame names dropped from replay on restore.  Every frame in replay.jsonl
// is sseFrame output — `id: N\ndata: {"meta":{…},"payload":…}\n\n` written by
// JSON.stringify — so meta.name always serializes exactly as `"name":"<name>"`
// and the meta object precedes payload.  That lets the restore filter extract
// the name with plain string ops instead of a full JSON.parse per frame
// (~40ms for a 50k-frame session on the session-open path).
const RESTORE_DROP_NAMES = ["ui:error", "ui:info", "agent:thinking-chunk"] as const;
const RESTORE_DROP_NEEDLES = RESTORE_DROP_NAMES.map((n) => `"name":"${n}"`);

function isDroppedRestoreFrame(frame: string): boolean {
  // Necessary condition first: without the literal needle the frame cannot
  // be a drop candidate (JSON.stringify never inserts spaces).
  if (!RESTORE_DROP_NEEDLES.some((needle) => frame.includes(needle))) return false;
  // meta's scalar values (source/ts/id) contain no quotes or braces, so the
  // FIRST `"name":"` in the data line is meta.name — a needle hit inside
  // payload text does not false-positive.  A frame missing the full envelope
  // (e.g. a torn tail after a crash mid-append) is one JSON.parse would
  // reject, and the old parse-based filter KEPT those — keep them here too.
  const ds = frame.indexOf("data: ");
  if (ds < 0) return false;
  const line = frame.slice(ds + "data: ".length, frame.endsWith("\n\n") ? -2 : undefined);
  if (!line.startsWith('{"meta":{') || !line.endsWith("}")) return false;
  const nameStart = line.indexOf('"name":"');
  if (nameStart < 0) return false;
  const from = nameStart + '"name":"'.length;
  const to = line.indexOf('"', from);
  if (to < 0) return false;
  return (RESTORE_DROP_NAMES as readonly string[]).includes(line.slice(from, to));
}
const REPLAY_NAMES = new Set([
  "agent:info",
  "agent:query",
  "agent:query-tagged",
  "agent:response-segment",
  "agent:response-done",
  "agent:usage",
  "agent:usage-unreported",
  "agent:processing-start",
  "agent:processing-done",
  "agent:tool-started",
  "agent:tool-completed",
  "agent:tool-batch",
  "agent:cancelled",
  "agent:error",
  "agent:queued",
  "agent:queue-updated",
  "agent:queued-submit",
  "agent:steer-submit",
  "agent:queued-done",
  "permission:request",
  "permission:resolved",
  "session:title",
  "hub:compaction-marker",
  // Historical display data only. Preserve old records when checkpointing
  // replay files; no input endpoint or live command producer is registered.
  "shell:command-start",
  "shell:command-done",
  "shell:cwd-change",
  "subagent:started",
  "subagent:done",
  "subagent:swarm-started",
  "subagent:swarm-progress",
  "subagent:swarm-done",
  "agent:todo",
]);

/** Agent events that indicate forward progress (reset idle timeout). */
const ACTIVITY_EVENTS = new Set([
  "agent:response-chunk",
  "agent:thinking-chunk",
  "agent:tool-batch",
  "agent:tool-started",
  "agent:tool-completed",
  "agent:tool-output-chunk",
  "agent:usage",
]);

// ── Session persistence ──────────────────────────────────────────────

const SESSIONS_DIR = path.join(
  process.env.AGENT_SH_HOME
    ? path.resolve(process.env.AGENT_SH_HOME)
    : path.join(os.homedir(), ".alpha"),
  "hub-sessions",
);

const FRAME_SEQ_FILE = path.join(SESSIONS_DIR, ".frame-seq");

// Persist the global frameSeq counter so reconnections work across restarts.
// Writes are batched: pushFrame only marks the counter dirty, and the 2s
// replay-flush cycle (_flushBuf) writes it once per batch.  A dedicated
// promise chain serializes writes across sessions, and values are sampled
// from the monotonic counter at schedule time, so a stale write can never
// overwrite a newer seq.
let _frameSeqDirty = false;
let _frameSeqChain: Promise<void> = Promise.resolve();

function flushFrameSeq(force = false, onFailure?: (error: unknown) => void): void {
  if (!force && !_frameSeqDirty) return;
  _frameSeqDirty = false;
  const seq = frameSeq;
  _frameSeqChain = _frameSeqChain.then(async () => {
    try {
      if (!_mkdirDone.has(SESSIONS_DIR)) {
        await fs.promises.mkdir(SESSIONS_DIR, { recursive: true });
        _mkdirDone.add(SESSIONS_DIR);
      }
      await fs.promises.writeFile(FRAME_SEQ_FILE, String(seq));
    } catch (error) { onFailure?.(error); }
  });
}

async function loadFrameSeq(): Promise<void> {
  try {
    const raw = await fs.promises.readFile(FRAME_SEQ_FILE, "utf-8");
    const n = Number(raw.trim());
    if (isRestorableFrameId(n) && n > frameSeq) frameSeq = n;
  } catch {}
}

async function ensureSessionsDir(): Promise<void> {
  await fs.promises.mkdir(SESSIONS_DIR, { recursive: true });
}

const imageResources = new ImageResources(path.join(SESSIONS_DIR, "image-resources"));

const ARCHIVED_PATH = path.join(SESSIONS_DIR, "archived.json");
const PINNED_PATH = path.join(SESSIONS_DIR, "pinned.json");

async function loadPinnedSessions(strict = false): Promise<Set<string>> {
  try {
    const raw = await fs.promises.readFile(PINNED_PATH, "utf-8");
    const data = JSON.parse(raw);
    if (!Array.isArray(data) || data.some(id => typeof id !== 'string')) throw Error('Invalid pinned sessions');
    return new Set(data);
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return new Set();
  }
}

async function savePinnedSessions(pinned: Set<string>): Promise<void> {
  await ensureSessionsDir();
  const tmp = PINNED_PATH + ".tmp";
  await fs.promises.writeFile(tmp, JSON.stringify([...pinned], null, 2), "utf-8");
  await fs.promises.rename(tmp, PINNED_PATH);
}

let pinLock: Promise<void> = Promise.resolve();
function updatePinnedSessions(update: (pinned: Set<string>) => void | boolean, strict = false): Promise<Set<string>> {
  const next = pinLock.catch(() => {}).then(async () => {
    const pinned = await loadPinnedSessions(strict);
    if (update(pinned) !== false) await savePinnedSessions(pinned);
    return pinned;
  });
  pinLock = next.then(() => {});
  // Retain failure for the caller without an unhandled rejection on the lock.
  void pinLock.catch(() => {});
  return next;
}

type ArchiveRecord = { archivedAt: number; revision: string; cleanup?: { title: string; cwd: string } };
type StoredArchive = number | ArchiveRecord;
function archiveRecord(value: StoredArchive): ArchiveRecord {
  return typeof value === 'number' ? { archivedAt: value, revision: String(value) } : value;
}

function parseArchiveIndex(raw: string): Map<string, StoredArchive> {
  const data: unknown = JSON.parse(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid archive index');
  const records = new Map<string, StoredArchive>();
  for (const [id, value] of Object.entries(data)) {
    if (typeof value === 'number' && Number.isFinite(value)) records.set(id, value);
    else if (value && typeof value === 'object' && Number.isFinite(value.archivedAt)
        && typeof value.revision === 'string' && (/^[0-9a-f-]{36}$/.test(value.revision) || value.revision === String(value.archivedAt))
        && (value.cleanup === undefined || (value.cleanup && typeof value.cleanup.title === 'string' && typeof value.cleanup.cwd === 'string'))) records.set(id, value);
    else throw Error('Invalid archive entry');
  }
  return records;
}

async function loadArchivedSessions(): Promise<Map<string, StoredArchive>> {
  try { return parseArchiveIndex(await fs.promises.readFile(ARCHIVED_PATH, 'utf-8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw error;
  }
}

let archiveLock: Promise<void> = Promise.resolve();
const pendingArchiveChanges = new Set<string>();
function saveArchivedSession(id: string, value?: StoredArchive): Promise<void> {
  const next = archiveLock.catch(() => {}).then(async () => {
    await ensureSessionsDir();
    const map = await loadArchivedSessions();
    if (value !== undefined) map.set(id, value); else map.delete(id);
    const tmp = ARCHIVED_PATH + ".tmp";
    try {
      await fs.promises.writeFile(tmp, JSON.stringify(Object.fromEntries(map)));
      await fs.promises.rename(tmp, ARCHIVED_PATH);
    } catch (error) {
      await unlinkIfExists(tmp).catch(() => {});
      throw error;
    }
  });
  archiveLock = next;
  return next;
}

function sessionMetaPath(id: string): string {
  return path.join(SESSIONS_DIR, `${id}.meta.json`);
}

function openSavedSessionStore(session: Session): SessionStore | undefined {
  if (!session.store) {
    const file = path.join(SESSIONS_DIR, `${session.id}.jsonl`);
    if (fs.existsSync(file)) session.store = new SessionStore(file, { metaPath: sessionMetaPath(session.id), ...session._historyWriterLifecycle });
  }
  return session.store;
}

const _metaTimers = new Map<string, ReturnType<typeof setTimeout>>();
const META_DEBOUNCE_MS = 500;

const _metaLocks = new Map<string, Promise<void>>();
function saveSessionMeta(session: Session, opts?: { allowClosed?: boolean; titleChange?: { title: string; userTitle?: string; lastModified: number } }): Promise<void> {
  const next = (_metaLocks.get(session.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
    if (session._deletingFiles || (session._closed && !opts?.allowClosed)) {
      if (opts?.titleChange) throw new Error("session closing");
      return;
    }
    await ensureSessionsDir();
    const metaPath = sessionMetaPath(session.id);
    let existing: Record<string, unknown> = {};
    try { existing = JSON.parse(await fs.promises.readFile(metaPath, "utf-8")); } catch {}
    if (session._deletingFiles || (session._closed && !opts?.allowClosed)) {
      if (opts?.titleChange) throw new Error("session closing");
      return;
    }
    // Read live state inside the per-id transaction, never before waiting.
    const merged = { ...existing, id: session.id, title: session.title, kind: session.kind, backendLabel: session.backendLabel, projectWorker: session.projectWorker, projectAccess: session.projectAccess, cwd: session.cwd, model: session.model, provider: session.provider, startedAt: session.startedAt, firstQuery: session.firstQuery, firstTurnDone: isExternalConversationKind(session.kind) && !session.projectWorker && session.firstTurnDone ? true : undefined, userTitle: session.userTitle, lastModified: session.lastModified, lastFrameSeq: session.lastFrameSeq, backendId: session.bridge?.backendId ?? session.backendId, backendState: session.bridge?.getRestoreState?.() ?? session.backendState };
    if (opts?.titleChange) {
      Object.assign(merged, opts.titleChange);
      merged.lastModified = Math.max(session.lastModified ?? 0, opts.titleChange.lastModified);
    }
    const tmp = metaPath + ".tmp";
    try {
      await fs.promises.writeFile(tmp, JSON.stringify(merged));
      if (session._deletingFiles) {
        if (opts?.titleChange) throw new Error("session closing");
        return;
      }
      await fs.promises.rename(tmp, metaPath);
      // Commit while holding the metadata queue: other saves must never
      // observe a title that has not reached disk.
      if (opts?.titleChange) Object.assign(session, opts.titleChange, {
        lastModified: Math.max(session.lastModified ?? 0, merged.lastModified ?? 0),
      });
      session._onHostChange?.("metadata");
    } finally { await fs.promises.unlink(tmp).catch(() => {}); }
  });
  _metaLocks.set(session.id, next);
  void next.finally(() => { if (_metaLocks.get(session.id) === next) _metaLocks.delete(session.id); }).catch(() => {});
  return next;
}

/** Retry transient storage failures, without rejecting an async timer callback. */
function saveSessionMetaDebounced(session: Session, delay = META_DEBOUNCE_MS): void {
  if (session._closed || session._closing) return;
  const pending = _metaTimers.get(session.id);
  if (pending) clearTimeout(pending);
  _metaTimers.set(session.id, setTimeout(async () => {
    _metaTimers.delete(session.id);
    if (session._closed || session._closing) return;
    try { await saveSessionMeta(session); }
    catch (err) {
      console.error(`[hub] metadata save failed for ${session.id}:`, err);
      pushFrame(session, "ui:error", sseFrame({ source: session.id, ts: Date.now(), id: `hub:${session.id}:storage`, name: "ui:error" }, { message: "Session metadata could not be saved; retrying." }), { transient: true });
      saveSessionMetaDebounced(session, Math.min(Math.max(delay * 2, 5000), 60000));
    }
  }, delay));
}

const _mkdirDone = new Set<string>();
const _replayOwners = new Map<string, Session>();
const _deletedIds = new Set<string>();
const _writeBufs = new Map<string, { frames: string[]; timer: ReturnType<typeof setTimeout> | null }>();
const _writeLocks = new Map<string, Promise<void>>();
const _replayWriters = new Map<string, ReplayWriter>();
const _replayProjections = new WeakMap<ReplayWriter, readonly string[]>();
/** In-flight session-file deletions (closeSession) — awaited on shutdown
 *  so a close-then-quit can't leave orphaned files that resurrect the
 *  session on next launch.  Keyed by session id; entries self-remove in
 *  their finally, so no self-reference is needed. */
const _pendingDeletes = new Map<string, Promise<void>>();
const BATCH_FLUSH_MS = 2000;
const DETACHED_HISTORY_SHUTDOWN_TIMEOUT_MS = 3000;

function _flushBuf(sessionId: string): void {
  // Piggyback the global frameSeq write on the 2s batch cycle: one write per
  // flush instead of one per replay frame.
  flushFrameSeq();
  const buf = _writeBufs.get(sessionId);
  if (!buf || buf.frames.length === 0) return;
  if (buf.timer) { clearTimeout(buf.timer); buf.timer = null; }
  const owner = _replayOwners.get(sessionId);
  if (!owner || owner._deletingFiles) return;
  void persistReplayFile(sessionId, owner.replay);

}

function releaseClosedReplay(session: Session): void {
  if (session._deletingFiles) return;
  _flushBuf(session.id);
  if (!_writeLocks.has(session.id) && !_writeBufs.get(session.id)?.frames.length && _replayOwners.get(session.id) === session) {
    _replayOwners.delete(session.id);
    _writeBufs.delete(session.id);
    _replayWriters.delete(session.id);
  }
}

function persistReplayFrame(sessionId: string, frame: string): void {
  let buf = _writeBufs.get(sessionId);
  if (!buf) {
    buf = { frames: [], timer: null };
    _writeBufs.set(sessionId, buf);
  }
  buf.frames.push(frame);
  if (!buf.timer) {
    buf.timer = setTimeout(() => _flushBuf(sessionId), BATCH_FLUSH_MS);
  }
}

const _initializing = new WeakMap<Map<string, Session>, Set<{ cancel(): void; done: Promise<void> }>>();
const _hubHttpSockets = new WeakMap<http.Server, Set<Socket>>();

export async function shutdownHub(server?: http.Server, sessions?: Map<string, Session>, drainHistory?: () => Promise<void>,
  confirmReplayRetry?: HubOpts['confirmReplayRetry']): Promise<unknown[]> {
  const failures: unknown[] = [];
  const recordFailure = (error: unknown) => { failures.push(error); };
  const collectFailures = async (pending: Iterable<Promise<unknown>>) => {
    for (const result of await Promise.allSettled(pending))
      if (result.status === "rejected") recordFailure(result.reason);
  };
  const initializing = sessions ? [...(_initializing.get(sessions) ?? [])] : [];
  for (const pending of initializing) pending.cancel();
  await Promise.allSettled(initializing.map(pending => pending.done));
  // Snapshot the session list up front: step 3's bridge.close() fires
  // onClose, which marks sessions _closed and removes them from the map —
  // but their files stay on disk, so step 4's meta flush must still see them.
  const allSessions = sessions ? Array.from(sessions.values()) : [];

  // 1. Close all SSE long-lived connections so server.close() doesn't hang.
  for (const s of allSessions) {
    try { s.collaboration?.stopSession(s.id); } catch (error) { recordFailure(error); }
    s._closing = true;
    try { s.bridge?.settlePermissions?.(); } catch (error) { recordFailure(error); }
    try { s._cancelRestore?.(); } catch (error) { recordFailure(error); }
    for (const res of s.sseClients) {
      try { res.end(); } catch {}
    }
    s.sseClients.clear();
  }

  await Promise.allSettled(allSessions.map(s => s._restorePromise).filter(Boolean));

  // 2. Stop accepting new connections with a hard timeout.
  if (server) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (error?: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(reapIdle);
        if (error && error.code !== "ERR_SERVER_NOT_RUNNING") recordFailure(error);
        resolve();
      };
      const timer = setTimeout(() => {
        // Stop waiting first so even a synchronous close callback cannot hide
        // the timeout. Only then abort HTTP responses that failed to drain.
        finish(Error("HTTP server shutdown timed out"));
        try { server.closeAllConnections(); } catch (error) { recordFailure(error); }
      }, 3000);
      // close() only reaps sockets that are already idle. Reap later ones as
      // requests finish so their keep-alive timers can't outlast shutdown.
      const reapIdle = setInterval(() => server.closeIdleConnections(), 50);
      try {
        server.close(finish);
        // Node's idle HTTP scan can miss browser preconnects that have never
        // sent any bytes. At this point no new requests should be started.
        for (const socket of _hubHttpSockets.get(server) ?? []) {
          if (socket.bytesRead === 0) socket.destroy();
        }
      } catch (error) { recordFailure(error); finish(); }
    });
  }

  // 3. Gracefully close all bridges.
  if (sessions) {
    await collectFailures(
      Array.from(sessions.values()).map(async (s) => {
        try { s.bridge?.cancel?.(); } catch {}
        try {
          s.bridge?.settlePermissions?.();
          try { await withContextLock(s, async () => { await s.capture?.flush(); }); }
          catch (error) { recordFailure(error); console.error("[hub] shutdown capture failed:", error); }
          flushSegment(s);
          await s.store?.seal();
        } catch (error) { recordFailure(error); }
        finally {
          // A failed history seal must still release the bridge and its approvals.
          if (s._contextBroken || s.store?.needsRecovery)
            recordFailure(Error("Session history requires recovery: " + s.id));
          try { s.bridge?.settlePermissions?.(); } catch (error) { recordFailure(error); }
          s._closed = true;
          await s.bridge?.close?.();
        }
      })
    );
  }

  // Detached bridges can still have captures queued or waiting for a snapshot.
  // Let them finish before flushing replay, because a capture can update it.
  try { await drainHistory?.(); } catch (error) { recordFailure(error); }

  // 4. Take over retries for detached owners too. Their bridges exited
  // before the session snapshot and must not race the shutdown prompt.
  for (const owner of _replayOwners.values()) if (owner._closed) owner._closing = true;
  for (const id of Array.from(_writeBufs.keys())) {
    _flushBuf(id);
  }
  // frameSeq backstop: the dirty flag is set at every counter increment, but
  // write unconditionally on exit so the persisted counter always covers
  // every frame id any client may have seen.
  flushFrameSeq(true, recordFailure);
  // Persist per-session metas (carrying lastFrameSeq) — in-memory values are
  // updated on every pushFrame, but the meta file is otherwise only written
  // on spawn/title-change, so without this the fast restore path would keep
  // seeing a stale lastFrameSeq.  Also flushes any debounced meta writes.
  // allowClosed: step 3's bridge close marked these sessions _closed, but
  // their files were NOT deleted (no closeSession), so writing the meta
  // cannot resurrect anything.
  await collectFailures(allSessions.map(async (s) => {
    const t = _metaTimers.get(s.id);
    if (t) { clearTimeout(t); _metaTimers.delete(s.id); }
    await saveSessionMeta(s, { allowClosed: true });
  }));
  await Promise.allSettled(Array.from(_writeLocks.values()));
  // Keep the automatic final flush. If storage is still unavailable, the
  // desktop can offer another save without restarting bridges or tools.
  do {
    for (const id of _writeBufs.keys()) _flushBuf(id);
    await Promise.allSettled(Array.from(_writeLocks.values()));
    if (!confirmReplayRetry || !Array.from(_writeBufs.values()).some(buf => buf.frames.length)) break;
    try { if (!await confirmReplayRetry()) break; }
    catch (error) { recordFailure(error); break; }
  } while (true);
  for (const [id, buf] of _writeBufs) {
    if (buf.timer) { clearTimeout(buf.timer); buf.timer = null; }
    if (buf.frames.length) {
      const error = Error(`UNSAVED replay remains for ${id}; storage did not recover`);
      recordFailure(error);
      console.error("[hub]", error.message);
    }
  }
  await _frameSeqChain;
  await collectFailures(_metaLocks.values());

  // 5. Await in-flight session-file deletions (closeSession).  Without
  // this, a close-then-quit can leave the session's files on disk and
  // the session reappears on the next launch.
  await collectFailures(_pendingDeletes.values());
  return failures;
}

function persistReplayFile(sessionId: string, frames: string[]): Promise<void> {
  const owner = _replayOwners.get(sessionId);
  if (_deletedIds.has(sessionId) || owner?._deletingFiles) return Promise.resolve();
  const buf = _writeBufs.get(sessionId);
  if (buf?.timer) { clearTimeout(buf.timer); buf.timer = null; }
  if (buf) buf.frames.length = 0;
  let writer = _replayWriters.get(sessionId);
  if (!writer) {
    writer = new ReplayWriter(path.join(SESSIONS_DIR, `${sessionId}.replay.jsonl`),
      path.join(SESSIONS_DIR, `${sessionId}.replay-state.json`), undefined,
      () => !_deletedIds.has(sessionId) && !owner?._deletingFiles,
      !isExternalConversationKind(owner?.kind) && owner?.backendId !== 'acp');
    _replayWriters.set(sessionId, writer);
  }
  // Reuse classification only for an exactly equal string at the same
  // filtered position. Dropped frames don't advance that position. The
  // projection is not a disk checkpoint; the writer still decides how to save.
  const previousProjection = _replayProjections.get(writer);
  let kept = 0;
  const savedFrames = frames.filter(frame => {
    if (previousProjection?.[kept] !== frame) {
      const name = parseFrameName(frame);
      if (!REPLAY_NAMES.has(name) && name !== "hub:branch-switched") return false;
    }
    kept++;
    return true;
  });
  _replayProjections.set(writer, savedFrames);
  const leaf = owner?.store?.getActiveLeaf() ?? null;
  const p = writer.save(savedFrames, leaf).catch(err => {
    // A newer complete projection owns recovery. Coalesced callers all see
    // the same failure, but only the latest should notify and schedule a retry.
    if (_writeLocks.get(sessionId) !== p) return;
    console.error(`[hub] replay save failed for ${sessionId}:`, err);
    if (owner && !owner._deletingFiles) {
      let retry = _writeBufs.get(sessionId);
      if (!retry) { retry = { frames: [], timer: null }; _writeBufs.set(sessionId, retry); }
      retry.frames.push("dirty");
      // An unexpected bridge exit sets _closed without _closing. It has no
      // live session left to trigger a later flush; retain its retry timer.
      if (!owner._closing && !retry.timer) retry.timer = setTimeout(() => _flushBuf(sessionId), 5000);
      if (!owner._closed) pushFrame(owner, "ui:error", sseFrame({ source: sessionId, ts: Date.now(), name: "ui:error" }, { message: "History could not be saved. Keep this session open while storage is unavailable; saving will be retried." }), { transient: true });
    }
  }).finally(() => {
    if (_writeLocks.get(sessionId) === p) {
      _writeLocks.delete(sessionId);
      if (owner?._closed && !_writeBufs.get(sessionId)?.frames.length && _replayOwners.get(sessionId) === owner) {
        _replayOwners.delete(sessionId);
        _writeBufs.delete(sessionId);
        _replayWriters.delete(sessionId);
      }
    }
  });
  _writeLocks.set(sessionId, p);
  return p;
}

async function unlinkIfExists(file: string): Promise<void> {
  try { await fs.promises.unlink(file); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
}

// Keep grants out of model restore state and transcripts: forks and new
// members must never inherit the author's approvals.
function collaborationGrant(id: string, sessions: Map<string, Session>) {
  const file = path.join(SESSIONS_DIR, `${id}.collaboration`);
  const identity = () => {
    const session = sessions.get(id);
    if (!session || session.kind !== 'agent' || session._closed || session._closing || session._deletingFiles)
      throw Error('Conversation unavailable');
    return `v1:${id}:${session.startedAt}`;
  };
  return {
    active() {
      try { return fs.readFileSync(file, 'utf8') === identity(); }
      catch { return false; }
    },
    remember() {
      const value = identity();
      const tmp = file + '.tmp';
      try { fs.writeFileSync(tmp, value, { mode: 0o600 }); fs.renameSync(tmp, file); }
      finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
    },
    revoke() { fs.rmSync(file, { force: true }); },
  };
}

async function deleteSessionFiles(id: string): Promise<void> {
  _replayWriters.delete(id);
  await imageResources.remove(id);
  const files = [".collaboration", ".collaboration.tmp", ".meta.json.tmp", ".meta.json", ".replay.jsonl", ".replay.jsonl.tmp", ".replay-state.json", ".replay-state.json.tmp", ".messages.json", ".jsonl", ".jsonl.leaf"];
  const results = await Promise.allSettled(files.map(ext => unlinkIfExists(path.join(SESSIONS_DIR, `${id}${ext}`))));
  try {
    const dir = path.join(SESSIONS_DIR, "uploads");
    const names = await fs.promises.readdir(dir);
    results.push(...await Promise.allSettled(names.filter(n => n.startsWith(id + "_")).map(n => unlinkIfExists(path.join(dir, n)))));
  } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") results.push({ status: "rejected", reason: err }); }
  try {
    const names = await fs.promises.readdir(SESSIONS_DIR);
    const backups = names.filter(n => n.startsWith(`${id}.replay-state.json.recovery-`) || n.startsWith(`${id}.replay.jsonl.recovery-`));
    results.push(...await Promise.allSettled(backups.map(n => unlinkIfExists(path.join(SESSIONS_DIR, n)))));
  } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") results.push({ status: "rejected", reason: err }); }
  const failed = results.find(r => r.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}

interface PersistedSession {
  id: string;
  title?: string;
  kind?: SessionKind;
  projectWorker?: true;
  projectAccess?: Session['projectAccess'];
  firstTurnDone?: true;
  cwd: string;
  model?: string;
  provider?: string;
  startedAt: number;
  replay: string[];
  messages?: unknown[];
  firstQuery?: string;
  userTitle?: string;
  lastModified?: number;
  lastFrameSeq?: number;
  backendState?: Record<string, unknown>;
  backendId?: string;
  backendLabel?: string;
}

let modelProvidersCache: Map<string, Set<string>> | null = null;

function invalidateModelProviders(): void {
  modelProvidersCache = null;
}

function modelToProviders(): Map<string, Set<string>> {
  if (modelProvidersCache) return modelProvidersCache;
  const m = new Map<string, Set<string>>();
  const plugins = integrationProviders();
  for (const name of new Set([...getProviderNames(), ...plugins.map(p => p.id)])) {
    if (!allowsProvider(name)) continue;
    const p = resolveProvider(name);
    const defaults = !p?.modelsExplicit ? optionalProvider(name)?.models.map(m => m.id) ?? [] : [];
    const ids = [p?.defaultModel, ...(p?.models ?? []), ...defaults].filter((x): x is string => !!x);
    for (const id of ids) {
      let set = m.get(id);
      if (!set) { set = new Set(); m.set(id, set); }
      set.add(name);
    }
  }
  return (modelProvidersCache = m);
}

function inferProviderForModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  return modelToProviders().get(model)?.values().next().value;
}

function providerHasModel(name: string | undefined, model: string | undefined): boolean {
  if (!name || !model) return false;
  return modelToProviders().get(model)?.has(name) ?? false;
}

async function migrateLegacySessions(): Promise<void> {
  await ensureSessionsDir();
  let files: string[];
  try { files = await fs.promises.readdir(SESSIONS_DIR); } catch { return; }
  const names = new Set(files);
  for (const file of files) {
    if (!file.endsWith(".meta.json")) continue;
    const id = file.slice(0, -".meta.json".length);
    const tombstone = `${id}.deleted`, tree = `${id}.jsonl`;
    if (names.has(tombstone) || names.has(tree)) continue;
    // For legacy candidates, recheck the filesystem before reading: a tree
    // or deletion marker may have appeared since the directory was listed.
    if (fs.existsSync(path.join(SESSIONS_DIR, tombstone))) continue;
    const treePath = path.join(SESSIONS_DIR, tree);
    if (fs.existsSync(treePath)) continue;
    try {
      const metaRaw = await fs.promises.readFile(path.join(SESSIONS_DIR, file), "utf-8");
      const meta = JSON.parse(metaRaw);
      if (meta.kind !== undefined && meta.kind !== 'agent') continue;
      const cwd = meta.cwd ?? process.cwd();
      let messages: AgentMessage[] = [];
      try {
        const msgRaw = await fs.promises.readFile(path.join(SESSIONS_DIR, `${id}.messages.json`), "utf-8");
        const parsed = JSON.parse(msgRaw);
        if (Array.isArray(parsed)) messages = parsed;
      } catch {}
      const store = new SessionStore(treePath, {
        create: { cwd, sessionId: id },
        metaPath: sessionMetaPath(id),
      });
      if (messages.length > 0) await store.appendMessages(messages);
      console.error(`[hub] migrated session ${id} → tree (${messages.length} messages)`);
    } catch (err) {
      console.error(`[hub] migration failed for ${id}:`, err);
    }
  }
}

const SESSION_META_READ_CONCURRENCY = 8;

async function loadPersistedSessions(): Promise<PersistedSession[]> {
  try {
    await ensureSessionsDir();
    const files = await fs.promises.readdir(SESSIONS_DIR);
    const names = new Set(files);
    const metaFiles = files.filter((f) => f.endsWith(".meta.json") && !names.has(f.slice(0, -".meta.json".length) + ".deleted"));

    // Read only metadata, with bounded I/O and results in discovery order.
    const readMeta = async (file: string): Promise<PersistedSession | null> => {
      const id = file.slice(0, -".meta.json".length);
      try {
        const metaRaw = await fs.promises.readFile(path.join(SESSIONS_DIR, file), "utf-8");
        const meta = JSON.parse(metaRaw);
        return {
          id: meta.id || id,
          title: meta.title,
          kind: meta.kind,
          projectWorker: meta.projectWorker === true ? true : undefined,
          projectAccess: meta.projectAccess === 'read-only' ? 'read-only' : undefined,
          cwd: meta.cwd,
          model: meta.model,
          provider: meta.provider,
          startedAt: meta.startedAt,
          replay: [] as string[], // lazy-loaded on first SSE connect
          messages: undefined,    // lazy-loaded on first SSE connect
          firstQuery: meta.firstQuery,
          firstTurnDone: meta.firstTurnDone === true ? true : undefined,
          userTitle: meta.userTitle,
          lastModified: meta.lastModified,
          lastFrameSeq: isRestorableFrameId(meta.lastFrameSeq) ? meta.lastFrameSeq : undefined,
          backendState: meta.backendState as Record<string, unknown> | undefined,
          backendId: typeof meta.backendId === "string" ? meta.backendId : undefined,
          backendLabel: typeof meta.backendLabel === 'string' ? meta.backendLabel : undefined,
        };
      } catch { return null; }
    };
    const discovered: Array<PersistedSession | null> = new Array(metaFiles.length);
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < metaFiles.length) {
        const index = nextIndex++;
        discovered[index] = await readMeta(metaFiles[index]!);
      }
    };
    await Promise.all(Array.from({ length: Math.min(SESSION_META_READ_CONCURRENCY, metaFiles.length) }, worker));
    const results = discovered.filter((s): s is PersistedSession => s !== null);

    // Fallback for dynamic-catalog models that never appear in any static `models` list.
    const observed = new Map<string, string | null>();
    for (const {model, provider} of results) {
      if (!model || !provider) continue;
      // Conflicting observations stay ambiguous regardless of metadata order.
      const prior = observed.get(model);
      observed.set(model, prior === undefined || prior === provider ? provider : null);
    }

    let customProviders: Set<string> | undefined;
    for (const s of results) {
      if (!s.model) continue;
      const staticMatch = inferProviderForModel(s.model);

      if (!s.provider) {
        const inferred = reservedProvider(s.model) ?? staticMatch ?? observed.get(s.model);
        if (inferred) {
          s.provider = inferred;
          console.log(`[hub] backfilled provider="${inferred}" for session ${s.id} (model=${s.model})`);
        }
      } else if (allowsProvider(s.provider) && !optionalProvider(s.provider) && staticMatch && staticMatch !== s.provider && !providerHasModel(s.provider, s.model)) {
        // A static miss cannot disprove a dynamic catalog or authorize switching a custom endpoint.
        const saved = resolveProvider(s.provider);
        if (saved) {
          if (!saved.modelsExplicit) continue;
          customProviders ??= new Set(listAllProviders().filter(p => p.custom).map(p => p.id));
          if (customProviders.has(s.provider)) continue;
        }
        console.log(`[hub] corrected stale provider for session ${s.id}: "${s.provider}" → "${staticMatch}" (model=${s.model})`);
        s.provider = staticMatch;
      }
    }

    return results;
  } catch {
    return [];
  }
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

/**
 * DNS-rebinding / hostile-Host guard. A rebinding page resolves its own
 * hostname to 127.0.0.1 and requests with Host: <that hostname> — a
 * same-origin request that CORS cannot stop. Only accept requests whose
 * Host is an IP literal, "localhost", or an explicitly configured bind
 * hostname. Missing Host (HTTP/1.0, raw local clients) is allowed: the
 * browser-based rebinding threat always carries a hostname.
 */
function isAllowedHost(hostHeader: string | undefined, bindHost: string): boolean {
  if (!hostHeader) return true;
  let hostname: string;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (hostname === "localhost") return true;
  const bare = hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
  if (isIP(bare) !== 0) return true;
  if (bindHost && bindHost.toLowerCase() === hostname) return true;
  return false;
}

/** Placeholder substituted for configured provider API keys on the wire. */
const MASKED_API_KEY = "••••••••";
class ProviderConfigConflict extends Error {}

// PUT replaces the editable settings document, including plugin-owned provider configuration.
function editorRevision(config: Record<string, unknown>): string {
  const editable = JSON.parse(JSON.stringify(config)) as Record<string, unknown>;
  delete editable.anyProviderConfigured;
  for (const key of independentlySavedSettings) delete editable[key];
  maskApiKeys(editable); // Ordinary provider keys are resolved from disk at save time.
  const snapshot = JSON.stringify(editable, (_key, value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]]));
    }
    return value;
  });
  return createHash("sha256").update(snapshot).digest("hex");
}

// A read token identifies both the editable layout and its credential baseline.
// Keep only bounded, process-keyed fingerprints; never retain a copy of a secret.
const editorSigningKey = randomBytes(32);
type EditorBaseline = { layout: string; keys: Map<string, string> };
const editorBaselines = new Map<string, EditorBaseline>();

function editorBaseline(config: Record<string, unknown>) {
  const providers = config.providers as Record<string, { apiKey?: unknown }> | undefined;
  const keys = new Map<string, string>();
  for (const name of Object.keys(providers ?? {}).sort()) {
    const key = providers?.[name]?.apiKey;
    if (typeof key === "string" && key) {
      keys.set(name, createHmac("sha256", editorSigningKey).update(JSON.stringify([name, key])).digest("hex"));
    }
  }
  const layout = editorRevision(config);
  const token = createHash("sha256").update(JSON.stringify([layout, [...keys]])).digest("hex");
  return { token, layout, keys };
}

function rememberEditor(config: Record<string, unknown>): string {
  const state = editorBaseline(config);
  editorBaselines.delete(state.token);
  editorBaselines.set(state.token, state);
  if (editorBaselines.size > 128) editorBaselines.delete(editorBaselines.keys().next().value!);
  return state.token;
}

function checkEditorWrite(expected: string, old: Record<string, any>, next: Record<string, any>): void {
  if (isDeepStrictEqual(next, old)) return;
  const current = editorBaseline(old);
  if (current.token === expected) return;
  const base = editorBaselines.get(expected);
  if (base?.layout === current.layout) {
    // Unmasking has already restored the live key for unchanged inputs. A
    // concurrent rotation conflicts only if this save changes its key or route.
    const conflict = [...current.keys].some(([name, fingerprint]) => {
      if (base.keys.get(name) === fingerprint) return false;
      const prev = old.providers[name], proposed = next.providers?.[name];
      return proposed?.apiKey !== prev.apiKey || proposed?.baseURL !== prev.baseURL;
    });
    if (!conflict) return;
  }
  throw new ProviderConfigConflict("Settings changed. Reopen Settings and reapply your edits.");
}

/** Strip real API keys out of a settings.json object before sending it to the client. */
function maskApiKeys(config: Record<string, unknown>): void {
  const providers = (config as { providers?: Record<string, Record<string, unknown>> }).providers;
  if (!providers || typeof providers !== "object") return;
  for (const p of Object.values(providers)) {
    if (p && typeof p === "object" && typeof p.apiKey === "string" && p.apiKey) {
      p.apiKey = MASKED_API_KEY;
    }
  }
}

/**
 * Restore masked API keys from the on-disk settings before persisting a
 * client-submitted config. The config editor round-trips the GET response,
 * so an untouched apiKey arrives back as MASKED_API_KEY — write the real
 * value back instead of clobbering it with the placeholder.
 */
function unmaskApiKeys(parsed: Record<string, unknown>, old: Record<string, unknown>, versioned: boolean): void {
  const newProviders = (parsed as { providers?: Record<string, Record<string, unknown>> }).providers;
  const oldProviders = (old as { providers?: Record<string, Record<string, unknown>> }).providers;
  if (!newProviders || typeof newProviders !== "object") return;
  for (const [name, p] of Object.entries(newProviders)) {
    if (!p || typeof p !== "object" || p.apiKey !== MASKED_API_KEY) continue;
    const previous = oldProviders && Object.hasOwn(oldProviders, name) ? oldProviders[name] : undefined;
    const key = previous?.apiKey;
    if (typeof key !== "string" || !key || key === MASKED_API_KEY) {
      throw new ProviderConfigConflict(`No saved API key for "${name}". Re-enter the key or remove the apiKey field.`);
    }
    if (!versioned && (p.baseURL ?? "") !== (previous?.baseURL ?? "")) {
      throw new ProviderConfigConflict("Provider endpoint changed. Reload settings or re-enter the API key.");
    }
    p.apiKey = key;
  }
}

const liveSessionPaths = new Set([
  '/backend', '/antigravity', '/queue', '/queue/update', '/queue/withdraw', '/submit', '/command', '/native-tasks',
  '/thinking', '/generate-title', '/cancel', '/context/rewind-to-turn',
  '/model', '/cwd',
]);

function backendUnavailable(target: { kind: SessionKind; provider?: string; model?: string; projectWorker?: boolean }, opts: HubOpts): string | undefined {
  if (target.projectWorker) return 'This retired project review is available as read-only history.';
  if (target.kind !== 'agent') {
    const backend = opts.conversationBackends?.find(b => b.kind === target.kind);
    if (!backend)
      return 'Conversation backend unavailable. Check the installation and restart alpha.';
    return undefined;
  }
  const provider = target.provider ?? reservedProvider(target.model);
  if (provider && !allowsProvider(provider)) return `Model provider "${provider}" is unavailable. Check the provider installation and restart alpha.`;
  return undefined;
}

export function startHub(opts: HubOpts): {
  server: http.Server;
  shutdown: () => Promise<void>;
  resumeDebug?: (ticket: RestartTicket, rollback: boolean) => Promise<void>;
  resolveArtifact: (id: string, requested: string) => Promise<string>;
  remoteStatus: () => ReturnType<SharedConversations['status']>;
  remoteSettingsTarget: () => { feature: string } | { plugin: string; resource: string } | undefined;
} {
  const lifecycle = new AbortController();
  const historyShutdown = new AbortController();
  // History capture and writes can outlive a detached bridge.
  const historiesRequiringRecovery = new Set<string>();
  const incompleteHistoryCaptures = new Map<string, unknown>();
  const pendingHistoryOperations = new Set<Promise<unknown>>();
  const pendingHistoryWrites = new Set<Promise<unknown>>();
  const trackHistory = (pending: Set<Promise<unknown>>, operation: Promise<unknown>) => {
    pending.add(operation);
    const settled = () => { pending.delete(operation); };
    void operation.then(settled, settled);
  };
  const { makeBridge, makeAntigravityBridge, desktopIntegrations } = opts;
  const conversationBackends = [...(desktopIntegrations?.backends ?? opts.conversationBackends ?? [])].filter(b => isExternalConversationKind(b.kind));
  if (!desktopIntegrations && makeAntigravityBridge && !conversationBackends.some(b => b.kind === 'antigravity')) {
    conversationBackends.push({ kind: 'antigravity', defaultTitle: 'Antigravity', label: 'Google Antigravity', providerLabel: 'Google', switchFromAgent: true, makeBridge: makeAntigravityBridge });
  }
  opts = { ...opts, conversationBackends,
    backendUnavailable: target => backendUnavailable(target, opts),
    backendIdentity: kind => conversationBackends.find(b => b.kind === kind),
    makeBridge: bridgeOpts => {
      const kind = bridgeOpts.kind ?? 'agent';
      const unavailable = backendUnavailable({ ...bridgeOpts, kind }, opts);
      if (unavailable) throw new BackendUnavailable(unavailable);
      const id = bridgeOpts.sessionId;
      const bridge: Bridge = (conversationBackends.find(b => b.kind === kind)?.makeBridge ?? makeBridge)({ ...bridgeOpts,
        selfDebug: kind === 'agent' && id ? debug?.tool(id, () => bridge) : undefined,
        invokePluginResource: kind === 'agent' && id ? (plugin, request, approve) => {
          const session = sessions.get(id);
          return interactions.invokeSession(plugin, id, request, approve, () => {
            if (!session || sessions.get(id) !== session || session.bridge !== bridge || session.kind !== 'agent' || session.projectWorker ||
                session._closed || session._closing || session._cancelled || session._hostOperation || session._contextBroken ||
                session.backendUnavailable || session.projectAccess === 'read-only' || bridge.readOnlyContext || pendingArchiveChanges.has(id))
              throw Error('A writable current conversation is required');
          });
        } : undefined,
        customSubagents: kind === 'agent' && id ? () => {
          const project = customProjectFor(id);
          return project ? { projectId: project.id, profiles: customSubagents.read(project.id).profiles.map(({ generated: _generated, writeGrant: _grant, ...profile }) => profile) } : undefined;
        } : undefined,
        saveGeneratedSubagent: kind === 'agent' && id ? (draft, approve, signal, writePaths) => saveGeneratedSubagent(id, draft, approve, signal, writePaths) : undefined,
        customSubagentWriteAllowed: kind === 'agent' && id ? (projectId, roleId, target) => {
          const project = customProjectFor(id);
          if (project?.id !== projectId || !project.cwd) return false;
          const grant = customSubagents.read(projectId).profiles.find(p => p.id === roleId)?.writeGrant;
          return !!grant && customWriteTargetAllowed(grant, project.cwd, target, path.dirname(SESSIONS_DIR));
        } : undefined,
      });
      return bridge;
    }, signal: lifecycle.signal, historyWriterLifecycle: id => ({
    shutdownSignal: historyShutdown.signal,
    onRecoveryRequired: () => { historiesRequiringRecovery.add(id); },
    onCaptureResult: failure => {
      if (failure) incompleteHistoryCaptures.set(id, failure.error);
      else incompleteHistoryCaptures.delete(id);
    },
    onOperationPending: operation => trackHistory(pendingHistoryOperations, operation),
    onWritePending: write => trackHistory(pendingHistoryWrites, write),
  }) };
  const hostEvents = new HostEvents();
  // Snapshot order within this hub, assigned synchronously with the read or commit.
  let networkSnapshot = 0;
  const sendNetworkPolicy = (res: http.ServerResponse, policy: ReturnType<typeof readNetworkPolicy>) => {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store",
      "X-asHub-Network-Version": `${hostEvents.version().epoch}:${++networkSnapshot}` });
    res.end(JSON.stringify(policy));
  };
  const sessionService = new SessionService({ events: hostEvents, busy: sessionBusy, thinking: sessionThinkingLevel,
    onTurnSettled: opts.onConversationTurnSettled });
  const sessions = sessionService.sessions;
  const debug = opts.selfDebug && createSelfDebug(opts.selfDebug, sessions, lifecycle.signal,
    s => directTurns.get(s)?.debug, (s, finishingOwnTurn) => sessionBusy(s) || (!finishingOwnTurn && directTurns.has(s)),
    (s, text, verify, mode) => submitQuery(s, text, undefined, undefined, verify, undefined, 'queue', undefined, undefined, undefined, mode));
  sessionServices.set(sessions, sessionService);
  const projects = new ProjectService(path.join(SESSIONS_DIR, "projects.json"), {
    sessions, events: hostEvents, deleteSession: async id => {
      await deleteSession(sessions, id);
      if (readArchiveIndex().has(id)) await saveArchivedSession(id);
    },
    sessionChanging: id => pendingArchiveChanges.has(id), expandHome,
  });
  const customSubagents = new CustomSubagentStore(path.join(SESSIONS_DIR, 'custom-subagents'));
  const customProjectFor = (id: string) => {
    const s = sessions.get(id);
    if (lifecycle.signal.aborted || projects.isDeleting() || s?.kind !== 'agent' || s.projectWorker || s._closed || s._closing || s._hostOperation) return undefined;
    return projects.list().find(project => project.sessionIds.includes(id));
  };
  const saveGeneratedSubagent = async (id: string, draft: unknown, approve: import('./host-operations.js').Approve, signal: AbortSignal, writePaths?: unknown) => {
    const guard = AbortSignal.any([signal, lifecycle.signal]);
    guard.throwIfAborted();
    const session = sessions.get(id), bridge = session?.bridge;
    const project = customProjectFor(id);
    if (!session || !bridge || !project) throw new CustomSubagentError('An active project conversation is required', 409);
    const privateDir = path.dirname(SESSIONS_DIR);
    const grant = writePaths === undefined ? undefined : prepareCustomWriteGrant(writePaths, project.cwd ?? '', privateDir);
    const prepared = customSubagents.prepareGenerated(project.id, draft, grant);
    const profile = prepared.profile;
    if (await approve({ manualOnly: true, scope: 'once', title: '保存自定义子代理 / Save custom subagent',
      description: grant ? '批准后，此角色写入下列文件不再逐次确认，可在「管理项目」中撤销；不会立即运行。 / This role can write the listed files without further prompts. Revoke in Manage project. It will not run now.'
        : '仅保存角色，不启动子代理或授予权限。 / Save this role without running it or granting permissions.',
      items: [{ title: '保存自定义子代理 / Save custom subagent', fields: [
        { label: '名称 / Name', value: profile.name }, { label: '项目 / Project', value: project.name },
        { label: '说明 / Description', value: profile.description },
        { label: '可用工具 / Tools', value: profile.tools.join(', ') || '无 / None' },
        ...(grant ? [{ label: '项目目录 / Project directory', value: grant.root },
          { label: '预授权写入文件 / Preapproved write files', value: grant.paths.join('\n') }] : []),
        { label: '角色指令 / Instructions', value: profile.systemPrompt },
      ] }],
    }, guard) !== true) return undefined;
    guard.throwIfAborted();
    const current = customProjectFor(id);
    if (sessions.get(id) !== session || session.bridge !== bridge || current?.id !== project.id || current.name !== project.name ||
        (grant && !grant.paths.every(file => customWriteTargetAllowed(grant, current.cwd ?? '', path.join(grant.root, file), privateDir))))
      throw new CustomSubagentError('Project or conversation changed. No role was saved.', 409);
    // The comparison against the previewed revision and the commit are synchronous.
    const saved = prepared.commit().profiles.at(-1)!;
    hostEvents.publish('projects', project.id);
    return saved;
  };
  // Establish a durable lower bound before future conversation messages arrive.
  try { projects.observeNameHistory(); }
  catch { console.warn('[hub] Could not initialize project name history.'); }
  const featureServices = createFeatureServices(hostEvents, lifecycle.signal, desktopIntegrations, sessions);
  featureServicesBySessions.set(sessions, featureServices);
  opts.collaboration = new CollaborationTasks(path.join(SESSIONS_DIR, "collaboration"));
  opts.conversationAccess = id => conversationAccess(id, sessions, projects, opts.collaboration);
  opts.imageResources = id => imageResources.bind(id, () => {
    lifecycle.signal.throwIfAborted();
    const session = sessions.get(id);
    if (!session || session.kind !== 'agent' || session._closing || session._closed) throw Object.assign(new Error('Conversation is unavailable'), {status:409});
    return session.cwd;
  });
  const composerInputs = new ComposerInputs(lifecycle.signal, id => {
    const s = sessions.get(id); if (!s || s.kind !== 'agent' || s._closing || s._closed) throw Object.assign(Error('Conversation unavailable'), {status: 409});
  });
  const backends = new BackendConnections({signal:lifecycle.signal,secrets:opts.pluginSecretStore,open:opts.openBackendWorkspace,reveal:async (plugin,resource)=>{ interactions.reveal(plugin,resource); if (!opts.revealPluginResource) throw Object.assign(Error('Desktop window unavailable'),{status:501}); await opts.revealPluginResource(plugin,resource); }});
  let extensions: ApplicationExtensionRegistry;
  const host = pluginHost(!!opts.enableBrowserPages);
  try { pinManagedPlugins(settingsPath(), host); }
  catch { console.error('[hub] Could not persist built-in plugin identities. Check profile settings.'); }
  const localPlugins = () => pluginCatalog(settingsPath(), host);
  const pluginInstaller = new PluginInstaller(settingsPath(), undefined, host, target => {
    const ids = new Set(localPlugins().filter(p => (p.packageRoot ?? path.dirname(p.source)) === target).map(p => p.id));
    return [...ids].some(id => extensions?.isPluginBusy(id)) || [...sessions.values()].some(s => s.isProcessing && s.bridge?.getPluginStatus?.().some(p => ids.has(p.id) && p.state === 'loaded'));
  }, async () => {
    // Committed installs must become visible without an installer panel polling
    // metadata. The installer records notification failure separately from success.
    await extensions.refresh();
    extensionSnapshot(true);
  });
  const operations = new HostOperations(path.join(SESSIONS_DIR, "operation-receipts"));
  opts.hostAccess = id => ({
    ...hostAccess(id, sessions, projects, opts, operations, projects.isDeleting),
    collaboration: collaborationGrant(id, sessions),
  });

  const access = createAccessGuard(opts.host);
  const sharing = new SharedConversations(path.join(SESSIONS_DIR, 'sharing-grants.json'), access.token, {
    list: resolveCwd => {
      const result = [];
      for (const [id, record] of readArchiveIndex()) {
        const entry = scopedArchiveEntry(sessions, id, record, resolveCwd);
        if (entry) result.push(entry.summary);
      }
      return result;
    },
    read: async (id, resolveCwd) => {
      const record = readArchiveIndex().get(id);
      const before = scopedArchiveEntry(sessions, id, record, resolveCwd);
      const unavailable = () => Object.assign(new Error('归档未共享或已不存在'), { status: 404 });
      if (!before) throw unavailable();
      const messages = await readArchivedMessages(id);
      const after = scopedArchiveEntry(sessions, id, readArchiveIndex().get(id), resolveCwd);
      if (!after || after.realCwd !== before.realCwd || after.summary.cwd !== before.summary.cwd
          || after.revision !== before.revision) throw unavailable();
      return messages;
    },
  });
  let legacyMobile: MobileAccessExtension | undefined;
  let pendingLegacyMobile: Promise<MobileAccessExtension | undefined> | undefined;
  let suppressedMigrationPluginId: string | undefined;
  try { migrateDeviceInterconnect({settingsFile:settingsPath(), sessionsDir:SESSIONS_DIR, legacy:opts.remoteSecretStore, secrets:opts.pluginSecretStore, sharing, host}); }
  catch (error) {
    const conflict = error instanceof DeviceMigrationConflict ? error : undefined;
    if (conflict) suppressedMigrationPluginId = conflict.pluginId;
    if (conflict?.allowLegacy === false) {
      console.error('[hub] Device migration paused: identity or request receipts could not be safely handed off. Existing device settings were retained.');
    } else {
      // Upgrade fallback only: fresh installs never use this adapter.
      pendingLegacyMobile = loadLegacyMobile({store:conflict?.fallbackStore ?? opts.remoteSecretStore,dataDir:path.join(SESSIONS_DIR,'remote'),localToken:access.token}).then(adapter => {
        console.error('[hub] Device migration deferred; existing mobile connection retained. Update the device interconnect plugin and check secure storage.');
        return adapter;
      }, () => {
        console.error('[hub] Could not load the legacy mobile adapter. Existing device settings were retained for migration.');
        return undefined;
      });
    }
  }
  let knownExtensions = '';
  const extensionSnapshot = (pluginCatalogChanged = false) => {
    const snapshot = extensions.snapshot();
    const fingerprint = JSON.stringify(snapshot);
    if (pluginCatalogChanged || knownExtensions !== fingerprint) {
      knownExtensions = fingerprint;
      hostEvents.publish('extensions');
    }
    return snapshot;
  };
  const hostSnapshot = (): HostSnapshot => {
    const features = extensionSnapshot();
    return { version: 1, ...hostEvents.version(), sessions: sessionService.list(projects), projects: projects.list(), extensions: features };
  };
  const pluginActivities = new PluginActivities((project, id, snapshot) => !!sessions.get(id) && (snapshot
    ? snapshot.id === project && snapshot.sessionIds.has(id)
    : projects.list().some(p => p.id === project && p.sessionIds.includes(id))), () => hostEvents.publish('projects'));
  const extensionMessages = new ExtensionMessages(path.join(SESSIONS_DIR, 'extension-messages.json'), {
    activePlugin: id => {
      // A restored message must wait for the plugin to reconcile its durable state.
      try { extensions.requireActive('plugin-' + id); return true; }
      catch { return false; }
    },
    target: id => {
      const session = sessions.get(id);
      return session && session.kind === 'agent' && !session._closed && !session._closing
        ? { title: session.title, binding: JSON.stringify([session.id, session.cwd]), projectId: projects.list().find(p => p.sessionIds.includes(id))?.id } : undefined;
    },
    canManageWorkflows: id => isProjectManagementBroker(id, localPlugins().find(p => p.id === id)),
    workflowTarget: (id, projectId) => {
      const s=sessions.get(id), p=projects.list().find(p=>p.id===projectId && p.sessionIds.includes(id));
      if (!p || !s || s.kind!=='agent' || s.projectWorker || s._closing || s._closed || s.backendUnavailable ||
          (s.bridge?.readOnlyContext ?? (s.backendId!=='ash' && !!s.backendState))) return;
      if (s.projectAccess === 'read-only') return;
      return JSON.stringify([p.id,p.cwd,s.id,s.cwd]);
    },
    interrupt: d => {
      const s=sessions.get(d.targetId), turn=s&&directTurns.get(s);
      return !!s && turn?.workflowDelivery===d.id && stopBoundTurn(s,turn);
    },
    busy: id => { const s = sessions.get(id); return !s || sessionBusy(s) || !!s._hostOperation; },
    async dispatch(d, before, settled) {
      const s = sessions.get(d.targetId);
      if (!s) throw Error('Conversation unavailable');
      await s._ensureBridge?.();
      const query = `[插件任务 / Plugin task: ${d.label}]\nDelivery: ${d.id}\nSubmitted: ${new Date(d.createdAt).toISOString()}\nThis message was submitted under the user's saved authorization; tool permissions are unchanged.\n\n${d.message}`;
      await submitQuery(s, query, undefined, undefined, () => {
        if (sessions.get(d.targetId) !== s) throw Error('Conversation changed');
        before();
      }, undefined, 'queue', settled, d);
    },
  });
  const currentBackgroundBridge = (s: Session, cwd: string) =>
    !lifecycle.signal.aborted && sessions.get(s.id) === s && s.kind === 'agent' && !s.backendUnavailable && s.cwd === cwd && !s._closing && !s._closed && !s.bridge?.readOnlyContext;
  type SpecifiedBridge = Bridge & Required<Pick<Bridge,'backgroundModels'|'describeBackgroundModel'|'backgroundCompleteSpecified'>>;
  const supportsSpecified = (bridge: Bridge | null | undefined): bridge is SpecifiedBridge =>
    !!(bridge?.backgroundModels && bridge.describeBackgroundModel && bridge.backgroundCompleteSpecified);
  const specifiedBackgroundBridge = async (id: string) => {
    lifecycle.signal.throwIfAborted();
    const session = sessions.get(id);
    if (!session) return null;
    const cwd = session.cwd;
    if (!currentBackgroundBridge(session,cwd)) return null;
    await session._ensureBridge?.();
    lifecycle.signal.throwIfAborted();
    const bridge = session.bridge;
    if (!currentBackgroundBridge(session,cwd) || !supportsSpecified(bridge)) return null;
    return { session, bridge, isCurrent: () => currentBackgroundBridge(session,cwd) && session.bridge === bridge };
  };
  const background = new PluginBackground(path.join(SESSIONS_DIR, 'background-grants.json'), {
    targets: () => sessionService.list(projects).filter(s => s.kind === 'agent' && !s.readOnlyContext && !sessions.get(s.instanceId)?._closing && !sessions.get(s.instanceId)?._closed)
      .map(s => ({ id: s.instanceId, cwd: s.cwd, title: s.title, model: s.model, provider: s.provider, projectId: s.projectId, busy: s.isProcessing })),
    store: id => {
      const s = sessions.get(id); if (!s) return undefined;
      const file = path.join(SESSIONS_DIR, `${id}.jsonl`);
      if (!s.store && fs.existsSync(file)) s.store = new SessionStore(file, { metaPath: sessionMetaPath(id), ...s._historyWriterLifecycle });
      return s.store;
    },
    capturedSource: (id,index) => sessions.get(id)?.capture?.getEntryIdAt(index),
    complete: async (id, messages, signal, onUsage) => {
      const s = sessions.get(id); if (!s || s.backendUnavailable || sessionBusy(s)) throw Error('Backend busy or unavailable');
      const binding = JSON.stringify([s.cwd, s.provider, s.model]);
      await s._ensureBridge?.(); signal.throwIfAborted();
      if (sessions.get(id) !== s || s._closed || s._closing || sessionBusy(s) || binding !== JSON.stringify([s.cwd, s.provider, s.model]) || !s.bridge.backgroundComplete) throw Error('Backend changed or unsupported');
      const answer = await s.bridge.backgroundComplete(messages, signal, { model: s.model, provider: s.provider }, onUsage);
      if (sessions.get(id) !== s || s._closed || s._closing || binding !== JSON.stringify([s.cwd, s.provider, s.model])) throw Error('Backend changed');
      return answer;
    },
    supportsSpecified: (id: string) => {
      const s = sessions.get(id);
      return !!s && currentBackgroundBridge(s,s.cwd) && supportsSpecified(s.bridge);
    },
    models: async id => {
      const backend = await specifiedBackgroundBridge(id);
      if (!backend) return [];
      const models = await backend.bridge.backgroundModels();
      return backend.isCurrent() ? models : [];
    },
    describeSpecified: async (id: string, selection: BackgroundModelSelection) => {
      const backend = await specifiedBackgroundBridge(id);
      const endpoint = await backend?.bridge.describeBackgroundModel(selection);
      return backend?.isCurrent() ? endpoint ?? null : null;
    },
    completeSpecified: async (id, messages, signal, selection, expectedIdentity, onUsage) => {
      const session = sessions.get(id);
      if (!session || sessionBusy(session)) throw Error('Backend busy or unavailable');
      const backend = await specifiedBackgroundBridge(id);
      signal.throwIfAborted();
      if (!backend || backend.session !== session || !backend.isCurrent() || sessionBusy(session)) throw Error('后台模型不支持或对话已变化');
      const result = await backend.bridge.backgroundCompleteSpecified(messages,signal,selection,expectedIdentity,onUsage);
      signal.throwIfAborted();
      if (!backend.isCurrent()) throw Error('Backend changed');
      return result;
    },
  }, lifecycle.signal);
  hostEvents.subscribe(({kind,id})=>{
    if(kind!=='sessions' || !id)return;
    const session=sessions.get(id);
    if(session && currentBackgroundBridge(session,session.cwd)) {
      background.noteForegroundModelChange(id,session.cwd,session.provider,session.model);
    }
  });
  const conversationEntries = new ConversationEntries(path.join(SESSIONS_DIR,'plugin-conversations.json'), {
    exists:id=>!!sessions.get(id) && !sessions.get(id)?._closed && !sessions.get(id)?._closing,
    models:async()=>{
      const result=new Map<string,{provider:string;model:string}>();
      for(const [model,providers] of modelToProviders())for(const provider of providers)result.set(provider+'/'+model,{provider,model});
      for(const s of sessions.values()){
        if(s.model&&s.provider)result.set(s.provider+'/'+s.model,{provider:s.provider,model:s.model});
        if(s.kind==='agent' && s.bridge?.getModels)try{for(const {model,provider} of (await s.bridge.getModels()).models)if(model&&provider)result.set(provider+'/'+model,{provider,model});}catch{}
      }
      return [...result.values()];
    },
    create:async(id,spec,input)=>{const s=await createSession(sessions,opts,spec.cwd,undefined,'agent',{instanceId:id,model:input.model,provider:input.provider});await setSessionTitle(s,spec.label,true);},
    changed:()=>hostEvents.publish('extensions'),
  });
  opts.pluginConversation = (sessionId, pluginId, entryKeys) => conversationEntries.matchesSession(pluginId, entryKeys, sessionId);
  const interactions = new PluginInteractions(extensionMessages, id => extensions.requireActive('plugin-' + id), lifecycle.signal,
    (id, action) => extensions.run('plugin-' + id, action), background, conversationEntries, sharing,
    () => hostEvents.publish('extensions'), id => canAutoApprovePlugin(settingsPath(), id, host));
  const hostService = {
    capabilities: () => JSON.parse(JSON.stringify(HOST_CAPABILITIES)),
    snapshot: () => JSON.parse(JSON.stringify(hostSnapshot())),
    subscribe: (listener: Parameters<HostEvents['subscribe']>[0]) => hostEvents.subscribe(listener),
  };
  extensions = new ApplicationExtensionRegistry({ settingsFile: settingsPath(), capabilities: host.capabilities,
    projectResources: id => interactions.projectResources(id),
    discover: () => {
      return installedApplicationDefinitions(settingsPath(), { prepareTypeScript: opts.prepareTypeScript,
        enableBrowserPages: opts.enableBrowserPages, bindServices: (id, context, manifest, entry) => {
        const workflowBroker = isProjectManagementBroker(id, entry);
        const brokerActive = () => isProjectManagementBroker(id, localPlugins().find(p => p.id === id));
        const capabilities = manifest.requires.capabilities;
        const history = background.bind(id, context.signal);
        const entries = conversationEntries.bind(id, context.signal);
        const entryKeys = manifest.sessionScope?.conversationEntries;
        return {
          ...(capabilities.includes('shared-conversations') ? {sharedConversations:sharing.bind(id,context.signal)} : {}),
          ...(capabilities.includes('backend-connections') ? {backends:backends.bind(id,context.signal)} : {}),
          ...(capabilities.includes('composer-inputs') ? {composerInputs:composerInputs.bind(id,context.signal)} : {}),
          ...(capabilities.includes('plugin-secrets') ? {secrets:backends.bind(id,context.signal).secrets} : {}),
          ...(entryKeys && capabilities.includes('scoped-history') && capabilities.includes('project-name-history') ? {host: Object.freeze({ ...hostService, projectNameHistory: (entryKey: string, conversationId: string, grantId: string) => {
            const grant = history.status(grantId);
            if (!entryKeys.includes(entryKey) || grant.modelSessionId !== conversationId || grant.includedIds?.length !== 1 ||
                grant.includedIds[0] !== conversationId || grant.excludedIds.includes(conversationId) || entries.get(entryKey) !== conversationId) {
              throw Error('Project name history requires an authorized dedicated conversation');
            }
            return projects.nameHistory();
          } })} : {}),
          activities: pluginActivities.bind(id, context.signal),
          collaboration: Object.freeze({
            ...(workflowBroker ? {
              workflowRequests({ projectId, owner }: { projectId: string; owner: string }) {
                context.signal.throwIfAborted();
                const project = brokerActive() && projects.list().find(p => p.id === projectId);
                return project ? listWorkflowRequests(sessions, project.sessionIds, projectId, owner) : [];
              },
              lookupDispatchReceipt({ owner, projectId, requestKey }: {owner: string; projectId: string; requestKey: string}):
                ReturnType<NonNullable<ApplicationCollaborationService['lookupDispatchReceipt']>> {
                context.signal.throwIfAborted();
                try {
                  if (!brokerActive() || !validDispatchKey(requestKey) || projects.list().find(p => p.sessionIds.includes(owner))?.id !== projectId)
                    return {state: 'unavailable'};
                  // Reuse the sender/project/recipient checks of the foreground lookup.
                  const receipt = opts.conversationAccess!(owner).dispatchReceipt!({requestKey}, context.signal);
                  if (receipt) return receipt.projectId === projectId ? {state: 'accepted', receipt} : {state: 'unavailable'};
                  return {state: opts.collaboration!.isDispatching(dispatchId(owner, requestKey), projectId) ? 'dispatching' : 'not_found'};
                } catch { return {state: 'unavailable'}; }
              },
              stopWorkflowTask({ owner,projectId,recipientId,requestKey,taskId }: {owner:string; projectId:string; recipientId:string; requestKey:string; taskId:string}) {
                context.signal.throwIfAborted();
                if (!brokerActive() || !validDispatchKey(requestKey) || dispatchId(owner,requestKey)!==taskId) return 'unconfirmed';
                const p=projects.list().find(p=>p.id===projectId && p.sessionIds.includes(owner) && p.sessionIds.includes(recipientId));
                const s=sessions.get(recipientId), store=opts.collaboration;
                if(!p || !s || s._closing || s._closed || !store || s.collaboration!==store) return 'unconfirmed';
                const task=store.findDispatch(taskId);
                if(!task || task.sourceId!==owner || task.recipientId!==recipientId || task.dispatch?.projectId!==projectId || task.dispatch.requestKey!==requestKey) return 'unconfirmed';
                if(task.state==='queued') return task.queueId && s.queuedItems?.has(task.queueId) && s.bridge.withdrawQueued?.(task.queueId) ? 'stopping' : 'unconfirmed';
                if(task.state!=='running') return 'ended';
                if(store.activeTaskId(recipientId)!==taskId) return 'unconfirmed';
                const turn=directTurns.get(s);
                if(!task.queueId ? turn?.taskId!==taskId : s._queuedWdToken===undefined) return 'unconfirmed';
                return stopBoundTurn(s,task.queueId ? undefined : turn) ? 'stopping' : 'unconfirmed';
              },
            } : {}),
            snapshot: (owner: string) => {
              context.signal.throwIfAborted();
              const project = projects.list().find(p => p.sessionIds.includes(owner));
              if (!project || !sessions.has(owner)) return [];
              return opts.collaboration!.snapshot(owner).filter(t => project.sessionIds.includes(t.recipientId) && sessions.has(t.recipientId));
            },
            subscribe: (listener: () => void) => {
              context.signal.throwIfAborted(); const dispose = opts.collaboration!.subscribe(listener);
              context.onDispose(dispose); return dispose;
            },
          }),
          conversations: entries,
          background: history, messages: extensionMessages.bind(id, context.signal, workflowBroker), interactions: interactions.bind(id, context.signal),
        };
      }, services: {host: Object.freeze(hostService)} }).filter(definition => definition.pluginId !== suppressedMigrationPluginId);
    }, definitions: [
    ...(pendingLegacyMobile ? [{ ...legacyMobileFeature, create: async (context: ApplicationExtensionContext) => {
      if (!legacyMobile) throw Error('Legacy mobile adapter unavailable');
      return legacyMobile.definition.create?.(context);
    } }] : []),
    { id: 'quick-prompts', name: '快捷提示词', scope: 'frontend', ui: { panel: 'prompt-manager' } },
    { id: 'skills-marketplace', name: '技能市场', capabilities: ['skills.search', 'skills.install'], ui: { panel: 'skills-panel' },
      create: () => ({ canStop: () => featureServices.skills.pendingCount === 0 }) },
    { id: 'provider-balance', name: '余额查询', appManaged: true, capabilities: ['provider.balance'],
      create: () => ({ canStop: () => featureServices.balance.pendingCount === 0 }) },
  ] });
  knownExtensions = JSON.stringify(extensions.snapshot());
  if (access.token) console.error(`[hub] Access token: ${access.token} (sign in at /auth)`);
  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = req.url ?? "/";
    if (lifecycle.signal.aborted) { res.writeHead(503); res.end("Hub shutting down"); return; }

    // Reject requests with a foreign Host header before any route handling
    // (DNS-rebinding protection — see isAllowedHost).
    if (!isAllowedHost(req.headers.host, opts.host)) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad host");
      return;
    }

    if (!await access.allow(req, res)) return;
    if (await composerInputs.handle(req,res,async request=>(await readLimitedBody(request,6*1024*1024)).toString('utf8'))) return;
    if (await backends.handle(req,res,async request=>(await readLimitedBody(request,6*1024*1024)).toString('utf8'))) return;
    if (await extensions.handle(req, res)) {
      extensionSnapshot();
      return;
    }
    if (req.method === 'GET' && url === '/api/plugin-resource-catalog') {res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json');res.end(JSON.stringify(interactions.catalog()));return;}
    if (req.method === 'GET' && url === '/api/plugin-conversations') { res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json');res.end(JSON.stringify(conversationEntries.list()));return; }
    if (await interactions.handle(req, res, async request => (await readLimitedBody(request, 65536)).toString('utf8'))) return;
    if (handleHostQuery(req, res, { events: hostEvents, signal: lifecycle.signal,
      snapshot: hostSnapshot })) return;
    if (await handleFeatureRequest(req, res, featureServices, extensions)) return;
    if (url === "/api/mobile" || url.startsWith("/api/mobile/")) { if(legacyMobile)return legacyMobile.handle(req,res); if(req.headers["x-ashub-local"]!=="1"){res.writeHead(403);res.end("Local application request required");return;} res.setHeader('Content-Type','application/json'); res.statusCode = req.method === 'GET' && url === '/api/mobile' ? 200 : 410; res.end(JSON.stringify(req.method === 'GET' && url === '/api/mobile' ? sharing.status() : {error:'请在设备互联插件中管理本机访问'})); return; }

    if (await handleProjectRequest(req, res, { sessions, projects,
        activities: (id, snapshot) => pluginActivities.list(id, snapshot), collaboration: opts.collaboration!, worktreesDirectory: path.join(SESSIONS_DIR, "worktrees"), readBody,
      create: cwd => createSession(sessions, opts, cwd),
      saveSessionMetaDebounced, setSessionTitle })) return;
    if (url.split('?')[0] === '/api/plugins/install') {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const query = new URL(url, 'http://localhost').searchParams;
        let result: unknown;
        if (req.method === 'POST' && query.get('action') === 'preview') {
          if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/zip') throw Error('Select a ZIP archive');
          const requestId = req.headers['x-ashub-preview-request'];
          result = await pluginInstaller.preview(await readLimitedBody(req, MAX_PLUGIN_ZIP), typeof requestId === 'string' ? requestId : undefined);
        } else if (req.method === 'POST' && query.get('action') === 'restore') {
          const body = JSON.parse((await readLimitedBody(req, 1024)).toString('utf8'));
          if (typeof body?.id !== 'string') throw Error('Invalid extension id');
          pluginInstaller.restore(body.id);
          await extensions.refresh();
          extensionSnapshot(true);
          result = { ok: true };
        } else if (req.method === 'POST' && query.get('action') === 'confirm') {
          const body = JSON.parse((await readLimitedBody(req, 1024)).toString('utf8'));
          // Malformed requests are distinct from a valid but expired preview (404).
          if (typeof body?.token !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(body.token)) throw Error('Invalid installation token');
          if (body.environmentRevision !== undefined && typeof body.environmentRevision !== 'string') throw Error('Invalid installation environment revision');
          result = pluginInstaller.confirm(body.token, body.environmentRevision);
        } else if (req.method === 'GET') {
          const action = query.get('action');
          result = action === 'previews' ? await pluginInstaller.listPreviews(query.get('requestId') ?? '') : action === 'preview'
            ? await pluginInstaller.previewStatus(query.get('id') ?? '') : pluginInstaller.status(query.get('id') ?? '');
        }
        else if (req.method === 'DELETE') { pluginInstaller.discard(query.get('id') ?? ''); result = { ok: true }; }
        else { res.writeHead(405); res.end('Method not allowed'); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(result));
      } catch (e) { res.writeHead((e as { status?: number }).status ?? 400); res.end(String(e)); }
      return;
    }

    if (url.split('?')[0] === "/api/plugins/config") {
      try {
        let result;
        if (req.method === 'GET') {
          const params = new URLSearchParams(url.split('?')[1]);
          result = getPluginConfig(settingsPath(), params.get('id') ?? '', params.get('namespace'), host);
        } else if (req.method === 'PUT') {
          const input = JSON.parse(await readBody(req));
          if (!input || typeof input.id !== 'string') throw new Error('Invalid plugin configuration');
          result = savePluginConfig(settingsPath(), input.id, input.namespace, input.config, input.revision, host);
        } else { res.writeHead(405); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(err instanceof PluginConfigConflict ? 409 : 400, { 'Cache-Control': 'no-store' });
        res.end(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (url === "/api/plugins") {
      try {
        if (req.method === "DELETE") {
          const input = JSON.parse(await readBody(req));
          if (!input || typeof input.id !== "string") throw new Error("Invalid plugin");
          const id = input.id;
          const checkIdle = () => {
            // Initializing conversations are not published in sessions yet. Their
            // loaders may already hold a plugin catalog or registered tools.
            if (_initializing.get(sessions)?.size)
              throw Object.assign(new Error("等待会话初始化完成后再卸载 / Wait for conversations to finish initializing before uninstalling"), { status: 409 });
            for (const session of sessions.values()) {
              const plugin = session.bridge?.getPluginStatus?.().find(p => p.id === id);
              if (plugin && (plugin.state === 'loading' || (plugin.state === 'loaded' && session.isProcessing)))
                throw Object.assign(new Error("Finish tasks using this plugin before uninstalling"), { status: 409 });
            }
          };
          await extensions.uninstallPlugin(id, checkIdle, () => {
            pluginInstaller.uninstall(id);
            for (const session of sessions.values()) session.bridge?.uninstallPlugin?.(id);
          });
          extensionSnapshot(true);
        } else if (req.method === "PUT") {
          const input = JSON.parse(await readBody(req));
          if (typeof input?.id !== 'string') throw new Error('Invalid plugin update');
          const actions = (['enabled', 'autoApprove'] as const).filter(key => Object.hasOwn(input, key));
          if (Object.hasOwn(input, 'projectReview') || actions.length !== 1 || typeof input[actions[0]!] !== 'boolean') throw new Error('Invalid plugin update');
          let saved = false;
          try {
            if (typeof input.autoApprove === "boolean") setPluginAutoApproval(settingsPath(), input.id, input.autoApprove);
            else await extensions.setPluginEnabled(input.id, input.enabled);
            saved = true;
          }
          catch (error) {
            // Preserve the legacy plugin-manager validation status; the new
            // feature API independently uses 404 for missing contributions.
            if ((error as { status?: number }).status === 404) throw new Error(error instanceof Error ? error.message : String(error));
            throw error;
          } finally { extensionSnapshot(saved); }
        } else if (req.method !== "GET") { res.writeHead(405); res.end(); return; }
        const local = localPlugins();
        const livePluginStatus = [...sessions.values()].filter(s => !s._closed && !s._closing).flatMap(s =>
          (s.bridge?.getPluginStatus?.() ?? []).map(p => ({ ...p, sessionId: s.id, title: s.title || s.id })));
        const automatic = new Set(pluginAutoApprovalIds(settingsPath()));
        const plugins = local.filter(p => !p.appManaged).map(({ specifier, directoryNames, configuredSpecs, ...plugin }) => ({
          ...plugin, autoApprove: automatic.has(plugin.id),
          sessions: livePluginStatus.filter(p => p.id === plugin.id).map(p => ({
            sessionId: p.sessionId, title: p.title, state: p.state, error: p.error, configNamespaces: p.configNamespaces,
          })),
        }));
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ plugins, restorable: restorableApps(settingsPath(), local) }));
      } catch (err) { res.writeHead((err as { status?: number }).status ?? (req.method === "GET" ? 500 : 400)); res.end(err instanceof Error ? err.message : String(err)); }
      return;
    }
    if (req.method === "GET" && url === "/api/config") return getConfig(res);
    if (req.method === "GET" && url.startsWith("/api/config/apikey")) return getApiKey(req, res);
    if (req.method === "PUT" && url === "/api/config") return updateConfig(req, res, sessions);
    if (req.method === "POST" && url === "/api/config/reload") return reloadConfig(res, sessions);
    if (url === "/api/settings/network" && ["GET", "PUT"].includes(req.method || "")) {
      if (req.method === "GET") return sendNetworkPolicy(res, readNetworkPolicy());
      let data: any;
      try { data = JSON.parse(await readBody(req)); } catch { res.writeHead(400); res.end("invalid JSON"); return; }
      if (!data || (data.enabled !== null && typeof data.enabled !== "boolean")
          || (data.session !== undefined && (typeof data.session !== "string" || !sessions.has(data.session)))
          || (data.enabled === null && !data.session)) {
        res.writeHead(400); res.end("invalid network setting"); return;
      }
      try {
        const session = data.session ? sessions.get(data.session) : undefined;
        if (isExternalConversationKind(session?.kind)) {
          res.writeHead(409); res.end('This backend manages its own network configuration.'); return;
        }
        if (session?._hostOperation) { res.writeHead(409); res.end("Conversation operation in progress"); return; }
        sendNetworkPolicy(res, sessionService.writeNetworkPolicy(data.enabled, data.session));
      } catch { res.writeHead(500); res.end("network setting could not be saved"); }
      return;
    }
    if (req.method === "GET" && url === "/api/settings/auto-approve") return getAutoApprove(res);
    if (req.method === "PUT" && url === "/api/settings/auto-approve") return setAutoApprove(req, res, sessions);
    if (req.method === "GET" && url === "/api/version") return getVersion(res);
    if (req.method === 'GET' && url === '/integrations') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ conversationBackends: conversationBackends.map(({ kind, label, providerLabel, switchFromAgent }) => ({ kind, label, providerLabel, switchFromAgent })) }));
      return;
    }
    if (req.method === "GET" && url.startsWith("/api/models")) return getModels(req, res, sessions);
    if (req.method === "GET" && url === "/sessions") return listSessions(res, sessions, projects);
    // Role revocation belongs to the saved project, even with no open conversation.
    const roleRoute = url.match(/^\/api\/projects\/([^/?]+)\/roles$/);
    if (roleRoute) {
      let id: string;
      try { id = decodeURIComponent(roleRoute[1]!); } catch { res.writeHead(400); res.end(); return; }
      return projectRolesEndpoint(req, res, customSubagents, id,
        () => !lifecycle.signal.aborted && !projects.isDeleting() && projects.list().some(project => project.id === id),
        () => hostEvents.publish('projects', id));
    }
    if (req.method === "GET" && url === "/api/sessions/archived") return listArchivedSessions(res);
    const archivedHistory = req.method === "GET" && url.match(/^\/api\/sessions\/archived\/([0-9a-f]{4,32})\/history$/);
    if (archivedHistory) return readArchivedHistory(res, sessions, archivedHistory[1]!);
    const archivedDelete = req.method === "DELETE" && url.match(/^\/api\/sessions\/archived\/([0-9a-f]{4,32})$/);
    if (archivedDelete) {
      const id = archivedDelete[1]!;
      return deleteArchivedSession(req, res, sessions, id, () => hostEvents.publish('sessions', id), () => {
        const project = projects.list().find(group => group.sessionIds.includes(id));
        if (project) projects.update({ action: 'members', id: project.id, remove: [id] }, () => false);
      });
    }
    if (req.method === "POST" && url === "/api/sessions/archive") return archiveSession(req, res, sessions);
    if (req.method === "POST" && url === "/api/sessions/unarchive") return unarchiveSession(req, res, sessions, opts);
    if (req.method === "POST" && url === "/api/sessions/unpin") return unpinSession(req, res);
    if (req.method === "POST" && url === "/api/permission/decide") return decidePermission(req, res, sessions);
    if (req.method === "POST" && url === "/api/upload") return uploadImage(req, res, sessions);
    if (req.method === "GET" && url.startsWith("/api/uploads/")) return serveUpload(res, decodeURIComponent(url.slice("/api/uploads/".length)));
    if (req.method === "GET" && url === "/api/sessions/pinned") return listPinnedSessions(res);
    if (req.method === "GET" && url.startsWith("/events")) {
      const params = new URLSearchParams(url.split("?")[1] ?? "");
      const view = params.get('view');
      return openSseMulti(req, res, sessions, params.get('subs') ?? '', params.get('since') ?? '',
        view === 'mobile' || view === 'mobile-paged', view === 'mobile-paged');
    }
    if (req.method === "GET" && url.startsWith("/fs")) {
      const params = new URLSearchParams(url.split("?")[1] ?? "");
      return listDirs(res, params.get("prefix") ?? "");
    }
    if (req.method === "GET" && url === "/pick-dir") return pickDir(res);
    if (req.method === "POST" && url === "/sessions") return spawnSession(req, res, sessions, opts);

    const m = url.match(/^\/([0-9a-f]{4,32})(\/.*)?$/);
    if (m) {
      const id = m[1]!;
      const rawRest = m[2] ?? "/";
      const rest = rawRest.split("?")[0]!;  // strip query string for route matching
      if (req.method === "DELETE" && rest === "/" && fs.existsSync(path.join(SESSIONS_DIR, `${id}.deleted`))) return closeSession(res, sessions, id);
      const session = sessions.get(id);
      if (!session) { res.statusCode = 404; res.end("no session"); return; }
      if (session._closing || session._closed || (session._hostOperation && req.method !== "GET" && req.method !== "HEAD")) { res.writeHead(409); res.end("session busy or closing"); return; }
      if (rest === '/collaboration-grant' && (req.method === 'GET' || req.method === 'DELETE')) {
        const grant = collaborationGrant(id, sessions);
        if (req.method === 'DELETE') {
          try { grant.revoke(); }
          catch { res.writeHead(500); res.end('Could not revoke collaboration approval'); return; }
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ active: grant.active() })); return;
      }
      if (req.method === "GET" || req.method === "HEAD") {
        const resource = rest.match(/^\/image-resources\/([a-f0-9]{64})$/);
        if (resource) return imageResources.serve(req, res, id, resource[1]!, () => {
          lifecycle.signal.throwIfAborted();
          if (sessions.get(id) !== session || session._closing || session._closed) throw Object.assign(new Error('Conversation is unavailable'), {status:409});
        });
        if (rest === "/artifacts") {
          const params = new URLSearchParams(rawRest.split("?")[1] ?? "");
          return serveArtifact(req, res, session.cwd, params.get("path") ?? "");
        }
        // Compatibility with relative file links already present in replies.
        // Application assets retain their routes; artifacts have a dedicated
        // endpoint so workspace files with the same names remain accessible.
        if (rest !== "/index.html" && !/^\/(?:js|css|vendor|assets)\//.test(rest) && /\.[^/]+$/.test(rest)) {
          return serveArtifact(req, res, session.cwd, decodeURIComponent(rest.slice(1)));
        }
      }
      // Reading the page and managing saved sessions must work even when an
      // external backend is unavailable or cannot resume an old session.
      if (req.method === "DELETE" && rest === "/") return closeSession(res, sessions, id);
      if (req.method === "POST" && rest === "/title") return updateTitle(req, res, session);
      if (req.method === "POST" && rest === "/pin") return togglePin(req, res, session);
      if (req.method === "GET" && (rest === "/" || rest === "/index.html" || /\.(?:js|css|svg|png|ico|woff2?)$/.test(rest))) {
        return serveStatic(req, res, opts.webRoot, rest === "/" ? "/index.html" : rest);
      }
      if (req.method === "GET" && rest === "/git-branch") return gitBranchEndpoint(res, session);
      if (req.method === "GET" && rest === "/files") {
        const params = new URLSearchParams(rawRest.split("?")[1] ?? "");
        return listFiles(res, session, params.get("subdir") ?? "");
      }
      if (req.method === 'GET' && rest === '/conversation-history') {
        const params = new URLSearchParams(rawRest.split('?')[1] ?? '');
        const detail = params.has('detail');
        const token = params.get(detail ? 'detail' : 'before');
        const index = session.store?.getTranscript();
        const page = index && token && historyPage(index, token, detail, detail ? undefined : submissionTimes(session.replay, parseFrameName));
        res.writeHead(page ? 200 : 409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(page || { error: 'History position unavailable; reopen the conversation.' }));
        return;
      }
      // An out-of-date window may still call removed endpoints. Unknown
      // requests must not wake a dormant bridge (or start an external CLI).
      if (!liveSessionPaths.has(rest) && !rest.startsWith('/autocomplete')) {
        if (req.method === 'GET') return serveStatic(req, res, opts.webRoot, rest);
        res.writeHead(404); res.end('Not found'); return;
      }
      // Readable history and cancellation of an already-sent turn survive a component switch.
      const registration = opts.backendIdentity?.(session.kind);
      try {
        await session._ensureBridge?.();
        if (session.backendUnavailable && rest !== '/cancel') throw new BackendUnavailable(session.backendUnavailable);
      } catch (err) {
        if (!(err instanceof BackendUnavailable)) console.error(`[hub] ensure bridge failed for ${id}:`, err);
        res.writeHead(err instanceof BackendUnavailable ? 503 : 500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : "session bridge unavailable" }));
        return;
      }

      if (req.method === 'POST' && (rest === '/backend' || rest === '/antigravity')) {
        const kind = rest === '/antigravity' ? 'antigravity' : JSON.parse(await readBody(req))?.kind;
        return switchConversationBackend(res, session, sessions, opts, kind, () =>
          projects.list().some(project => project.sessionIds.includes(id)) ||
          conversationEntries.list().some(entry => entry.sessionId === id));
      }
      if (req.method === "GET" && rest === "/queue") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(session.bridge.withdrawQueued ? [...(session.queuedItems?.values() ?? [])] : [])); return;
      }
      if (req.method === "POST" && rest === "/queue/update") {
        let input;
        try { input = JSON.parse(await readBody(req)); } catch { res.writeHead(400); res.end("Invalid request"); return; }
        if (typeof input?.id !== "string" || typeof input?.requestId !== "string" || !/^[a-zA-Z0-9-]{16,80}$/.test(input.requestId)
          || !Number.isSafeInteger(input.revision) || input.revision < 0
          || !["edit", "promote"].includes(input.action)
          || (input.action === "edit" && (typeof input.query !== "string" || input.query.length > 1000000))) {
          res.writeHead(400); res.end("Invalid queue update"); return;
        }
        const fingerprint = JSON.stringify([input.id, input.revision, input.action, input.action === "edit" ? input.query : null]);
        const previous = session.queueMutations?.get(input.requestId);
        if (previous) {
          if (previous.fingerprint !== fingerprint) { res.writeHead(409); res.end("Request ID reused"); return; }
          res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(previous.item)); return;
        }
        const item = session.queuedItems?.get(input.id);
        if (!item || session._closed || session._closing || (item.revision ?? 0) !== input.revision) {
          res.writeHead(409); res.end("Message changed or is no longer queued"); return;
        }
        if (input.action === "edit" && !input.query.trim() && !item.images?.length) { res.writeHead(400); res.end("Empty message"); return; }
        // A separate collaboration task cannot become part of another task's
        // turn: its own delivery/result receipt would lose its execution boundary.
        if (input.action === "promote" && session.collaboration?.queuedTask(session.id, item.id, item.query)) {
          res.writeHead(409); res.end("Independent collaboration tasks must remain queued; use a task supplement for corrections"); return;
        }
        // No await between checking the revision and applying the bridge mutation.
        const delivery = session.bridge.updateQueued?.(item.id, input.action === "edit" ? input.query : undefined, input.action === "promote");
        if (!delivery) { res.writeHead(409); res.end("Message is being processed or cannot be updated"); return; }
        if (input.action === "edit") item.query = input.query;
        item.delivery = delivery; item.revision = (item.revision ?? 0) + 1;
        const result = { ...item };
        const receipts = session.queueMutations ??= new Map();
        receipts.set(input.requestId, { fingerprint, item: result });
        if (receipts.size > 128) receipts.delete(receipts.keys().next().value!);
        pushFrame(session, "agent:queue-updated", sseFrame({ source: id, ts: Date.now(), name: "agent:queue-updated" }, { ...result, queueId: item.id }));
        session._onHostChange?.("queue-updated");
        res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(result)); return;
      }
      if (req.method === "POST" && rest === "/queue/withdraw") {
        let input;
        try { input = JSON.parse(await readBody(req)); } catch { res.writeHead(400); res.end("Invalid request"); return; }
        if (typeof input?.requestId !== "string" || !/^[a-zA-Z0-9-]{16,80}$/.test(input.requestId)) { res.writeHead(400); res.end("Invalid request ID"); return; }
        const previous = session.withdrawnItems?.get(input.requestId);
        if (previous) {
          // Legacy clients omit revision. An explicit revision must match
          // the withdrawn item on retries just as it must on the first call.
          if (previous.id !== input.id || (input.revision !== undefined && input.revision !== (previous.revision ?? 0))) {
            res.writeHead(409); res.end('Withdrawal request target changed'); return;
          }
          res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(previous)); return;
        }
        const item = typeof input?.id === "string" ? session.queuedItems?.get(input.id) : undefined;
        // No await between lookup and removal: dequeue and withdrawal cannot both win.
        if (item && input.revision !== undefined && input.revision !== (item.revision ?? 0)) {
          res.writeHead(409); res.end('Queued message changed'); return;
        }
        if (!item || session._closed || session._closing || !session.bridge.withdrawQueued?.(item.id)) {
          res.writeHead(409); res.end("Message is no longer queued"); return;
        }
        session.queuedItems?.delete(item.id);
        session._onHostChange?.("queue-withdrawn");
        const receipts = session.withdrawnItems ??= new Map();
        receipts.set(input.requestId, item);
        if (receipts.size > 128) receipts.delete(receipts.keys().next().value!);
        res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(item)); return;
      }
      if (req.method === "POST" && rest === "/submit") return submit(req, res, session, () => {
        if (session.backendUnavailable || opts.backendIdentity?.(session.kind) !== registration || lifecycle.signal.aborted) throw new BackendUnavailable('Conversation backend changed. Submit a new request.');
      }, opts.selfDebug?.local(req, id));
      if (req.method === 'POST' && rest === '/native-tasks') {
        const raw = await readBody(req);
        const tasks = session.bridge.nativeTasks;
        if (!tasks || session._closed || session._hostOperation) { res.writeHead(409); res.end('Task session unavailable'); return; }
        try {
          const body = JSON.parse(raw);
          if (typeof body?.args !== 'string' || body.args.length > 8192) throw Error('Invalid task command');
          const args = body.args.trim();
          if (args && args !== 'list' && body.epoch !== tasks.epoch) {
            res.writeHead(409); res.end('Refresh /tasks first.'); return;
          }
          const message = tasks.command(args);
          res.writeHead(200, {'Content-Type':'application/json', 'Cache-Control':'no-store'});
          res.end(JSON.stringify({message, epoch: tasks.epoch, tasks: tasks.list()}));
        } catch (error) { res.writeHead(400); res.end(error instanceof Error ? error.message : 'Invalid task command'); }
        return;
      }
      if (req.method === "POST" && rest === "/command") return execCommand(req, res, session);
      if (req.method === "GET" && rest === "/thinking") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(session.bridge.getThinking?.() ?? { model: session.model, provider: session.provider, level: "default", levels: [], supported: false }));
        return;
      }
      if (req.method === "POST" && rest === "/thinking") return setThinking(req, res, session);
      if (req.method === "POST" && rest === "/generate-title") return generateTitle(req, res, session);
      if (req.method === "GET" && rest.startsWith("/autocomplete")) {
        const q = url.split("?")[1] ?? "";
        const params = new URLSearchParams(q);
        return autocomplete(res, session, params.get("buffer") ?? "");
      }
      if (req.method === "POST" && rest === "/cancel") {
        try { extensionMessages.stopTarget(session.id); } catch (e) { console.error("[hub] message authorization persistence failed", e); }
        const turn = directTurns.get(session);
        const wasProcessing = !!turn || (session.bridge.isProcessing?.() ?? false);
        // A bridge may reject rather than emit a cancellation event. Bind the
        // user's stop to this submission, not to later turns in the session.
        requestTurnStop(session, turn);
        // An idle/restored bridge may have no terminal event for a dangling
        // reply. Use the ordinary boundary, without replaying an existing stop.
        if (!wasProcessing && (!session._cancelled || session.isProcessing || session.segmentText)) {
          routeEvent(session, { name: "agent:cancelled", payload: {} });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "POST" && rest === "/context/rewind-to-turn") return rewindToTurn(req, res, session);
      if (req.method === "PUT" && rest === "/model") return setModelEndpoint(req, res, session);
      if (req.method === "PUT" && rest === "/cwd") return setCwdEndpoint(req, res, session);

      const file = rest === "/" || rest === "/index.html" ? "/index.html" : rest;
      return serveStatic(req, res, opts.webRoot, file);
    }

    if (url === "/") {
      // The root is also the explicitly empty workspace after the last tab
      // closes. Let the client restore its own tabs instead of redirecting
      // every browser/window to the first backend session.
      return serveStatic(req, res, opts.webRoot, "/index.html");
    }

    return serveStatic(req, res, opts.webRoot, url.split("?")[0]!);
  };
  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      console.error("[hub] request failed:", err);
      if (res.writableEnded) return;
      if (res.headersSent) { res.end(); return; }
      res.writeHead(err instanceof TypeError || err instanceof URIError || err instanceof SyntaxError ? 400 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "request failed" }));
    });
  });
  const httpSockets = new Set<Socket>();
  _hubHttpSockets.set(server, httpSockets);
  server.on("connection", socket => {
    httpSockets.add(socket);
    socket.once("close", () => httpSockets.delete(socket));
  });

  // Restore persisted sessions before starting the HTTP server so that
  // the first /sessions request already sees the full list.
  let stopping = false;
  let shutdownTask: Promise<void> | undefined;
  const restoring = restoreSessions(sessions, opts).catch((err) => {
    console.error("[hub] session restore error:", err);
  }).then(async () => {
    if (pendingLegacyMobile) legacyMobile = await pendingLegacyMobile;
    if (stopping) return;
    server.listen(opts.port, opts.host, () => {
      const address = server.address();
      if (address && typeof address !== "string") { sharing.start(address.port); legacyMobile?.start(address.port); }
      extensionMessages.start();
      void extensions.start().then(() => extensionSnapshot(), error => {
        extensionSnapshot(); console.error("[hub] extension startup failed:", error);
      });
      const port = address && typeof address !== 'string' ? address.port : opts.port;
      console.error(`alpha listening on http://${opts.host}:${port}/`);
    });
  });

  return {
    server,
    resumeDebug: debug?.resume,
    remoteStatus: () => sharing.desktopStatus(legacyMobile?.status()),
    remoteSettingsTarget: () => {
      const { target } = sharing.desktopStatus(legacyMobile?.status());
      if (!target) return pendingLegacyMobile ? { feature: legacyMobileFeature.id } : undefined;
      const { plugin } = target;
      let { resource } = target;
      try {
        if (!resource) {
          const ui = localPlugins().find(entry => entry.id === plugin)?.manifest?.ui;
          const declared = ui?.panels.flatMap(panel => panel.components.flatMap(item => item.type === 'resource' ? [item.id] : [])) ?? [];
          if (declared.length === 1) resource = declared[0];
        }
        if (resource && interactions.reveal(plugin, resource)) return { plugin, resource };
      } catch {
        console.warn('[hub] Could not reveal the remote settings resource.');
      }
      return { feature: 'plugin-' + plugin };
    },
    // Native desktop API only: never expose host paths through HTTP or RPC.
    resolveArtifact: async (id, requested) => {
      const session = sessions.get(id);
      if (stopping || !session || session._closing || session._closed) throw Error('Conversation unavailable');
      const cwd = session.cwd;
      const opened = await openArtifact(cwd, requested);
      try {
        if (stopping || sessions.get(id) !== session || session._closing || session._closed || session.cwd !== cwd) throw Error('Conversation changed');
        return opened.resolved;
      } finally { await opened.file.close(); }
    },
    shutdown: () => {
      stopping = true;
      extensionMessages.prepareShutdown();
      lifecycle.abort();
      return shutdownTask ??= Promise.allSettled([Promise.resolve().then(() => extensionMessages.close()), restoring, extensions.close(), pluginInstaller.close(), featureServices.skills.close(), featureServices.balance.close()])
        .then(async results => {
          // A broken optional extension must never skip durable core shutdown.
          const sessionFailures = await shutdownHub(server, sessions, async () => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              if (!pendingHistoryOperations.size) return;
              const timeout = new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                  const error = Error("Timed out waiting for detached session history");
                  historyShutdown.abort(error);
                  reject(error);
                }, DETACHED_HISTORY_SHUTDOWN_TIMEOUT_MS);
              });
              while (pendingHistoryOperations.size) await Promise.race([Promise.allSettled(pendingHistoryOperations), timeout]);
            } finally {
              clearTimeout(timer);
              // A journal append and its rollback are already using the file.
              // Finish them before shutdown can hand the directory to another host.
              while (pendingHistoryWrites.size) await Promise.allSettled(pendingHistoryWrites);
            }
          }, opts.confirmReplayRetry);
          for (const id of historiesRequiringRecovery) {
            if (_deletedIds.has(id)) continue;
            const message = "Session history requires recovery: " + id;
            if (!sessionFailures.some(error => error instanceof Error && error.message === message))
              sessionFailures.push(Error(message));
          }
          for (const [id, cause] of incompleteHistoryCaptures) {
            if (!_deletedIds.has(id)) sessionFailures.push(Error("Session history capture did not finish: " + id, { cause }));
          }
          const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
          if (failures.length) throw new AggregateError([...failures.map(result => result.reason), ...sessionFailures], 'Application extension cleanup failed');
          if (sessionFailures.length) throw new AggregateError(sessionFailures, 'Core session cleanup failed');
        }).finally(() => { hostEvents.close(); featureServicesBySessions.delete(sessions); })
        .then(() => extensionMessages.finishShutdown());
    },
  };
}

// Compatibility adapters for existing internal callers; application routes use
// their own service instances below, never a process-wide feature cache.
const featureServicesBySessions = new WeakMap<Map<string, Session>, FeatureServices>();
let compatibilityFeatures: FeatureServices | undefined;
function createFeatureServices(events?: HostEvents, signal?: AbortSignal, desktop?: DesktopIntegrations, sessions?: Map<string, Session>): FeatureServices {
  return {
    balance: createProviderBalanceService({
      codexLogin: id => {
        if (id === undefined) return codexLogin();
        const session = sessions?.get(id);
        if (!session) return null;
        const profile = session.bridge?.getRestoreState?.()?.codexProfile ?? session.backendState?.codexProfile;
        const login = codexLogin(typeof profile === 'string' ? profile : undefined);
        if (login && session.bridge?.matchesCodexAccount?.(login.accountId) === false) return null;
        return login;
      },
      localQuota: desktop?.readQuota, resolveApiKey: provider => resolveApiKey(provider), resolveProvider: provider => resolveProvider(provider),
    }),
    skills: createSkillsMarketplaceService({ settingsPath, getSettings: () => getSettings(), readBody: req => readBodyWithSignal(req, readBody, signal), invalidateGlobalSkillsCache,
      onChanged: () => events?.publish('extensions', 'skills-marketplace') }),
  };
}
function featuresFor(sessions?: Map<string, Session>): FeatureServices {
  return (sessions ? featureServicesBySessions.get(sessions) : undefined) ?? (compatibilityFeatures ??= createFeatureServices());
}
function invalidateBalanceCache(sessions?: Map<string, Session>): void { featuresFor(sessions).balance.invalidate(); }

// ── Models ──────────────────────────────────────────────────────────

// Server-side cache: when OpenRouter async model fetch completes,
// the cached result is served immediately, skipping any wait.
let _serverModelCache: {
  providers: Array<{ name: string; defaultModel?: string; models: Array<{ id: string; modalities?: string[] }> }>;
  ts: number;
} | null = null;
const SERVER_MODEL_CACHE_TTL = 30_000; // 30 seconds
let _serverModelGeneration = 0;
let _codexModelStatus = "";
let _modelIntegrationRevision = 0;

function scheduleOpenRouterRefresh(sessions: Map<string, Session>): void {
  const generation = _serverModelGeneration;
  // Fire-and-forget: after async fetch completes, recompute and cache.
  (async () => {
    await new Promise((r) => setTimeout(r, 3000));
    if (generation !== _serverModelGeneration) return;
    for (const s of sessions.values()) {
      if (s.kind !== "agent" || !s.bridge?.getModels) continue;
      try {
        const { models } = await s.bridge.getModels({ cachedLocal: true });
        if (generation !== _serverModelGeneration) return;
        const orModels = models.filter((m) => m.provider === "openrouter");
        if (orModels.length <= 1) continue;
        invalidateServerModelCache();
        break;
      } catch { continue; }
    }
  })().catch(() => {});
}

function invalidateServerModelCache(): void {
  _serverModelGeneration++;
  _serverModelCache = null;
}

async function getModels(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessions: Map<string, Session>,
): Promise<void> {
  const raw = req.url!.split("/api/models")[1] ?? "";
  const single = raw.startsWith("/") ? raw.slice(1).split("?")[0] : "";
  // The picker can paint cached models immediately, then fetch the CLI list
  // separately. An explicit provider query always waits for its own catalog.
  if (single || req.headers?.prefer !== 'respond-async') await refreshLocalModels(single, raw.endsWith('?refresh=1'));
  const status = codexCatalogVersion();
  const integrationRevision = integrationAvailabilityRevision();
  if (status !== _codexModelStatus || integrationRevision !== _modelIntegrationRevision) {
    _codexModelStatus = status;
    _modelIntegrationRevision = integrationRevision;
    invalidateModelProviders();
    invalidateServerModelCache();
  }
  const generation = _serverModelGeneration;

  // Serve from server-side cache if fresh and this is the full list request.
  // Single-provider requests have a different response shape and must not be
  // served from the full-list cache.
  if (!single && _serverModelCache && Date.now() - _serverModelCache.ts < SERVER_MODEL_CACHE_TTL) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ..._serverModelCache, localModelsRefreshAt: localModelsRefreshAt() }));
    return;
  }

  try {
    // Bridge models are authoritative — collect them first, then
    // fill in settings-based models only for providers the bridge
    // didn't cover.
    const bridgeModels = new Map<string, { defaultModel?: string; models: Set<string> }>();
    const modelModalities = new Map<string, string[] | undefined>();
    const modelThinking = new Map<string, string[]>();

    for (const s of sessions.values()) {
      if (s.kind !== "agent" || !s.bridge || !s.bridge.getModels) continue;
      try {
        const { models } = await s.bridge.getModels({ cachedLocal: true });
        for (const { model, provider, modalities, thinkingLevels } of models) {
          // Local catalogs are shared across sessions; a kernel can still have
          // the previous snapshot until its next local command.
          if (!provider || !model || localProvider(provider) || !allowsProvider(provider)) continue;
          let entry = bridgeModels.get(provider);
          if (!entry) {
            entry = { defaultModel: model, models: new Set() };
            bridgeModels.set(provider, entry);
          }
          entry.models.add(model);
          if (modalities) modelModalities.set(`${provider}:${model}`, modalities);
          if (thinkingLevels) modelThinking.set(`${provider}:${model}`, thinkingLevels);
        }
      } catch {
        continue;
      }
    }

    // Do not return or cache a catalog read before the latest invalidation.
    if (generation !== _serverModelGeneration || integrationRevision !== integrationAvailabilityRevision()) return getModels(req, res, sessions);

    const byName = new Map(bridgeModels);
    const settingsProviders = new Set([...listAllProviders().map(({ id }) => id), ...integrationProviders().map(({id}) => id)]);
    for (const id of settingsProviders) {
      if (!allowsProvider(id)) continue;
      const bridged = bridgeModels.get(id);
      if (bridged) {
        byName.set(id, bridged);
        continue;
      }
      const plugin = optionalProvider(id);
      if (plugin?.transport === 'acp') {
        for (const model of plugin.models) modelModalities.set(`${id}:${model.id}`, model.modalities);
        byName.set(id, { defaultModel: plugin.defaultModel, models: new Set(plugin.models.map(m => m.id)) });
        continue;
      }
      const resolved = resolveProvider(id);
      const defaults = plugin?.models ?? (id === 'deepseek' ? DEEPSEEK_MODELS : id === 'anthropic'
        ? anthropicModels().map(id => ({id, modalities:['text','image']})) : []);
      const models = resolved?.modelsExplicit && resolved.models.length
        ? resolved.models
        : defaults.length ? defaults.map(m => m.id) : resolved?.models ?? [];
      const set = new Set<string>(models);
      if (resolved?.defaultModel) set.add(resolved.defaultModel);
      for (const model of set) {
        const capabilities = resolved?.modelCapabilities?.get(model);
        const modalities = capabilities?.modalities ?? defaults.find(entry => entry.id === model)?.modalities;
        if (modalities) modelModalities.set(`${id}:${model}`, modalities);
      }
      byName.set(id, { defaultModel: resolved?.defaultModel ?? (defaults.length ? models[0] : undefined), models: set });
    }

    // OpenRouter fetches its catalog asynchronously after registration.
    // If only the default model is present, return what we have now and
    // schedule an async refresh so the next request gets the full list.
    // A short-lived server-side cache avoids blocking the UI on every open.
    const orEntry = byName.get("openrouter");
    if (orEntry && orEntry.models.size <= 1) {
      scheduleOpenRouterRefresh(sessions);
    }

    if (single) {
      const entry = byName.get(single);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `unknown provider: ${single}` }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        provider: single,
        defaultModel: entry.defaultModel,
        models: [...entry.models].map((id) => ({
	        id,
	        modalities: modelModalities.get(`${single}:${id}`),
            thinkingLevels: modelThinking.get(`${single}:${id}`) ?? reasoningProfile({ id, provider: single })?.levels ?? []
	      })),
      }));
      return;
    }

    const providers = [...byName].map(([name, entry]) => ({
      name,
      defaultModel: entry.defaultModel,
      ...(optionalProvider(name)?.unavailable ? { unavailable: true, unavailableCode: optionalProvider(name)?.unavailableCode,
        cachedModelIds: optionalProvider(name)?.cachedModelIds } : {}),
      models: [...entry.models].map((id) => ({
	        id,
	        modalities: modelModalities.get(`${name}:${id}`),
            thinkingLevels: modelThinking.get(`${name}:${id}`) ?? reasoningProfile({ id, provider: name })?.levels ?? []
	      })),
    }));
    res.writeHead(200, { "Content-Type": "application/json" });
    const body = { providers, localModelsRefreshAt: localModelsRefreshAt() };
    // Only cache when OpenRouter entries are complete (>1 model) or absent,
    // otherwise the incomplete result would block the async refresh.
    const orProv = (body.providers as Array<{ name: string; models: Array<unknown> }>).find((p) => p.name === "openrouter");
    if (!orProv || orProv.models.length > 1) {
      _serverModelCache = { ...body, ts: Date.now() };
    }
    res.end(JSON.stringify(body));
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
}

// ── Version ──────────────────────────────────────────────────────────

function getVersion(res: http.ServerResponse): void {
  const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  fs.readFile(pkgPath, "utf-8", (err, raw) => {
    let version = "0.0.0";
    if (!err) {
      try {
        const pkg = JSON.parse(raw);
        version = pkg.version || version;
      } catch { /* ignore */ }
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ version }));
  });
}

// ── Config management ────────────────────────────────────────────────

function settingsPath(): string {
  const home = process.env.AGENT_SH_HOME
    ? path.resolve(process.env.AGENT_SH_HOME)
    : path.join(os.homedir(), ".alpha");
  return path.join(home, "settings.json");
}

function getConfig(res: http.ServerResponse): void {
  const fp = settingsPath();
  fs.readFile(fp, "utf-8", (err, raw) => {
    // Keep all kernel credential sources and the keyless OpenAI-compatible
    // endpoint, but only count credentials for providers available at launch.
    // Default to true on failure to avoid a spurious onboarding hint.
    let anyConfigured = true;
    try {
      anyConfigured = !!process.env.OPENAI_BASE_URL
        || listAllProviders().some(({ id }) => allowsProvider(id) && !!resolveApiKey(id).key)
        || codexStatus().configured;
    } catch { /* keep true */ }
    if (err) {
      // Only a missing file is an empty initial configuration. Read failures
      // must not let the editor replace existing settings with defaults.
      const missing = err.code === "ENOENT";
      if (missing) res.setHeader("X-asHub-Provider-Revision", rememberEditor({}));
      res.writeHead(missing ? 200 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify(missing ? { anyProviderConfigured: anyConfigured } : { error: "Failed to read settings" }));
      return;
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid settings object");
      parsed.anyProviderConfigured = anyConfigured;
      for (const key of retiredSettings) delete parsed[key];
      // Never send real API keys to the renderer — mask them; the editor
      // round-trips the masked value and updateConfig restores the originals.
      res.setHeader("X-asHub-Provider-Revision", rememberEditor(parsed));
      maskApiKeys(parsed);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(parsed));
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid settings file" }));
    }
  });
}

/**
 * On-demand reveal of a single provider's API key.  GET /api/config masks
 * keys by design, so the "show API key" button fetches the real value here
 * only when the user explicitly asks to see it.
 */
function getApiKey(req: http.IncomingMessage, res: http.ServerResponse): void {
  let provider = "";
  try {
    provider = (new URL(req.url ?? "", "http://localhost")).searchParams.get("provider") ?? "";
  } catch { /* ignore */ }
  if (!provider) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "missing provider" }));
    return;
  }
  const fp = settingsPath();
  fs.readFile(fp, "utf-8", (err, raw) => {
    if (err) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ apiKey: "" }));
      return;
    }
    try {
      const parsed = JSON.parse(raw) as { providers?: Record<string, { apiKey?: unknown }> };
      const pk = parsed?.providers?.[provider]?.apiKey;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ apiKey: typeof pk === "string" ? pk : "" }));
    } catch {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ apiKey: "" }));
    }
  });
}

async function updateConfig(req: http.IncomingMessage, res: http.ServerResponse, sessions: Map<string, Session>): Promise<void> {
  const body = await readBody(req);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      res.statusCode = 400;
      res.end("invalid JSON object");
      return;
    }
  } catch {
    res.statusCode = 400;
    res.end("invalid JSON");
    return;
  }
  const validationError = settingsValidationError(parsed);
  if (validationError) { res.writeHead(400); res.end(validationError); return; }
  const fp = settingsPath();
  try {
    delete parsed.anyProviderConfigured;
    updateSettingsFile(fp, (old) => {
      for (const key of independentlySavedSettings) {
        if (old[key] !== undefined) parsed[key] = old[key];
        else delete parsed[key];
      }
      const expected = req.headers["x-ashub-provider-revision"];
      unmaskApiKeys(parsed, old, expected !== undefined);
      if (expected !== undefined) checkEditorWrite(String(expected), old, parsed);
      return parsed;
    });
  } catch (err) {
    if (err instanceof ProviderConfigConflict) {
      res.writeHead(409);
      res.end(err.message);
      return;
    }
    res.statusCode = 500;
    res.end(`write failed: ${err instanceof Error ? err.message : err}`);
    return;
  }
  await reloadConfig(res, sessions, true);
}

// Auto-approve setting (stored as a key in settings.json)

function getAutoApprove(res: http.ServerResponse): void {
  fs.readFile(settingsPath(), "utf-8", (err, raw) => {
    let data;
    try { data = err?.code === 'ENOENT' ? {} : JSON.parse(raw); } catch {}
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      res.writeHead(500); res.end('Cannot read permission settings'); return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ autoApprove: data[AUTO_APPROVE_KEY] === true, scope: data[AUTO_APPROVE_SCOPE] === 'all' ? 'all' : 'files' }));
  });
}

function syncAutoApprove(bridge: Bridge): void {
  if (!bridge.setAutoApprove) return;
  // Synchronous read + apply: no settings update can interleave before publish.
  let enabled = false, scope: 'files' | 'all' = 'files';
  try {
    const data = JSON.parse(fs.readFileSync(settingsPath(), "utf-8"));
    enabled = data[AUTO_APPROVE_KEY] === true;
    if (data[AUTO_APPROVE_SCOPE] === 'all') scope = 'all';
  } catch {}
  bridge.setAutoApprove(enabled, scope);
}

async function setAutoApprove(req: http.IncomingMessage, res: http.ServerResponse, sessions: Map<string, Session>): Promise<void> {
  const body = await readBody(req);
  let parsed: { autoApprove?: boolean; scope?: 'files' | 'all' };
  try { parsed = JSON.parse(body); } catch {
    res.statusCode = 400; res.end("invalid JSON"); return;
  }
  if (!parsed || typeof parsed.autoApprove !== "boolean") {
    res.writeHead(400); res.end("autoApprove must be a boolean"); return;
  }
  if (parsed.scope !== undefined && parsed.scope !== 'files' && parsed.scope !== 'all') {
    res.writeHead(400); res.end('Invalid auto-approve scope'); return;
  }
  // Older clients granted files only. Require explicit opt-in for every wider scope.
  const scope = parsed.autoApprove && parsed.scope === 'all' ? 'all' : 'files';
  const fp = settingsPath();
  try {
    updateSettingsFile(fp, data => ({ ...data, [AUTO_APPROVE_KEY]: parsed.autoApprove, [AUTO_APPROVE_SCOPE]: scope }));
    for (const s of sessions.values()) {
      s.bridge?.setAutoApprove?.(parsed.autoApprove, scope);
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, autoApprove: parsed.autoApprove, scope }));
  } catch (err) {
    res.statusCode = 500;
    res.end(`write failed: ${err instanceof Error ? err.message : err}`);
  }
}

// Read once so the credential cache gets exactly the snapshot we validated.
function readCredentialSnapshot(): Record<string, string> {
  let raw: string;
  try {
    raw = fs.readFileSync(KEYS_PATH, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const keys = JSON.parse(raw);
  if (!keys || typeof keys !== "object" || Array.isArray(keys) || !Object.values(keys).every(key => typeof key === "string")) {
    throw new SyntaxError("Invalid keys.json");
  }
  return keys;
}

async function reloadConfig(res: http.ServerResponse, sessions: Map<string, Session>, saved = false): Promise<void> {
  // PUT already validated its input. For external edits, check the file before
  // clearing live state: the kernel silently treats a JSON read failure as defaults.
  if (!saved) {
    try {
      const raw = fs.readFileSync(settingsPath(), "utf8");
      const invalid = settingsValidationError(JSON.parse(raw));
      if (invalid) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: invalid }));
        return;
      }
    } catch (error) {
      // An absent settings file is a valid first-run/default profile.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        const malformed = error instanceof SyntaxError;
        res.writeHead(malformed ? 400 : 500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: malformed ? "Invalid settings JSON" : "Failed to read settings" }));
        return;
      }
    }
  }
  let keys: Record<string, string>;
  try {
    keys = readCredentialSnapshot();
  } catch (error) {
    const malformed = error instanceof SyntaxError;
    const reason = malformed ? "Invalid keys.json" : "Failed to read keys.json";
    res.writeHead(malformed ? 400 : 500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: saved ? "Settings saved. " + reason : reason }));
    return;
  }
  invalidateSkillCaches(sessions);
  invalidateBalanceCache(sessions);
  invalidateServerModelCache();
  try {
    const { reloadSettings } = await import("agent-sh/settings");
    await reloadSettings();
    reloadKeysFile(keys);
    invalidateModelProviders();
    const refreshed = await Promise.allSettled(Array.from(sessions.values(),
      async session => session.bridge?.reloadProviders?.()));
    sessionServices.get(sessions)?.events.publish('configuration');
    if (refreshed.some(result => result.status === 'rejected')) throw new Error('Session provider refresh failed');
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  } catch {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: saved
      ? "Settings saved, but live configuration refresh failed."
      : "Live configuration refresh failed." }));
  } finally {
    // Also discard reads started while provider reload was in progress.
    invalidateBalanceCache(sessions);
    invalidateServerModelCache();
  }
}

// ── Session management ──────────────────────────────────────────────

const sessionLifecycle = new SessionLifecycle({
  persistence: {
    directory: SESSIONS_DIR,
    metadataPath: sessionMetaPath,
    saveMetadata: session => saveSessionMeta(session),
    deleteFiles: id => deleteSessionFiles(id),
    persistReplay: (id, frames) => persistReplayFile(id, frames),
    claimReplay: session => { _replayOwners.set(session.id, session); _replayWriters.delete(session.id); },
    async settleFailedInitialization(id) {
      const timer = _metaTimers.get(id);
      if (timer) clearTimeout(timer);
      _metaTimers.delete(id);
      const buf = _writeBufs.get(id);
      if (buf?.timer) clearTimeout(buf.timer);
      _writeBufs.delete(id);
      await Promise.allSettled([_writeLocks.get(id), _metaLocks.get(id)].filter(Boolean));
      _replayOwners.delete(id);
    },
    migrateLegacy: () => migrateLegacySessions(),
    loadFrameSequence: () => loadFrameSeq(),
    loadPersisted: () => loadPersistedSessions(),
    async loadArchived() {
      const records = await loadArchivedSessions().catch(error => {
        // Cold startup can tolerate one transient read failure, but never
        // substitute an empty index and accidentally revive archived sessions.
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EIO' || code === 'EAGAIN' || code === 'EBUSY') return loadArchivedSessions();
        throw error;
      });
      return new Map([...records].map(([id, value]) => [id, archiveRecord(value).archivedAt]));
    },
    advanceFrameSequence(value, dirty) {
      if (value > frameSeq) { frameSeq = value; if (dirty) _frameSeqDirty = true; }
    },
  },
  history: {
    Store: SessionStore, createCompactionStrategy,
    createCapture(session, bridge) {
      return createCapture(bridge, () => session.store ?? null, {
        onWarn: msg => console.error(`[hub] ${session.id}: ${msg}`),
        onFlushResult: session._historyWriterLifecycle?.onCaptureResult,
        shutdownSignal: session._historyWriterLifecycle?.shutdownSignal,
        beforeSnapshot() {
          const through = session.lastFrameSeq;
          return ids => {
            if (session.bridge === bridge) tagLastQueryFrame(session, { through, ids });
          };
        },
      });
    },
    withContextLock, publishCompaction, synthesizeBranchFrames,
    migrateLegacyQueryTags, tagLastQueryFrame,
  },
  events: { routeEvent, pushFrame, sseFrame, isDroppedRestoreFrame, parseFrameName, replayFrameId },
  configuration: { syncAutoApprove, writeNetworkPolicy },
  runtime: {
    trackInitialization(sessions, pending) {
      let entries = _initializing.get(sessions);
      if (!entries) { entries = new Set(); _initializing.set(sessions, entries); }
      entries.add(pending);
      return () => { entries.delete(pending); };
    },
    stopIdleWatchdog, releaseClosedReplay,
  },
});

/** Compatibility entry points; state machines live in independently composed services. */
async function createSession(
  sessions: Map<string, Session>, opts: HubOpts & { beforeRestorePublication?: () => Promise<void> }, cwd: string,
  existing?: RestoredSession, spawnKind: SessionKind = "agent",
  setup?: { instanceId?: string; instructions?: string; model?: string; provider?: string; proxyEnabled?: boolean | null },
): Promise<Session> {
  return sessionLifecycle.create(sessions, opts, cwd, existing, spawnKind, setup);
}
async function restoreSessions(sessions: Map<string, Session>, opts: HubOpts): Promise<void> {
  return sessionLifecycle.restore(sessions, opts);
}

// ── Idle watchdog ─────────────────────────────────────────────────────
// Force-cancels the agent when no activity (chunks, tool events) is seen for
// the idle window: 3 min base, 10 min while tools are running, extended while
// the bridge still reports processing, with a 30 min hard cap.  See submit()
// for the full rationale.  Shared by submit()'s direct path and by queued
// turns, which only start running on agent:queued-submit — long after
// submit()'s own watchdog has been cleaned up.
//
// The token keeps timer management safe across overlapping turns: restarting
// is idempotent (timers never stack), and a stale stop(token) from a finished
// turn can't kill a newer turn's watchdog.
let idleWatchdogSeq = 0;
type DirectTurn = { stopRequested: boolean; cancellationSent: boolean; taskId?: string; workflowDelivery?: string;
  debug?: DebugTurn & { queryFrame: number; savedUser?: string } };
const directTurns = new WeakMap<Session, DirectTurn>();
const usageQueues = new WeakMap<Session, string>();

// Assignment context requires an exact host turn/queue binding, never the
// transcript's legacy query-text fallback.
function turnBinding(session: Session) {
  const store = session.collaboration;
  const taskId = store?.activeTaskId(session.id);
  if (!store || !taskId || !session.isProcessing) return;
  const task = store.get(taskId);
  if (!task.projectId || task.recipientId !== session.id) return;
  if (task.queueId ? session._queuedWdToken === undefined || usageQueues.get(session) !== task.queueId
                   : directTurns.get(session)?.taskId !== taskId) return;
  return { taskId, projectId: task.projectId };
}

/** The native cancel boundary can discard the entire queue. Never use it
 * from a workflow-specific stop if other submissions could be affected. */
function stopBoundTurn(session: Session, turn?: DirectTurn): boolean {
  if (session._closed || session._closing || !session.isProcessing || session.queuedItems?.size ||
      (turn && directTurns.get(session)!==turn) || !session.bridge?.cancel) return false;
  return requestTurnStop(session, turn);
}

// Queued turns have no outstanding submit promise. Their watchdog token
// bounds the stop barrier until the bridge acknowledges or times out.
const stoppingQueued = new WeakSet<Session>();
function requestTurnStop(session: Session, turn?: DirectTurn): boolean {
  if (turn?.stopRequested || turn?.cancellationSent || stoppingQueued.has(session)) return true;
  if (turn) turn.stopRequested = true;
  else if (session._queuedWdToken !== undefined) stoppingQueued.add(session);
  try { session.bridge?.cancel?.(); return true; }
  catch (error) {
    if (turn) turn.stopRequested = false;
    stoppingQueued.delete(session);
    console.error('[hub] cancel:', error);
    return false;
  }
}

function startIdleWatchdog(session: Session, onStuck: (err: Error) => void): number {
  stopIdleWatchdog(session);
  const token = ++idleWatchdogSeq;
  session._idleToken = token;
  session.lastActivity = Date.now();
  session._idleSince = 0;

  const checkIdle = () => {
    if (session._idleToken !== token) return; // stopped or superseded
    const elapsed = Date.now() - session.lastActivity;
    const windowMs = (session.toolsRunning > 0 ? 10 : 3) * 60 * 1000;
    if (elapsed >= windowMs) {
      const idleSince = session._idleSince || Date.now();
      session._idleSince = idleSince;
      // Double-check: if the bridge still reports it's processing, extend
      // the window instead of declaring it stuck.  This is a last-resort
      // safety net that doesn't depend on accurate toolsRunning tracking.
      if (session.bridge.isProcessing?.()) {
        // Hard cap: force-cancel after 30 minutes of total idle time even
        // when the bridge still claims to be processing.  This prevents
        // indefinite hangs from stuck API calls.
        if (Date.now() - idleSince >= 30 * 60 * 1000) {
          session._idleToken = undefined;
          try { session.bridge?.cancel?.(); } catch {}
          onStuck(new Error("Request timed out after 30 minutes of inactivity — the agent may be stuck on an unresponsive API."));
          return;
        }
        session._idleTimer = setTimeout(checkIdle, 2 * 60 * 1000);
        return;
      }
      session._idleToken = undefined;
      try { session.bridge?.cancel?.(); } catch {}
      onStuck(new Error("Request timed out — the agent may be stuck."));
    } else {
      session._idleSince = 0; // activity resumed within the window, reset idle tracking
      session._idleTimer = setTimeout(checkIdle, windowMs - elapsed + 500);
    }
  };
  // Base the initial check interval on whether tools are already running.
  session._idleTimer = setTimeout(checkIdle, (session.toolsRunning > 0 ? 10 : 3) * 60 * 1000);
  return token;
}

function stopIdleWatchdog(session: Session, token?: number): void {
  // A token mismatch means a newer turn already replaced the watchdog —
  // leave it running.
  if (token !== undefined && session._idleToken !== token) return;
  if (session._idleTimer !== undefined) { clearTimeout(session._idleTimer); session._idleTimer = undefined; }
  session._idleToken = undefined;
}

/**
 * Inject a bridge-emitted event into the session: replay buffer, SSE
 * clients, and the segment accumulator that lets reconnects see properly
 * interleaved text/tool ordering (mirrors web-renderer.ts).
 */
// The replay segment is a snapshot of chunks already sent, not a new delta.
// Use the last chunk's cursor for it, including on mid-reply reconnects.
function newTimeline(turnId: string) {
  return { epoch: randomUUID(), seq: 0, turnId, messageId: randomUUID(), offset: 0 };
}
const responseTimelines = new WeakMap<Session, ReturnType<typeof newTimeline>>();
function responseTimeline(session: Session) {
  let state = responseTimelines.get(session);
  if (!state) responseTimelines.set(session, state = newTimeline(''));
  return state;
}

function routeEvent(session: Session, e: BusEvent): void {
  // Drop late bridge events for closed/archived sessions entirely — no
  // SSE writes, no replay persistence, no watchdog re-arming.
  if (session._closed) return;
  if (e.name === 'agent:task-update') {
    // Point-in-time telemetry, never a turn, a usage sample or a history frame.
    if (session.sseClients.size) pushFrame(session, e.name, sseFrame({source:session.id, ts:Date.now(), name:e.name}, e.payload));
    return;
  }
  if (e.name === "agent:request-status") {
    const phase = (e.payload as { phase?: string })?.phase;
    if (!session.isProcessing || !phase || !requestPhases.some(value => value === phase)) return;
    session.lastRequestStatus = phase === "clear" ? undefined : { phase };
  }
  if (e.name === 'agent:queued-done') {
    const completion = e.payload as { queueId?: string; dropped?: boolean } | undefined;
    const running = usageQueues.get(session);
    if (!completion?.dropped && completion?.queueId && running !== completion.queueId &&
        (running || session._queuedWdToken === undefined)) return;
  }
  session.collaboration?.event(session.id, e.name, e.payload);
  if (e.name === "agent:steer-submit") {
    const p = e.payload as {queueId: string; query: string};
    const item = session.queuedItems?.get(p.queueId);
    session.queuedItems?.delete(p.queueId);
    flushSegment(session);
    session.lastModified = Date.now();
    pushFrame(session, "agent:query", sseFrame({source: session.id, ts: Date.now(), name: "agent:query"},
      {query: p.query, queueId: p.queueId, submissionId: item?.submissionId, submittedAt: item?.queuedAt, steering: true, ...(item?.images?.length ? {images: item.images} : {})}));
    _flushBuf(session.id);
    return;
  }
  // Capture the persisted upload references before consuming the queue item.
  // The bridge's images are model inputs (inline bytes), not replay data.
  const consumesQueueItem = e.name === "agent:queued-submit" || (e.name === "agent:queued-done" && (e.payload as any)?.dropped);
  const queuedItem = consumesQueueItem ? session.queuedItems?.get((e.payload as any)?.queueId) : undefined;
  if (consumesQueueItem) {
    const p = e.payload as { queueId?: string; query?: string } | undefined;
    if (p?.queueId) session.queuedItems?.delete(p.queueId);
    else if (session.queuedItems && typeof p?.query === 'string') {
      // Legacy events have no ID. Only consume the first matching queued turn,
      // never a steer or a same-text sibling of an already consumed ID.
      for (const [id, item] of session.queuedItems) {
        if (item.delivery !== 'steer' && item.query === p.query) { session.queuedItems.delete(id); break; }
      }
    }
  }
  if (e.name === "agent:providers:changed") invalidateServerModelCache();
  const meta = {
    source: session.id,
    ts: Date.now(),
    id: `hub:${session.id}:${session.segmentSeq}`,
    name: e.name,
  };

  if (e.name === "shell:cwd-change") {
    const cwd = (e.payload as { cwd?: unknown })?.cwd;
    if (typeof cwd === "string" && cwd) {
      session.cwd = cwd;
      session.lastModified = Date.now();
      saveSessionMetaDebounced(session);
    }
  }

  if (e.name === "permission:request") {
    const p = e.payload as { requestId: string; expiresAt?: number; scope?: string; requiresDesktop?: boolean };
    (session.pendingPermissions ??= new Map()).set(p.requestId, {
      ...approvalOrigin(session, p),
      expiresAt: p.expiresAt ?? Date.now() + 30_000,
      requiresDesktop: p.requiresDesktop === true || p.scope === "site" || p.scope === "daily7",
    });
  } else if (e.name === "permission:resolved") {
    const { requestId, outcome } = e.payload as { requestId: string; outcome: PermissionOutcome };
    const pending = session.pendingPermissions?.get(requestId);
    if (pending) pending.outcome = outcome;
    session.pendingPermissions?.delete(requestId);
  }

  // ── Activity heartbeat ──────────────────────────────────────────
  // These events indicate the agent is making progress; bump the idle
  // timestamp so the inactivity timeout in submit() doesn't fire while
  // the agent is legitimately working (e.g. long reasoning, slow tools).
  if (ACTIVITY_EVENTS.has(e.name)) {
    session.lastActivity = Date.now();
  }

  // ── Tool-running tracking ────────────────────────────────────────
  // File-modifying tools (write_file, edit_file) don't emit output-chunk
  // events during execution (the permission diff preview suppresses them),
  // so the idle timeout must tolerate longer tool execution windows.
  // Track how many tools are in-flight and use a dynamic idle window.
  if (e.name === "agent:tool-started") session.toolsRunning++;
  if (e.name === "agent:tool-completed" && session.toolsRunning > 0) session.toolsRunning--;

  // The kernel closes a stopped turn with a synthetic newline and full
  // response-done after cancelled. The visible reply is already sealed.
  if (session._cancelled && e.name === "agent:response-done") return;
  if (e.name === "agent:response-chunk") {
    const chunk = e.payload as { blocks?: Array<{ type: string; text?: string }>; delivery?: true };
    const blocks = chunk?.blocks ?? [];
    if (session._cancelled && blocks.every(b => b.type === "text" && !b.text?.trim())) return;
    // The kernel flushes its transforms with a separate newline. It isn't
    // part of the saved delivery (which may already use all 2,000 chars).
    if (session.segmentText && session.segmentDelivery && blocks.length === 1 && blocks[0]?.text === '\n') return;
    for (const b of blocks) if (b.type === "text" && b.text) {
      if (!session.segmentText) session.segmentStartedAt = meta.ts;
      session.segmentDelivery = !session.segmentText && chunk.delivery === true;
      session.segmentText += b.text;
    }
    const timeline = responseTimeline(session);
    timeline.seq++;
    const frame = sseFrame({ ...meta, timeline }, e.payload);
    for (const r of session.sseClients) {
      if (r.writableEnded) continue;
      getSseWriter(r).write(frame);
    }
    return;
  }

  if (e.name === "agent:queued-submit") {
    session.lastModified = Date.now();
    session.isProcessing = true;
    session.hasUnread = false;
    session._cancelled = false;
    session.toolsRunning = 0;
    // Same stale-segment guard as submit()'s non-queued path: a previously
    // errored turn may have left text in segmentText — never let it leak
    // into the queued turn that is about to start.
    session.segmentText = "";
    session.segmentStartedAt = undefined;
    // submit() cleaned up its idle watchdog as soon as the bridge reported
    // this turn as queued, so arm a fresh one now that the turn is actually
    // starting — otherwise a stuck queued turn would leave isProcessing true
    // forever.  Record the token so queued-done stops THIS watchdog only:
    // a tokenless stop would also kill a newer turn's watchdog if the
    // queued-done arrives after the user already submitted again.
    const queuedToken = startIdleWatchdog(session, (err) => {
      stoppingQueued.delete(session);
      session._queuedWdToken = undefined;
      // Flush any in-flight text before the error card so the stuck turn's
      // partial output survives replay and never contaminates the next turn.
      flushSegment(session);
      session.isProcessing = false;
      pushFrame(session, "agent:error", sseFrame({
        source: session.id,
        ts: Date.now(),
        id: `hub:${session.id}:agent:error`,
        name: "agent:error",
      }, { message: String(err) }));
    });
    session._queuedWdToken = queuedToken;
    const queueId = (e.payload as { queueId?: string }).queueId;
    if (queuedItem && queueId) usageQueues.set(session, queueId);
    else usageQueues.delete(session);
    const query = (e.payload as { query?: string })?.query ?? "";
    // Generate fresh meta for each frame so they don't share the same
    // id / ts — mirroring submit()'s non-queued path.
    const makeMeta = (name: string) => ({
      source: session.id,
      ts: Date.now(),
      id: `hub:${session.id}:${name}`,
      name,
    });
    const images = queuedItem ? queuedItem.images : (e.payload as { images?: unknown[] })?.images;
    pushFrame(session, "agent:query", sseFrame(makeMeta("agent:query"), { query, queueId, submissionId: queuedItem?.submissionId, submittedAt: queuedItem?.queuedAt, images }));
    pushFrame(session, "agent:processing-start", sseFrame(makeMeta("agent:processing-start"), {}));
    return;
  }

  if (e.name === "agent:queued-done") {
    const dropped = e.payload as { query?: string; queueId?: string; dropped?: boolean } | undefined;
    if (dropped?.dropped) {
      // A queued item that never ran cannot finish or stop another turn.
      // Before the queued acknowledgement the sender only knows its submission ID.
      pushFrame(session, "agent:queued-done", sseFrame(meta, { query: dropped.query ?? "", queueId: dropped.queueId,
        submissionId: queuedItem?.delivery ? undefined : queuedItem?.submissionId, dropped: true }));
      _flushBuf(session.id);
      return;
    }
    usageQueues.delete(session);
    // Stop only THIS queued turn's watchdog (by token) — a tokenless stop
    // would also kill a newer turn's watchdog when a late queued-done
    // arrives after the user already submitted the next message.
    stopIdleWatchdog(session, session._queuedWdToken);
    session._queuedWdToken = undefined;
    stoppingQueued.delete(session);
    flushSegment(session);
    session.isProcessing = false;
    // Only mark unread if no one is watching (no active SSE client).
    session.hasUnread = session.sseClients.size === 0;
    // Generate a fresh meta so the frame carries its own ts/id — mirroring
    // the non-queued path in submit().
    if (!session._cancelled) pushFrame(session, "agent:processing-done", sseFrame({
      source: session.id,
      ts: Date.now(),
      id: `hub:${session.id}:agent:processing-done`,
      name: "agent:processing-done",
    }, {}));
    _flushBuf(session.id);
    saveSessionMetaDebounced(session);
    // Flush under the context lock so it can't interleave with an automatic
    // compaction or a rewind replacing the kernel mid-snapshot.
    if (session.capture) {
      withContextLock(session, async () => {
        await session.capture!.flush();
        await tagLastQueryFrame(session);
      }).catch((err) =>
        console.error(`[hub] capture.flush failed for ${session.id}:`, err)
      );
    }
    if (!session.firstTurnDone && session.firstQuery) {
      session.firstTurnDone = true;
      generateTitleAsync(session).catch((err) =>
        console.error(`[hub] auto-title failed for ${session.id}:`, err)
      );
    }
    return;
  }

  if (e.name === 'agent:tool-started' || e.name === 'agent:response-done') {
    flushSegment(session);
    const timeline = responseTimeline(session);
    if (e.name === 'agent:response-done') {
      timeline.seq++;
      pushFrame(session, e.name, sseFrame({ ...meta, timeline }, e.payload));
      timeline.messageId = randomUUID();
      return;
    }
    if (timeline.offset) timeline.messageId = randomUUID();
  }

  if (e.name === "agent:info") {
    const info = e.payload as Record<string, unknown> | undefined;
    if (info && typeof info === "object") {
      session.lastAgentInfo ??= {};
      // A modalities refresh repeats the identity without replacing Fast capability.
      if ((info.model && info.model !== session.lastAgentInfo.model) ||
          (info.provider && info.provider !== session.lastAgentInfo.provider) || Array.isArray(info.thinkingLevels)) {
        delete session.lastAgentInfo.codexFast;
      }
      for (const [k, v] of Object.entries(info)) {
        if (v !== undefined && v !== null && v !== "") session.lastAgentInfo[k] = v;
      }
      // Model identity replaces capabilities; thinking-only frames do not.
      if (info.model && !Array.isArray(info.modalities)) session.lastAgentInfo.modalities = [];
      if (typeof info.model === "string" && info.model) session.model = info.model;
      if (typeof info.provider === "string" && info.provider) session.provider = info.provider;
      saveSessionMetaDebounced(session);
    }
  }

  if (e.name === "agent:cancelled") {
    // Chunks are live-only until flushed. Keep the last visible Markdown
    // before the stop both on the wire and on replay, even without a later done.
    const turn = directTurns.get(session);
    if (turn?.cancellationSent) return;
    if (turn) turn.cancellationSent = true;
    flushSegment(session);
    // For a direct submit its settlement clears the watchdog. A terminal
    // event alone must not leave a never-settling bridge holding admission.
    if (!turn) {
      stoppingQueued.delete(session);
      stopIdleWatchdog(session);
    }
    session.isProcessing = false;
    session._cancelled = true;
    session.toolsRunning = 0;
  }

  // A queued turn that died with agent:error (bridge drainQueue's reject
  // emits it directly): stop that turn's watchdog here too, or it fires
  // minutes later and pushes a phantom error card on top of the real one.
  // (submit()'s non-queued error path already cleans up its own watchdog.)
  if (e.name === "agent:error") {
    // A queued rejection emits error before queued-done. Seal the partial
    // reply now, while replay and rewind still associate it with this turn.
    flushSegment(session);
    stopIdleWatchdog(session, session._queuedWdToken);
    session._queuedWdToken = undefined;
    stoppingQueued.delete(session);
  }

  // After cancel, drop tool events from still-running subagents.
  if (session._cancelled && (e.name === "agent:tool-started" || e.name === "agent:tool-completed" || e.name === "agent:tool-output-chunk")) {
    return;
  }

  if (e.name === "ui:error" || e.name === "ui:info" || e.name === "agent:providers:changed" || e.name === "agent:request-status") {
    pushFrame(session, e.name, sseFrame(meta, e.payload), { transient: true });
    return;
  }

  pushFrame(session, e.name, sseFrame(meta, e.payload));
}

function flushSegment(session: Session): void {
  if (!session.segmentText) return;
  const meta = {
    source: session.id,
    // Replays must seal preceding activity at the same time as live chunks.
    ts: session.segmentStartedAt ?? Date.now(),
    id: `hub:${session.id}:seg:${session.segmentSeq++}`,
    timeline: responseTimeline(session),
    name: "agent:response-segment",
  };
  const text = session.segmentText;
  session.segmentText = "";
  session.segmentStartedAt = undefined;
  const delivery = session.segmentDelivery;
  session.segmentDelivery = false;
  pushFrame(session, "agent:response-segment", sseFrame(meta, { text, ...(delivery && { delivery: true }) }));
  meta.timeline.offset += text.length;
}

// Every counter increment must eventually be persisted: mark dirty here so
// frames that never touch the replay write buffer (transient UI notices,
// broadcast-only control frames, direct response-chunk writes) can't leave
// the on-disk counter behind what clients have already seen — a stale
// counter after restart would make the incremental since-filter drop new
// frames permanently.
function nextFrameId(): number {
  _frameSeqDirty = true;
  return ++frameSeq;
}

function sseFrame(meta: object, payload: unknown): string {
  const id = nextFrameId();
  if ((meta as { name?: string }).name === "agent:query" && payload && typeof payload === "object") {
    payload = { ...payload, queryId: String(id) };
  }
  return `id: ${id}\ndata: ${JSON.stringify({ meta, payload })}\n\n`;
}

const TRANSIENT_REPLAY_MAX_CHARS = 64 * 1024;

function pushTransientFrame(session: Session, frame: string): void {
  session.replay.push(frame);
  const fifo = (session._transientFrames ??= []);
  fifo.push(frame);
  session._transientSize = (session._transientSize ?? 0) + frame.length;
  // Always keep at least the newest frame.
  while ((session._transientSize ?? 0) > TRANSIENT_REPLAY_MAX_CHARS && fifo.length > 1) {
    const oldest = fifo.shift()!;
    session._transientSize! -= oldest.length;
    const i = session.replay.indexOf(oldest);
    if (i >= 0) {
      session.replay.splice(i, 1);
      // A transient is never a query. Keep earlier retries intact and shift
      // only the watermark and query slots that followed the removed frame.
      if (session._tagScanIdx !== undefined && session._tagScanIdx > i) session._tagScanIdx--;
      for (const p of session._tagPending ?? []) if (p.idx > i) p.idx--;
    }
  }
}

const latestDesktopQueries = new WeakMap<Session, string>();
function pushFrame(session: Session, name: string, frame: string, opts?: { transient?: boolean }): void {
  // Session closed/archived: drop late bridge events entirely.  Their
  // frames were never seen by a client, and persisting them would
  // recreate the deleted replay file as an orphan.
  if (session._closed) return;
  if (["agent:processing-start", "agent:processing-done", "agent:error", "agent:cancelled"].includes(name)) session.lastRequestStatus = undefined;
  if (name === "agent:processing-start" || name === "agent:cancelled") {
    session.lastTurnError = false;
    session.lastTurnErrorAt = undefined;
  }
  if (name === "agent:error") {
    session.lastTurnError = true;
    session.lastTurnErrorAt = Date.now();
    try { session.collaboration?.event(session.id, name, JSON.parse(frame.split("data: ")[1]!).payload); } catch {}
  }
  if (name === "agent:cancelled") session.collaboration?.event(session.id, name, {});
  if (name === 'agent:query') {
    try {
      const p = JSON.parse(frame.slice(frame.indexOf('\ndata: ') + 7).trimEnd()).payload;
      if (!p?.command) {
        const state = responseTimeline(session);
        state.turnId = p?.queryId ?? '';
        state.messageId = randomUUID();
        state.offset = 0;
        // Keep the current reference even when the wire needs a bounded preview.
        if (!p?.steering) latestDesktopQueries.set(session, frame);
      }
    } catch { /* Not a usable display frame. */ }
  }
  if (name === 'permission:request' && session.pendingPermissions?.size) {
    try {
      const p = JSON.parse(frame.slice(frame.indexOf('\ndata: ') + 7).trimEnd()).payload;
      const pending = session.pendingPermissions.get(p?.requestId);
      if (pending) pending.replayFrame = frame;
    } catch { /* Ignore malformed bridge events; never synthesize an approval. */ }
  }
  if (opts?.transient) {
    pushTransientFrame(session, frame);
  } else if (REPLAY_NAMES.has(name) && !session._needsRestore) {
    // The replay keeps the FULL history (no sliding window): thinking-chunk
    // frames — the original reason for the cap — are no longer replayed, so
    // growth is modest, and tail=N subscribers slice at send time anyway.
    session.replay.push(frame);
    persistReplayFrame(session.id, frame);
  }
  // Preserve the sequence seen by clients even for transient UI notices.
  const m = frame.match(frameIdRe);
  if (m) session.lastFrameSeq = Math.max(session.lastFrameSeq, Number(m[1]));
  for (const r of session.sseClients) {
    if (r.writableEnded) continue;
    getSseWriter(r).write(frame);
  }
  if (["session:title", "shell:cwd-change", "agent:info", "agent:processing-start", "agent:processing-done", "agent:cancelled", "agent:error", "agent:queued", "agent:queued-submit", "agent:queued-done", "permission:request", "permission:resolved"].includes(name)) session._onHostChange?.(name);
}

// ── Session title management ─────────────────────────────────────────

const _titleLocks = new WeakMap<Session, Promise<void>>();
function setSessionTitle(session: Session, title: string, user = false): Promise<void> {
  const next = (_titleLocks.get(session) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const trimmed = title.trim().slice(0, 100);
    if (!trimmed || (!user && session.userTitle) || (!user && trimmed === session.title && !session._titleDirty)) return;
    if (session._closed || session._closing) throw new Error("session closing");
    await saveSessionMeta(session, { titleChange: {
      title: trimmed, ...(user ? { userTitle: trimmed } : {}), lastModified: Date.now(),
    } });
    session._titleDirty = false;
    const frame = sseFrame(
      { source: session.id, ts: Date.now(), id: `hub:${session.id}:title`, name: "session:title" },
      { title: session.title },
    );
    pushFrame(session, "session:title", frame);
  });
  _titleLocks.set(session, next);
  void next.finally(() => { if (_titleLocks.get(session) === next) _titleLocks.delete(session); }).catch(() => {});
  return next;
}

async function generateTitleAsync(session: Session): Promise<void> {
  let query = session.firstQuery?.trim();
  if (!query || session.userTitle) return;
  // Slash-commands don't make good titles — skip them.
  if (query.startsWith("/")) query = undefined;
  if (!query) return;

  const fallback = query.slice(0, 80);
  // Bound only the auxiliary title prompt, not the submitted or stored query.
  const excerpt = clipHeadTail(query, 3072, 1024);

  try {
    const raw = await session.bridge?.complete?.([
      { role: "system", content: "You are a title generator. Given a user's first message to an AI assistant, generate a concise, descriptive title (max 10 words, no quotes). Return ONLY the title text, nothing else." },
      { role: "user", content: `Generate a short title for a conversation that starts with: "${excerpt}"` },
    ], { maxTokens: 256 });
    const title = raw?.trim().replace(/^"|"$/g, "");
    if (title && !session.userTitle) { await setSessionTitle(session, title); return; }
  } catch (err) {
    console.error(`[hub] auto-title LLM call failed for ${session.id}:`, err);
  }

  // Fallback: use the first query text as title.
  if (!session.userTitle) await setSessionTitle(session, fallback);
}

// ── HTTP handlers ───────────────────────────────────────────────────

/** Read saved reasoning without eagerly starting restored conversation kernels. */
function sessionThinkingLevel(s: Session) {
  return s.bridge?.getThinking?.()?.level ?? s.lastAgentInfo?.thinkingLevel ?? (s.model && s.provider ? new SessionThinking(s.backendState?.thinkingSelections).state({ id: s.model, provider: s.provider }).level : "default");
}

const sessionServices = new WeakMap<Map<string, Session>, SessionService>();
function sessionBusy(s: Session): boolean {
  return !!(s.isProcessing || s.bridge?.isProcessing?.() || s.bridge?.hasBackgroundWork?.() || s.queuedItems?.size
    || s._commandsRunning || _titleLocks.has(s) || _pendingDeletes.has(s.id));
}
function listSessions(res: http.ServerResponse, sessions: Map<string, Session>, projects: ProjectStore): void {
  const service = sessionServices.get(sessions) ?? new SessionService({ busy: sessionBusy, thinking: sessionThinkingLevel });
  const body = JSON.stringify(service.list(projects, sessions));
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(body);
}

// ── Archived sessions ───────────────────────────────────────────────────

function readArchiveIndex(): Map<string, StoredArchive> {
  try { return parseArchiveIndex(fs.readFileSync(ARCHIVED_PATH, 'utf-8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw error;
  }
}

const deletionMarker = (id: string) => path.join(SESSIONS_DIR, `${id}.deleted`);
function archiveDeletionPending(id: string, record: StoredArchive | undefined): boolean {
  return (record !== undefined && archiveRecord(record).cleanup !== undefined) || fs.existsSync(deletionMarker(id));
}

function scopedArchiveEntry(sessions: Map<string, Session>, id: string, record: StoredArchive | undefined, resolveCwd: ResolveArchiveCwd) {
  if (record === undefined || !/^[0-9a-f]{4,32}$/.test(id) || sessions.has(id)
      || pendingArchiveChanges.has(id) || _pendingDeletes.has(id) || archiveDeletionPending(id, record)) return null;
  const { archivedAt, revision } = archiveRecord(record);
  let meta;
  try { meta = JSON.parse(fs.readFileSync(sessionMetaPath(id), 'utf-8')); }
  catch { return null; }
  if (meta?.kind !== 'agent' || typeof meta.cwd !== 'string' || (meta.id !== undefined && meta.id !== id)) return null;
  const realCwd = resolveCwd(meta.cwd);
  if (!realCwd) return null;
  return { realCwd, revision, summary: {
    id, cwd: meta.cwd as string, archivedAt,
    title: (typeof meta.title === 'string' && meta.title) || (typeof meta.firstQuery === 'string' ? meta.firstQuery.slice(0, 80) : ''),
    startedAt: typeof meta.startedAt === 'number' && Number.isFinite(meta.startedAt) ? meta.startedAt : 0,
  } };
}

function archivedTitle(meta: { title?: unknown; userTitle?: unknown; firstQuery?: unknown } | null): string {
  return (typeof meta?.title === 'string' && meta.title) || (typeof meta?.userTitle === 'string' && meta.userTitle)
    || (typeof meta?.firstQuery === 'string' ? meta.firstQuery.slice(0, 80) : '');
}

async function listArchivedSessions(res: http.ServerResponse): Promise<void> {
  const archived = await loadArchivedSessions();
  const items = [];
  for (const [id, record] of archived) {
    if (!/^[0-9a-f]{4,32}$/.test(id)) continue;
    const { archivedAt, revision, cleanup } = archiveRecord(record);
    const version = { archivedAt, revision };
    const deleting = archiveDeletionPending(id, record);
    let meta;
    if (!cleanup) {
      try { meta = JSON.parse(await fs.promises.readFile(sessionMetaPath(id), 'utf8')); }
      catch { /* Partial cleanup may already have removed the metadata. */ }
    }
    if (isRetiredSessionKind(meta?.kind)) continue;
    if (deleting) {
      items.push({ id, ...version, title: cleanup?.title ?? archivedTitle(meta),
        cwd: cleanup?.cwd ?? (typeof meta?.cwd === 'string' ? meta.cwd : ''), pendingDeletion: true });
    } else if (meta) {
      items.push({ id, ...version, title: archivedTitle(meta), cwd: meta?.cwd || '', startedAt: meta?.startedAt || 0 });
    }
  }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(items));
}

async function readArchivedHistory(res: http.ServerResponse, sessions: Map<string, Session>, id: string): Promise<void> {
  const revision = () => {
    const record = readArchiveIndex().get(id);
    return record !== undefined && !sessions.has(id) && !pendingArchiveChanges.has(id)
      && !_pendingDeletes.has(id) && !archiveDeletionPending(id, record) ? archiveRecord(record).revision : undefined;
  };
  res.setHeader('Cache-Control', 'no-store');
  try {
    const before = revision();
    if (!before) { res.writeHead(404); res.end(); return; }
    const messages = await readArchivedMessages(id);
    if (revision() !== before) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ messages }));
  } catch {
    res.writeHead(500); res.end();
  }
}

async function deleteArchivedSession(
  req: http.IncomingMessage, res: http.ServerResponse, sessions: Map<string, Session>, id: string, changed: () => void,
  forgetMemberships: () => void = () => {},
): Promise<void> {
  const record = readArchiveIndex().get(id);
  if (sessions.has(id) || pendingArchiveChanges.has(id) || _pendingDeletes.has(id)) {
    res.writeHead(409); res.end("Conversation is active or changing"); return;
  }
  if (record === undefined) { res.writeHead(404); res.end('Not archived'); return; }
  // Persisted identity, not wall-clock time, binds the confirmation to this archive.
  if (req.headers['if-match'] !== `"${archiveRecord(record).revision}"`) {
    res.writeHead(412); res.end('Archive has changed'); return;
  }
  pendingArchiveChanges.add(id);
  try {
    if (!archiveRecord(record).cleanup) {
      const cleanup = { title: '', cwd: '' };
      try {
        const meta = JSON.parse(await fs.promises.readFile(sessionMetaPath(id), 'utf8'));
        cleanup.title = archivedTitle(meta);
        cleanup.cwd = typeof meta?.cwd === 'string' ? meta.cwd : '';
      } catch { /* The versioned index is authoritative even if metadata is missing. */ }
      await saveArchivedSession(id, { ...archiveRecord(record), cleanup });
    }
    await deleteSession(sessions, id, false, true);
    forgetMemberships();
    await updatePinnedSessions(items => items.delete(id), true);
    await saveArchivedSession(id);
    res.writeHead(204); res.end();
  } finally {
    pendingArchiveChanges.delete(id);
    // A failed cleanup may have committed its tombstone; other windows must
    // switch to the retry-only row as well.
    changed();
  }
}

async function readArchivedMessages(id: string): Promise<ArchivedMessage[]> {
  if (_replayOwners.get(id)?._closed && (_writeLocks.has(id) || _writeBufs.get(id)?.frames.length))
    throw Error('Archived history is not yet saved');
  const messages: ArchivedMessage[] = [];
  const add = (role: "user" | "assistant", text: unknown) => {
    if (typeof text === "string" && text.trim()) messages.push({ role, text });
  };
  const readOptional = async (file: string) => {
    try { return await fs.promises.readFile(path.join(SESSIONS_DIR, id + file)); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; return null; }
  };
  const checkpoint = await readOptional(".replay-state.json");
  const bytes = await readOptional(".replay.jsonl");
  let invalidReplay = false;
  let compactedReplay = false;
  let legacyHead: string | undefined;
  let replayLeaf: string | null | undefined;
  let hasInterrupted = false;
  let replay: Buffer = bytes ?? Buffer.alloc(0);
  if (bytes || checkpoint) {
    try {
      if (checkpoint) {
        const saved = JSON.parse(checkpoint.toString('utf8'));
        // External backends explicitly save null; an absent leaf is not a commit.
        if (!saved || (saved.leaf !== null && typeof saved.leaf !== 'string')) throw new SyntaxError('Invalid archived checkpoint');
        replay = committedReplayBytes(replay, saved);
        replayLeaf = saved.leaf;
      }
    } catch { invalidReplay = true; replay = Buffer.alloc(0); }
    for (const frame of replayFrames(replay)) {
      const name = replayEventName(frame);
      if (name === "hub:compaction-marker") compactedReplay = true;
      if (name === 'agent:cancelled' || name === 'agent:error') hasInterrupted = true;
      if (name !== "agent:query" && name !== "agent:response-segment") continue;
      try {
        const { payload } = JSON.parse(frame.match(/^data: ([^\r\n]+)$/m)?.[1] ?? "null");
        if (name === "agent:query" && !payload?.command) {
          // Old rebuilds emitted the leading copied checkpoint as a query.
          // Its header is only a cheap prefilter, never proof of a summary.
          if (!messages.length && typeof payload?.entryId === 'string' && typeof payload.query === 'string'
              && payload.query.startsWith('[Compacted conversation — ')) legacyHead = payload.entryId;
          add("user", payload?.query);
        }
        if (name === "agent:response-segment") add("assistant", payload?.text);
      } catch { /* Skip malformed legacy frames. */ }
    }
  }
  const tree = path.join(SESSIONS_DIR, `${id}.jsonl`);
  if (fs.existsSync(tree)) {
    const metadata = await readOptional('.meta.json');
    const meta = metadata && JSON.parse(metadata.toString('utf8'));
    // External replay is independent of any leftover native tree.
    if (meta?.backendId !== 'acp' && !isExternalConversationKind(meta?.kind)) {
      // Legacy archives without backend metadata may legitimately use null.
      const native = meta?.kind === 'agent' || meta?.backendId === 'ash';
      if (replayLeaf === null && !native) replayLeaf = undefined;
      // The live replay intentionally omits compacted turns; the read-only
      // journal is the source for original messages on the active branch.
      const store = new SessionStore(tree, { metaPath: sessionMetaPath(id), readOnly: true });
      // A cold archive can skip lazy restore after a branch switch. Even a
      // valid hash then describes the old branch, not the active journal.
      const unboundNative = !checkpoint && native;
      if (unboundNative || (replayLeaf !== undefined && replayLeaf !== store.getActiveLeaf())) {
        messages.length = 0;
        legacyHead = undefined;
      }
      if (!compactedReplay && messages.length && !legacyHead) return messages;
      const prefix = compactedReplay ? undefined : legacyHead;
      if (prefix) {
        const entry = store.getBranch().find(e => e.id === prefix);
        if (entry?.type !== 'message' || entry.message.role !== 'user' || entry.message.content !== messages[0]?.text) return messages;
        const marker = entry.message.meta?.ashubCheckpoint;
        if (typeof marker !== 'string' || store.getEntry(marker)?.type !== 'compaction') return messages;
      }
      const originals: ArchivedMessage[] = [];
      // Only merge committed replies with an unambiguous owner on this
      // branch. A retained assistant prefix must match exactly, as on rewind.
      const interrupted = compactedReplay && hasInterrupted && replayLeaf === store.getActiveLeaf()
        ? interruptedRepliesBefore(replayFrames(replay)) : undefined;
      let remaining: string | undefined;
      const finishTurn = () => {
        if (remaining?.trim()) originals.push({role:'assistant', text:remaining});
        remaining = undefined;
      };
      for (const { id: entryId, message } of store.getHistoryEntries(prefix)) {
        // Context-drop summaries are internal markers, not original messages.
        if ((message.role === "user" || message.role === "assistant") && !isSystemNoteMessage(message) && !isContextPlaceholder(message)) {
          const text = transcriptText(message.role, message.content);
          if (message.role === 'user') {
            finishTurn();
            remaining = interrupted?.get(entryId)?.text;
          } else if (remaining) {
            remaining = remaining.startsWith(text) ? remaining.slice(text.length) : undefined;
          }
          if (text.trim()) originals.push({ role: message.role, text });
        }
      }
      finishTurn();
      // Replace only the verified leading marker. Later interrupted replies
      // may exist solely in the committed replay, not in the journal.
      if (originals.length) return prefix ? originals.concat(messages.slice(1)) : originals;
      return messages;
    }
  }
  if (invalidReplay) throw new Error("Invalid archived replay");
  return messages;
}

async function archiveSession(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessions: Map<string, Session>,
): Promise<void> {
  const body = await readBody(req);
  let id = "";
  try { id = (JSON.parse(body) as { id?: string }).id ?? ""; } catch {}
  if (!id || !/^[0-9a-f]{4,32}$/i.test(id)) { res.statusCode = 400; res.end("invalid id"); return; }

  if (sessions.get(id)?._hostOperation || sessions.get(id)?._closing || pendingArchiveChanges.has(id)
      || _pendingDeletes.has(id) || fs.existsSync(deletionMarker(id))) {
    res.writeHead(409); res.end('Conversation busy or closing'); return;
  }
  if (!sessions.has(id) && !readArchiveIndex().has(id)) { res.writeHead(404); res.end('Conversation not found'); return; }
  await archiveSessionById(sessions, id);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

// The archive index may already be committed when a final bridge event arrives.
// Drain the close callback's write and retry any remaining tail once. Keep the
// closed owner on failure so neither an archive retry nor restore loses it.
async function finishArchivedReplay(id: string): Promise<void> {
  const owner = _replayOwners.get(id);
  if (!owner?._closed) return;
  await _writeLocks.get(id);
  if (_writeBufs.get(id)?.frames.length) {
    _flushBuf(id);
    await _writeLocks.get(id);
  }
  if (_writeBufs.get(id)?.frames.length) throw Error('Archived history could not be saved; retry after storage recovers');
}

async function archiveSessionById(sessions: Map<string, Session>, id: string): Promise<void> {
  const session = sessions.get(id);
  if (pendingArchiveChanges.has(id) || _pendingDeletes.has(id) || fs.existsSync(deletionMarker(id))) throw Error('Conversation operation in progress');
  pendingArchiveChanges.add(id);
  try {
    if (session) await closeForArchive(sessions, session);
    else if (!readArchiveIndex().has(id)) throw Error('Conversation not found');
    await finishArchivedReplay(id);
  } finally { pendingArchiveChanges.delete(id); }
}

async function closeForArchive(sessions: Map<string, Session>, session: Session): Promise<void> {
    const id = session.id;
    if (session._closing) throw new Error("session closing");
    session.collaboration?.stopSession(session.id);
    session._closing = true;
    session._cancelRestore?.();
    await session._restorePromise?.catch(() => {});
    stopIdleWatchdog(session);
    try { session.bridge?.cancel?.(); } catch {}
    session.bridge?.settlePermissions?.();
    try {
      await withContextLock(session, async () => { await session.capture?.flush(); });
      flushSegment(session);
      await saveSessionMeta(session);
      // A lazy session has no replay loaded: never replace its file with [].
      if (!session._needsRestore) {
        await persistReplayFile(id, session.replay);
        if (_writeBufs.get(id)?.frames.length) throw new Error("history could not be saved; archive aborted");
      }
      await saveArchivedSession(id, { archivedAt: Date.now(), revision: randomUUID() });
    } catch (err) {
      session._closing = false;
      const buf = _writeBufs.get(id);
      if (buf?.frames.length && !buf.timer) buf.timer = setTimeout(() => _flushBuf(id), 5000);
      throw err;
    }
    await session.store?.seal();
    // Persist terminal approvals received during the final history flush.
    session.bridge?.settlePermissions?.();
    session._closed = true;
    try { session.bridge?.cancel?.(); } catch {}
    try { session.bridge?.close(); } catch {}
    // End + clear SSE clients so late bridge events (e.g. permission
    // timeout) can't write to ended responses.
    for (const r of session.sseClients) { try { r.end(); } catch {} }
    session.sseClients.clear();
    sessions.delete(id);
    // Some backends do not emit onClose synchronously.
    releaseClosedReplay(session);
}

async function unarchiveSession(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessions: Map<string, Session>,
  opts: HubOpts,
): Promise<void> {
  const body = await readBody(req);
  let id = "";
  try { id = (JSON.parse(body) as { id?: string }).id ?? ""; } catch {}
  if (!id || !/^[0-9a-f]{4,32}$/i.test(id)) { res.statusCode = 400; res.end("invalid id"); return; }

  const record = readArchiveIndex().get(id);
  if (sessions.has(id) || pendingArchiveChanges.has(id) || _pendingDeletes.has(id) || archiveDeletionPending(id, record)) {
    res.writeHead(409); res.end('Conversation is active, changing, or deleted'); return;
  }
  if (record === undefined) { res.writeHead(404); res.end('Not archived'); return; }
  // Legacy callers restore by ID; the drawer binds its click to one archive.
  const expected = req.headers?.['if-match'];
  if (expected !== undefined && expected !== `"${archiveRecord(record).revision}"`) {
    res.writeHead(412); res.end('Archive has changed'); return;
  }
  pendingArchiveChanges.add(id);
  try {
    // Do not let the new session claim a replay with an uncommitted tail.
    await finishArchivedReplay(id);
    // An I/O error must not silently restore a different conversation.
    const meta = JSON.parse(await fs.promises.readFile(sessionMetaPath(id), 'utf8'));
    if (isRetiredSessionKind(meta?.kind)) { res.writeHead(404); res.end('No archived conversation'); return; }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta) || typeof meta.cwd !== 'string' || !meta.cwd
        || (meta.id !== undefined && meta.id !== id)) throw Error('Invalid archived conversation metadata');
    await createSession(sessions, { ...opts, beforeRestorePublication: () => saveArchivedSession(id) }, meta.cwd, {
      ...meta,
      id,
      startedAt: Number.isFinite(meta.startedAt) ? meta.startedAt : Date.now(),
      title: archivedTitle(meta) || undefined,
      replay: [],
    });
  } catch (err) {
    const failed = sessions.get(id);
    if (failed) {
      failed._closing = true;
      failed._closed = true;
      sessions.delete(id);
      try { failed.bridge?.close(); } catch {}
      await failed.store?.seal();
      const timer = _metaTimers.get(id);
      if (timer) { clearTimeout(timer); _metaTimers.delete(id); }
      const buffer = _writeBufs.get(id);
      if (buffer?.timer) clearTimeout(buffer.timer);
      _writeBufs.delete(id);
      if (_replayOwners.get(id) === failed) _replayOwners.delete(id);
    }
    console.error(`[hub] unarchive createSession failed for ${id}:`, err);
    res.statusCode = 500;
    res.end("failed to restore session");
    return;
  } finally {
    pendingArchiveChanges.delete(id);
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

async function spawnSession(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessions: Map<string, Session>,
  opts: HubOpts,
): Promise<void> {
  const body = await readBody(req);
  let kind: SessionKind = "agent";
  let cwd: string | null = null;
  try {
    const parsed = JSON.parse(body) as { cwd?: string; kind?: SessionKind };
    if (parsed.kind !== undefined) {
      if (parsed.kind !== 'agent' && !isExternalConversationKind(parsed.kind)) {
        res.writeHead(400); res.end('Invalid conversation backend.'); return;
      }
      kind = parsed.kind;
    }
    if (parsed.cwd) cwd = path.resolve(expandHome(parsed.cwd));
  } catch {}
  const unavailable = opts.backendUnavailable?.({kind});
  if (unavailable) { res.writeHead(403); res.end(unavailable); return; }
  const registration = opts.backendIdentity?.(kind);
  if (!cwd) cwd = process.cwd();
  try {
    const stat = await fs.promises.stat(cwd);
    if (!stat.isDirectory()) {
      res.statusCode = 400;
      res.end(`not a directory: ${cwd}`);
      return;
    }
  } catch {
    res.statusCode = 400;
    res.end(`no such directory: ${cwd}`);
    return;
  }
  if (opts.backendIdentity?.(kind) !== registration) { res.writeHead(409); res.end('Conversation backend changed. Submit a new request.'); return; }
  try {
    const s = await createSession(sessions, opts, cwd, undefined, kind);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ instanceId: s.id, cwd: s.cwd, kind: s.kind }));
  } catch (err) {
    if (isExternalConversationKind(kind)) {
      res.writeHead(422); res.end(err instanceof Error ? err.message : String(err)); return;
    }
    console.error("[hub] spawn failed:", err);
    res.statusCode = 500;
    res.end(`spawn failed: ${err instanceof Error ? err.stack ?? err.message : err}`);
  }
}

function expandHome(input: string): string {
  // Windows produces "~\..." as well as the POSIX "~/..." form — accept both.
  if (input === "~") return os.homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) return os.homedir() + input.slice(1);
  return input;
}

async function switchConversationBackend(
  res: http.ServerResponse, session: Session, sessions: Map<string, Session>,
  opts: HubOpts, kind: unknown, isAssigned: () => boolean,
): Promise<void> {
  const target = opts.conversationBackends?.find(b => b.kind === kind && b.switchFromAgent);
  if (!target) { res.writeHead(403); res.end('Conversation backend unavailable.'); return; }
  const reserved = await withContextLock(session, async () => {
    await pinLock.catch(() => {});
    const pinned = (await loadPinnedSessions()).has(session.id);
    if (sessions.get(session.id) !== session || session._closing || session._closed || session._hostOperation ||
        session.kind !== "agent" || session.bridge?.backendId !== "ash" || session.firstQuery || session.firstTurnDone ||
        session.userTitle || (session.store && session.store.getActiveLeaf() !== session.store.getRootId()) ||
        session.replay.some(frame => {
          const name = parseFrameName(frame);
          return name === "agent:query" || name === "shell:command-start" || name === "shell:command-done";
        }) ||
        sessionBusy(session) || session._uploads?.size || pinned || isAssigned()) return false;
    session._hostOperation = true;
    return true;
  });
  if (!reserved) {
    res.writeHead(409); res.end(`Only an unused independent conversation can switch to ${target.label}.`); return;
  }
  try {
    // The approval implicit in selecting this backend predates the asynchronous
    // eligibility checks. Do not replace the user's tab across an off/on cycle.
    if (opts.backendIdentity?.(target.kind) !== target) { res.writeHead(409); res.end('Conversation backend changed. Submit a new request.'); return; }
    let replacement: Session;
    try { replacement = await createSession(sessions, opts, session.cwd, undefined, target.kind); }
    catch (error) {
      res.writeHead(422); res.end(error instanceof Error ? error.message : String(error)); return;
    }
    try { await deleteSession(sessions, session.id, true); }
    catch (error) {
      console.error(`[hub] retiring conversation ${session.id} for ${target.kind}:`, error);
      if (sessions.has(session.id)) {
        await deleteSession(sessions, replacement.id).catch(cleanup => console.error('[hub] Backend switch cleanup:', cleanup));
        res.writeHead(500); res.end("Could not replace the unused conversation."); return;
      }
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ instanceId: replacement.id, cwd: replacement.cwd, kind: replacement.kind }));
  } finally {
    session._hostOperation = false;
  }
}

function pickDir(res: http.ServerResponse): void {
  const platform = process.platform;
  // Candidates are tried in order when the previous one is not installed.
  const candidates: Array<{ cmd: string; args: string[] }> = [];
  if (platform === "darwin") {
    candidates.push({
      cmd: "osascript",
      args: ["-e", 'POSIX path of (choose folder with prompt "Select working directory")'],
    });
  } else if (platform === "win32") {
    candidates.push({
      cmd: "powershell",
      args: [
        "-NoProfile", "-Command",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Select working directory'; if ($f.ShowDialog() -eq 'OK') { Write-Output $f.SelectedPath }",
      ],
    });
  } else {
    candidates.push(
      { cmd: "zenity", args: ["--file-selection", "--directory", "--title=Select working directory"] },
      { cmd: "kdialog", args: ["--getexistingdirectory", os.homedir(), "--title", "Select working directory"] },
      { cmd: "yad", args: ["--file-selection", "--directory", "--title=Select working directory"] },
    );
  }

  const tryNext = (idx: number): void => {
    const { cmd, args } = candidates[idx];
    execFile(cmd, args, { timeout: 120_000 }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as { code?: string | number }).code;
        // Tool not installed — fall back to the next candidate. Exhausting the
        // candidates is an environment error, never a user cancellation.
        if (code === "ENOENT") {
          if (idx + 1 < candidates.length) { tryNext(idx + 1); return; }
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "No directory picker is available on this system" }));
          return;
        }
        // Native picker tools use exit code 1 for an explicit empty selection.
        // Timeouts, spawn failures and all other errors remain failures.
        if (code === 1 && !stdout.trim() && (!stderr.trim() || /user cancel|cancelled|canceled/i.test(stderr))) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ cancelled: true }));
          return;
        }
        console.error(`[hub] pick-dir failed (${cmd}):`, stderr || err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `pick-dir failed: ${stderr.trim() || err.message}` }));
        return;
      }
      const cwd = stdout.replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, '');
      if (!cwd) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ cancelled: true }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ cwd }));
    });
  };
  tryNext(0);
}

async function listDirs(res: http.ServerResponse, prefix: string): Promise<void> {
  const home = os.homedir();
  const usedTilde = prefix === "~" || prefix.startsWith("~/") || prefix.startsWith("~\\");
  let raw = prefix ? expandHome(prefix) : process.cwd() + path.sep;

  let parent: string, partial: string;
  if (raw.endsWith("/") || (process.platform === "win32" && raw.endsWith("\\"))) { parent = raw; partial = ""; }
  else { parent = path.dirname(raw); partial = path.basename(raw); }

  let entries: fs.Dirent[];
  try {
    // Resolve symlinks before path.join can collapse a POSIX link/.. component.
    if (process.platform !== 'win32' && parent.split('/').includes('..')) parent = await fs.promises.realpath(parent);
    entries = await fs.promises.readdir(parent, { withFileTypes: true });
  }
  catch {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ items: [] }));
    return;
  }

  const partialLower = partial.toLowerCase();
  const items: Array<{ name: string; description: string }> = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    if (partial && !e.name.toLowerCase().startsWith(partialLower)) continue;
    let full = path.join(parent, e.name) + path.sep;
    if (usedTilde) {
      const relative = path.relative(home, full);
      if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
        full = path.join('~', relative) + path.sep;
      }
    }
    items.push({ name: full, description: "" });
    if (items.length >= 50) break;
  }

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ items }));
}

async function listFiles(res: http.ServerResponse, session: Session, subdir?: string): Promise<void> {
  let targetDir = session.cwd;
  if (subdir) {
    const root = path.resolve(session.cwd);
    const resolved = path.resolve(session.cwd, subdir);
    // Prevent directory traversal — using relative() is cross-platform safe.
    const rel = path.relative(root, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      res.statusCode = 403;
      res.end("forbidden");
      return;
    }
    targetDir = resolved;
  }
  let entries: fs.Dirent[];
  try { entries = await fs.promises.readdir(targetDir, { withFileTypes: true }); }
  catch {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Failed to read directory" }));
    return;
  }
  const files: Array<{ name: string; size: number; kind: "file" | "dir" }> = [];
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    files.push({ name: e.name, size: 0, kind: e.isDirectory() ? "dir" : "file" });
  }
  // Sort: dirs first, then files; alphabetical within each group.
  files.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ cwd: targetDir, files }));
}

const detachSseSubscription = new WeakMap<http.ServerResponse, (session: Session) => void>();

async function deleteSession(sessions: Map<string, Session>, id: string, approvedOperation = false, ownsArchiveChange = false): Promise<void> {
  const existing = sessions.get(id);
  if ((existing?._hostOperation && !approvedOperation) || (existing?._closing && !existing._deletingFiles)
      || (pendingArchiveChanges.has(id) && !ownsArchiveChange)) throw new Error('Conversation operation in progress');
  let pending = _pendingDeletes.get(id);
  if (!pending) {
    pending = (async () => {
      // Persist intent before closing anything. Errors keep DELETE retryable,
      // while this marker excludes residual files from restoration.
      await ensureSessionsDir();
      if (!fs.existsSync(deletionMarker(id))) await fs.promises.writeFile(deletionMarker(id), 'deleted\n');
      _deletedIds.add(id);
      const session = sessions.get(id);
      const storeWrites = session?.store?.seal();
      if (session) {
        session.collaboration?.stopSession(session.id);
    session._closing = true;
        session._closed = true;
        session._deletingFiles = true;
        session._cancelRestore?.();
        stopIdleWatchdog(session);
        // Detach before closing the bridge: its onClose may end any responses
        // still registered on this session.
        for (const r of session.sseClients) {
          const detach = detachSseSubscription.get(r);
          if (detach) detach(session);
          else { try { r.end(); } catch {} }
        }
        session.sseClients.clear();
        try { session.bridge?.close(); } catch {}
        sessions.delete(id);
      }
      const buf = _writeBufs.get(id);
      if (buf?.timer) clearTimeout(buf.timer);
      _writeBufs.delete(id);
      const metaTimer = _metaTimers.get(id);
      if (metaTimer) clearTimeout(metaTimer);
      _metaTimers.delete(id);
      await Promise.allSettled([_writeLocks.get(id), storeWrites, session?.contextLock, _metaLocks.get(id), session?._restorePromise, ...(session?._uploads ?? [])].filter(Boolean));
      await session?.store?.seal();
      await deleteSessionFiles(id);
      // Erase a deleted member's legacy samples without creating a new database.
      const legacy = path.join(SESSIONS_DIR, 'usage.sqlite');
      if (fs.existsSync(legacy)) {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(legacy);
        try {
          db.exec('BEGIN IMMEDIATE');
          db.prepare('DELETE FROM samples WHERE member=?').run(id);
          db.prepare('DELETE FROM projections WHERE member=?').run(id);
          db.exec('COMMIT');
        } finally { db.close(); }
      }
      _replayOwners.delete(id);
      // Use the settings transaction: a failed read must leave deletion retryable.
      writeNetworkPolicy(null, id);
      // Retain only the tiny tombstone; successful DELETE is idempotent.
    })();
    _pendingDeletes.set(id, pending);
    void pending.finally(() => _pendingDeletes.delete(id)).catch(() => {});
  }
  await pending;
}

async function closeSession(res: http.ServerResponse, sessions: Map<string, Session>, id: string): Promise<void> {
  try { await deleteSession(sessions, id); }
  catch (err) { res.writeHead(500); res.end(`delete failed; retry DELETE: ${err instanceof Error ? err.message : err}`); return; }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

async function updateTitle(req: http.IncomingMessage, res: http.ServerResponse, session: Session): Promise<void> {
  const body = await readBody(req);
  if (session._hostOperation) { res.writeHead(409); res.end("Conversation operation in progress"); return; }
  let title = "";
  try { title = ((JSON.parse(body) as { title?: string }).title ?? "").trim(); } catch {}
  if (!title) { res.statusCode = 400; res.end("empty title"); return; }
  await setSessionTitle(session, title, true);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, title: session.title }));
}

async function generateTitle(req: http.IncomingMessage, res: http.ServerResponse, session: Session): Promise<void> {
  // Use the stored firstQuery, or accept one from the request body.
  const body = await readBody(req);
  if (session._hostOperation) { res.writeHead(409); res.end("Conversation operation in progress"); return; }
  let query = session.firstQuery?.trim() ?? "";
  try {
    const parsed = JSON.parse(body) as { query?: string };
    if (parsed.query) query = parsed.query.trim();
  } catch {}
  if (!query) { res.statusCode = 400; res.end("no query to generate title from"); return; }
  session.firstQuery = query;

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, generating: true }));

  // Generate asynchronously — the title will arrive via SSE.
  generateTitleAsync(session).catch((err) =>
    console.error(`[hub] generate-title error for ${session.id}:`, err)
  );
}

// subs=A:50,B:0 — sessionId:tail. tail>0 fresh-replays; tail=0 + since
// catches up missed frames via the monotonic id stream.
function permissionReplayFrame(session: Session, frame: string): string {
  if (parseFrameName(frame) !== "permission:request") return frame;
  return frame.replace(/^data: ([^\r\n]+)$/m, (_, json) => {
    const data = JSON.parse(json);
    const entry = session.pendingPermissions?.get(data.payload?.requestId);
    data.payload = { ...data.payload, pending: !!entry && entry.expiresAt > Date.now(), expiresAt: entry?.expiresAt };
    return "data: " + JSON.stringify(data);
  });
}

const recentSubscribers = new WeakMap<http.ServerResponse, Map<string, HistoryView>>();
type ShownHistory = { store: SessionStore; revision: number };
function recentConversationFrames(session: Session, frames: string[], view: HistoryView, prependBranch = false, shown?: ShownHistory) {
  const index = session.store?.getTranscript();
  // The bounded replay may have lost even the opening frame. Supply only
  // verified, still-live turn IDs, never matches based on a prompt's text.
  const timeline = session.isProcessing && frames === session.replay && responseTimelines.get(session);
  const live = timeline ? { epoch: timeline.epoch, users: new Map<string, string>() } : undefined;
  if (live) for (const p of session._tagPending ?? []) {
    const id = p.entryId && frames[p.idx] && replayFrameId(frames[p.idx]!);
    if (p.entryId && id) live.users.set(String(id), p.entryId);
  }
  const recent = desktopHistory(frames, parseFrameName, index, session.isProcessing, view, live);
  const meta = (name: string) => ({ source: session.id, ts: Date.now(), name });
  const out = prependBranch ? [sseFrame(meta('hub:branch-switched'), {})] : [];
  if (!shown || shown.store !== session.store || shown.revision !== shown.store.getRevision()) {
    out.push(sseFrame(meta('hub:conversation-history'), recent.metadata));
  } else if (recent.metadata.limited) {
    // The saved page is already visible. Report any diagnostic limit without
    // retransmitting the original text or disturbing pages opened meanwhile.
    const { context: _context, ...state } = recent.metadata;
    out.push(sseFrame(meta('hub:conversation-history'), state));
  }
  const activeQuery = session.isProcessing && latestDesktopQueries.get(session);
  if (activeQuery && !recent.frames.includes(activeQuery)) {
    const {meta: queryMeta, payload} = JSON.parse(activeQuery.slice(activeQuery.indexOf('\ndata: ') + 7).trimEnd());
    if (!payload?.entryId) {
      // Keep the original query identity, including its upload refs when
      // they fit, even if earlier durable messages contain identical text.
      if (Buffer.byteLength(activeQuery) <= 48 * 1024) out.push(activeQuery);
      else {
        const preview = {
          query: String(payload?.query ?? '').slice(0, 2048).replace(/[\uD800-\uDBFF]$/, ''),
          queryId: payload?.queryId, submittedAt: payload?.submittedAt, previewOnly: true,
        };
        const encode = (images?: unknown[]) => `id: ${replayFrameId(activeQuery)}\ndata: ${JSON.stringify({meta: queryMeta, payload: {...preview, images}})}\n\n`;
        // Never copy inline image bytes or another session's references into a preview.
        const refs: Array<{id: string; mimeType: string}> = [];
        if (Array.isArray(payload?.images)) for (const img of payload.images) {
          if (typeof img?.id === 'string' && img.id.startsWith(`${session.id}_img_`) && typeof img.mimeType === 'string') {
            refs.push({ id: img.id, mimeType: img.mimeType });
          }
        }
        const frame = encode(refs.length ? refs : undefined);
        out.push(Buffer.byteLength(frame) <= 48 * 1024 ? frame : encode());
      }
    }
  }
  out.push(...recent.frames.filter(f => !['hub:branch-switched', 'agent:queued', 'agent:queue-updated'].includes(parseFrameName(f))));
  if (recent.seal) out.push(sseFrame(meta('agent:processing-done'), {}));
  // A live consent request is a control, not historical detail. Retain its
  // original payload if the history window did not include it.
  const selected = new Set(recent.frames);
  for (const approval of session.pendingPermissions?.values() ?? []) {
    if (approval.expiresAt > Date.now() && approval.replayFrame && !selected.has(approval.replayFrame)) out.push(approval.replayFrame);
  }
  // Queue cards are live controls, not historical detail. A consumed query's
  // frame may have been replaced by its durable row, so old add/update frames
  // cannot tell us which cards still belong in the UI.
  if (!session.queuedItems?.size) return out;
  const queuedMeta = meta('agent:queued');
  const queue = Array.from(session.queuedItems.values(), item => ({ id: nextFrameId(), payload: { ...item, queueId: item.id } }));
  // Snapshot order, fields and sequence IDs before the writer can yield.
  // Serialize one item at a time, outside the history byte budget: the writer
  // chunks large frames without truncating editable text or attachment refs.
  return (function* () {
    yield* out;
    for (const { id, payload } of queue) {
      const meta = { ...queuedMeta, ts: payload.queuedAt ?? queuedMeta.ts };
      yield `id: ${id}\ndata: ${JSON.stringify({ meta, payload })}\n\n`;
    }
  })();
}

async function openSseMulti(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessions: Map<string, Session>,
  subsParam: string,
  sinceParam: string,
  mobile = false,
  pagedMobile = false,
): Promise<void> {
  const subs = subsParam.split(",").map((s) => {
    const [id, tailStr, cursor] = s.split(":");
    const tail = tailStr === "all" ? Infinity : Math.max(0, Number(tailStr ?? "50") || 0);
    return { id: id ?? "", tail: tailStr === 'recent' ? 1 : tail, recent: (!mobile || pagedMobile) && tailStr === 'recent', cursor: cursor !== undefined && /^\d+$/.test(cursor) ? Number(cursor) : undefined };
  }).filter((s) => s.id);

  const headerLast = req.headers["last-event-id"];
  const globalSince = Math.max(
    0,
    Number(Array.isArray(headerLast) ? headerLast[0] : headerLast ?? "") || 0,
    Number(sinceParam) || 0,
  );

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  // Swallow stream errors (e.g. a late write-after-end racing an end(),
  // or a client disconnect mid-replay) — without a listener,
  // errorOrDestroy escalates to an uncaught exception and kills the hub.
  // Attach before ANY writes: replay writes happen after the potentially
  // slow `await session._ensureBridge()`, during which the client may
  // disconnect.
  res.on("error", () => {});
  const writer = getSseWriter(res);
  writer.write(`: connected ${subs.length}\n\n`);

  const uniqueSubs = subs.filter((sub, index) => subs.findIndex(other => other.id === sub.id) === index)
    .map(sub => ({ ...sub, session: sessions.get(sub.id) }));
  // Count known subscriptions before any lazy restore yields, not just those
  // already attached to receive live frames. Missing IDs still get error frames.
  const remaining = new Set(uniqueSubs.flatMap(({ session }) => session ? [session] : []));
  let disconnected = false;
  let ending: Promise<void> | undefined;
  const cleanup = () => {
    disconnected = true;
    detachSseSubscription.delete(res);
    req.off("close", cleanup);
    res.off("close", cleanup);
    res.off("finish", cleanup);
    for (const session of remaining) session.sseClients.delete(res);
    remaining.clear();
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("finish", cleanup);
  const isOpen = () => !disconnected && !writer.closed && !res.writableEnded && !res.destroyed;
  const detach = (session: Session) => {
    session.sseClients.delete(res);
    if (remaining.delete(session) && !remaining.size && isOpen()) {
      ending = writer.flush().then(flushed => { if (flushed && isOpen()) res.end(); });
    }
  };
  detachSseSubscription.set(res, detach);
  const canAttach = (session: Session) => {
    if (!isOpen()) return false;
    if (!session._closed && !session._closing) return true;
    detach(session);
    return false;
  };
  const recentViews = new Map<string, HistoryView>();
  recentSubscribers.set(res, recentViews);
  const view: HistoryView = pagedMobile ? 'mobile' : 'desktop';
  await Promise.all(uniqueSubs.map(async ({ id, tail, recent, cursor, session }) => {
    const since = cursor ?? globalSince;
    if (!session) {
      const errFrame = `id: ${nextFrameId()}\ndata: ${JSON.stringify({ meta: { source: id, ts: Date.now(), name: "ui:error" }, payload: { message: "Session not found." } })}\n\n`;
      try { writer.write(errFrame); } catch {}
      const doneMeta = { source: id, ts: Date.now(), name: "hub:replay-done" };
      try { writer.write(`id: ${nextFrameId()}\ndata: ${JSON.stringify({ meta: doneMeta })}\n\n`); } catch {}
      return;
    }
    // Send keepalive before potentially-slow _ensureBridge so the
    // client's 500ms safety timer is reset and doesn't fire prematurely.
    if (tail > 0) {
      try { writer.write(`id: ${nextFrameId()}\ndata: ${JSON.stringify({ meta: { source: id, ts: Date.now(), name: "hub:replay-starting" } })}\n\n`); } catch { return; }
    }
    let shown: ShownHistory | undefined;
    // A saved native transcript is already authoritative for reading. Use
    // the same store/cursors as historyPage, before parsing the replay file
    // or waiting for backend setup. Legacy and cold empty sessions still
    // need the ordinary restore path to determine what can be shown.
    if (tail > 0 && recent && view === 'mobile' && session._ensureBridge && session.kind === 'agent'
        && session.backendId === 'ash' && !session._closing && !session._closed && isOpen()) {
      try {
        const store = openSavedSessionStore(session);
        const index = store?.getTranscript();
        if (store && index?.latest) {
          const meta = { source: id, ts: Date.now(), name: 'hub:conversation-history' };
          if (writer.write(sseFrame(meta, conversationHistoryWindow(index, view)))) shown = { store, revision: store.getRevision() };
        }
      } catch { /* Ordinary restore owns history recovery and error reporting. */ }
    }
    // Lazily create bridge + restore session data if needed.
    try {
      await session._ensureBridge?.();
      if (disconnected || res.writableEnded) return;
    } catch (err) {
      if (!(err instanceof BackendUnavailable)) {
        console.error(`[hub] _ensureBridge failed for ${id}:`, err);
        const errFrame = `id: ${nextFrameId()}\ndata: ${JSON.stringify({ meta: { source: id, ts: Date.now(), name: "ui:error" }, payload: { message: err instanceof Error ? err.message : "Failed to restore session data." } })}\n\n`;
        try { writer.write(errFrame); } catch {}
      }
      // Keep persisted history readable even when the remote backend cannot resume.
    }
    if (!canAttach(session)) return;
    let replayed: Promise<boolean> | undefined;
    if (tail > 0) {
      // Persist any text emitted since the last flush (an in-flight turn's
      // response-chunks accumulate in segmentText and are NOT in replay) so
      // a client connecting mid-turn sees the partial output instead of an
      // empty turn. Live clients already rendered the chunks and skip the
      // segment frame (hasReply/sawLiveSegment guard in the frontend).
      flushSegment(session);
      const bounded = recent && session.kind === 'agent' && !!session.store;
      if (bounded) recentViews.set(id, view);
      const start = bounded ? 0 : mobile ? mobileReplayStart(session.replay) : tail === Infinity || recent ? 0 : Math.max(0, session.replay.length - tail);
      if (mobile && !bounded) writer.write(sseFrame({ source: id, ts: Date.now(), name: 'hub:history-window' }, { recent: true, hasEarlier: start > 0 }));
      // Capture references before yielding; live frames are admitted after this
      // batch and must never also appear inside the historical source.
      const replay = bounded ? recentConversationFrames(session, session.replay, view, false, shown) : session.replay.slice(start);
      replayed = writer.replay((function* () {
        for (const frame of replay) yield permissionReplayFrame(session, mobile && !bounded ? mobileReplayFrame(frame) : frame);
      })());
      if (session.lastAgentInfo) {
        const meta = { source: id, ts: Date.now(), id: `hub:${id}:reemit:agent:info`, name: "agent:info" };
        try { writer.write(`id: ${nextFrameId()}\ndata: ${JSON.stringify({ meta, payload: session.lastAgentInfo })}\n\n`); } catch { return; }
      }
      for (const [name, payload] of [["session:title", { title: session.title }], ["shell:cwd-change", { cwd: session.cwd }], ["hub:capabilities", { readOnlyContext: !!session.backendUnavailable || !session.bridge || !!session.bridge.readOnlyContext, supportsCwdChange: !session.backendUnavailable && !!session.bridge?.supportsCwdChange, backendUnavailable: session.backendUnavailable }]] as const) {
        try { writer.write(sseFrame({ source: id, ts: Date.now(), name }, payload)); } catch { return; }
      }
      try { writer.write(sseFrame({ source: id, ts: Date.now(), name: "agent:request-status" }, session.lastRequestStatus ?? { phase: "clear" })); } catch { return; }
      // A reconnect can read the same synthetic terminal after a live compaction.
      const doneMeta = { source: id, ts: Date.now(), name: "hub:replay-done" };
      try { writer.write(sseFrame(doneMeta, { activity: session.isProcessing })); } catch { return; }
    } else if (since > 0) {
      const replay = session.replay;
      // Live and rebuilt frames have monotonic IDs. Restore checks the entire
      // sequence once: ordered endpoints alone cannot rule out a legacy gap.
      let start: number | null = null;
      if (!session._replayUnordered) {
        let lo = 0, hi = replay.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          const id = replayFrameId(replay[mid]!);
          if (id === null) break;
          if (id > since) hi = mid; else lo = mid + 1;
        }
        if (lo === hi) start = lo;
      }
      const missed = start !== null ? replay.slice(start) : replay.filter(line => {
        const id = replayFrameId(line);
        return id !== null && Number.isSafeInteger(id) && id > since;
      });
      if (missed.length) replayed = writer.replay(missed);
      try { writer.write(sseFrame({ source: id, ts: Date.now(), name: "agent:request-status" }, session.lastRequestStatus ?? { phase: "clear" })); } catch { return; }
    }
    if (!canAttach(session)) return;
    const native = session.bridge?.nativeTasks;
    if (native) {
      const tasks = native.list();
      try {
        writer.write(sseFrame({source:id, ts:Date.now(), name:'hub:task-sync'}, {epoch:native.epoch, ids:tasks.map(t => t.id)}));
        for (const task of tasks) writer.write(sseFrame({source:id, ts:Date.now(), name:'agent:task-update'}, task));
      } catch { return; }
    }
    session.sseClients.add(res);
    // Reserve the live subscription before yielding, but keep the badge if
    // the replay was only queued behind backpressure when the client left.
    if (replayed && await replayed && isOpen() && session.sseClients.has(res) && session.hasUnread) {
      session.hasUnread = false;
      session._onHostChange?.("read");
    }
  }));
  // Attach live subscriptions before waiting: events emitted during a slow
  // replay stay behind the captured history and its terminal marker.
  await (ending ?? writer.flush());
}

async function submit(req: http.IncomingMessage, res: http.ServerResponse, session: Session, validate: () => void, localDebug?: boolean): Promise<void> {
  const body = await readBody(req);
  let query = "";
  let images: Array<{ data: string; mimeType: string }> | undefined;

  // Parse JSON body
  let parsed: { delivery?: "queue" | "steer"; query?: string; images?: Array<{ data?: string; id?: string; mimeType: string }> };
  try {
    parsed = JSON.parse(body);
  } catch (err) {
    res.statusCode = 400;
    res.end(`invalid JSON: ${err instanceof Error ? err.message : err}`);
    return;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed.query !== undefined && typeof parsed.query !== "string")) { res.writeHead(400); res.end("invalid query"); return; }
  if (parsed.delivery !== undefined && parsed.delivery !== "queue" && parsed.delivery !== "steer") { res.writeHead(400); res.end("invalid delivery mode"); return; }
  query = parsed.query ?? "";
  // Image refs carried by the agent:query/agent:queued frames — replay after
  // restart rebuilds the user box from these, so they must reference the
  // persisted uploads/ files by id, not transient base64 data.
  let imageRefs: Array<{ id: string; mimeType: string }> | undefined;
  const staged: string[] = [];
  const discard = async () => {
    for (const result of await Promise.allSettled(staged.map(unlinkIfExists))) {
      if (result.status === 'rejected') console.error('[hub] upload rollback failed:', result.reason);
    }
  };
  if (parsed.images !== undefined && !Array.isArray(parsed.images)) {
    res.writeHead(400); res.end("invalid images"); return;
  }
  if (parsed.images?.length) {
    if (session.bridge.supportsImages === false) {
      res.writeHead(409); res.end("This backend does not support image submissions"); return;
    }
    try {
      let uploadNames: Promise<string[]> | undefined;
      // Wait for every write before rolling back a rejected batch.
      const results = await Promise.allSettled(parsed.images.map(async (img) => {
        if (img.data) {
          // Raw-data fallback (client upload failed): persist now so replay
          // frames can reference the file by id.
          const id = await persistSessionImage(session, img.data, img.mimeType, staged);
          return { image: { data: img.data, mimeType: img.mimeType }, ref: { id, mimeType: img.mimeType } };
        }
        if (typeof img.id === 'string' && img.id.startsWith(`${session.id}_img_`)) {
          const uploadsDir = path.join(SESSIONS_DIR, "uploads");
          const files = await (uploadNames ??= fs.promises.readdir(uploadsDir));
          const match = uploadFile(files, img.id);
          if (match) {
            const buf = await fs.promises.readFile(path.join(uploadsDir, match));
            return { image: { data: buf.toString("base64"), mimeType: img.mimeType }, ref: { id: img.id, mimeType: img.mimeType } };
          }
        }
        throw new Error("invalid image ref");
      }));
      const resolved = results.map(r => {
        if (r.status === 'rejected') throw r.reason;
        return r.value;
      });
      images = resolved.map(r => r.image);
      imageRefs = resolved.map(r => r.ref);
    } catch (err) {
      await discard();
      res.statusCode = 400;
      res.end(`invalid images: ${err instanceof Error ? err.message : err}`);
      return;
    }
  }

  if (!query.trim() && (!images || images.length === 0)) { res.statusCode = 400; res.end("empty"); return; }

  try {
    const tag = req.headers?.['x-alpha-submission'];
    const submissionId = typeof tag === 'string' && /^[\w-]{8,64}$/.test(tag) ? tag : undefined;
    const result = await submitQuery(session, query, images, imageRefs && { refs: imageRefs, staged }, validate, undefined, parsed.delivery, undefined, undefined, submissionId, localDebug);
    res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(result));
  } catch (err) { await discard(); res.writeHead(409); res.end(String(err)); }
}

async function submitQuery(session: Session, query: string,
  images?: Array<{ data: string; mimeType: string }>,
  uploads?: { refs: Array<{ id: string; mimeType: string }>; staged: string[] },
  beforeSubmit?: () => void,
  taskId?: string,
  delivery: "queue" | "steer" = "queue",
  settled?: (state: "completed" | "failed" | "cancelled", error?: string) => void,
  wake?: import('./services/extension-messages.js').Delivery,
  submissionId?: string,
  localDebug?: boolean | 'resume',
) {
  const meta = (name: string) => ({
    source: session.id,
    ts: Date.now(),
    id: `hub:${session.id}:${name}`,
    name,
  });

  return withContextLock(session, async () => {
    // Repair the previous turn before admitting a new one. Once an identical
    // prompt is emitted, a late snapshot cannot tell which attempt was saved.
    if (session.capture?.retryPending && !session.isProcessing && !session._hostOperation &&
        !session._closed && !session._closing && !session._contextBroken && !session.bridge.isProcessing?.()) {
      try { await session.capture.flush(); }
      catch { throw new Error('Previous turn could not be saved. Retry when history is available.'); }
      tagLastQueryFrame(session);
    }
    if (session._hostOperation) throw new Error("Conversation operation in progress");
    if (session.backendUnavailable) throw new BackendUnavailable(session.backendUnavailable);
    // Cancellation notifications are not tagged with a turn ID. A bridge can
    // report idle before emitting the old stop or before its promise settles.
    // Do not admit a direct OR queued message into that gap (cancel can also
    // discard the bridge's queue). No task receipt or new query has been made.
    const previous = directTurns.get(session);
    if (previous?.stopRequested || previous?.cancellationSent || stoppingQueued.has(session)) throw new Error("Previous reply is stopping; retry when it finishes.");
    session.bridge.assertCanSubmit?.();
    beforeSubmit?.();
    if (session._closed || session._closing) { throw new Error("session closed"); }
    if (session._contextBroken) { throw new Error("context recovery required; restart alpha before continuing this session"); }
    if (session.bridge.isProcessing?.() && !session.bridge.supportsQueue) { throw new Error("backend turn already in progress"); }
    // Queued and steering drafts may still be edited or withdrawn. Never use
    // them in the first turn's title request or persist them as firstQuery.
    const queued = !!session.bridge.isProcessing?.();
    // After admission the queue or replay owns the images, even if the HTTP response fails.
    const imageRefs = uploads?.refs;
    if (uploads) uploads.staged.length = 0;
    const isFirstTurn = !queued && !session.firstTurnDone;
    if (isFirstTurn) session.firstQuery = query;

    // Bump lastModified so this session moves to the top of the sidebar.
    session.lastModified = Date.now();

    const queueId = queued ? randomUUID() : undefined;
    if (taskId && queueId) session.collaboration?.bindQueue(taskId, queueId);
    if (queued) {
      (session.queuedItems ??= new Map()).set(queueId!, { id: queueId!, query, submissionId, queuedAt: session.lastModified,
        ...(imageRefs?.length ? { images: imageRefs } : {}) });
    }
    else if (taskId) session.collaboration?.start(taskId);
    let queryFrame: number | undefined;
    if (!queued) {
      session.isProcessing = true;
      session.hasUnread = false;
      session._cancelled = false;
      // A turn that ended in error without a flush leaves stale text in
      // segmentText (see submit()'s catch). Reset here so a fresh turn can
      // never inherit it.
      session.segmentText = "";
      session.segmentStartedAt = undefined;
      pushFrame(session, "agent:query", sseFrame(meta("agent:query"), { query, submissionId, ...(imageRefs?.length ? { images: imageRefs } : {}) }));
      queryFrame = session.lastFrameSeq;
      pushFrame(session, "agent:processing-start", sseFrame(meta("agent:processing-start"), {}));
    }

    // Safety timeout: if no agent activity (chunks, tool events) is seen for
    // the idle window, the agent is considered stuck and we force-push an error.
    // Large reasoning models (DeepSeek v4, o1-pro) can legitimately think for
    // many minutes, so a fixed wall-clock timeout is too aggressive. Instead we
    // use an idle timeout that resets on every activity signal.
    //
    // File-modifying tools (write_file, edit_file) suppress output-chunk events
    // during execution (the diff preview is shown up-front), so tool execution
    // can be a long idle stretch.  When tools are running the idle window is
    // widened to 10 min so large writes don't false-trigger.
    //
    // When the bridge reports isProcessing() but no activity events are seen,
    // we extend the window rather than immediately declaring it stuck (the
    // agent may be waiting on a slow API).  To prevent indefinite hangs, a
    // hard cap of 30 minutes of total idle time forces cancellation regardless.
    //
    // Reset toolsRunning at the start of a non-queued turn so stale counts from
    // a previous turn (e.g. crashed agent, missed tool-completed) don't keep
    // the window artificially wide.
    if (!queued) session.toolsRunning = 0;

    let rejectTimeout: ((err: Error) => void) | undefined;
    const timeout = new Promise<never>((_, reject) => { rejectTimeout = reject; });
    // Only arm the watchdog for the turn actually running now — a queued
    // submit returns immediately, and its watchdog starts on agent:queued-submit
    // (arming it here would clobber the currently-running turn's).
    const wdToken = queued ? undefined : startIdleWatchdog(session, (err) => rejectTimeout!(err));
    const cleanup = () => {
      if (wdToken !== undefined) stopIdleWatchdog(session, wdToken);
    };

    // Ash decodes {query, images} from a string. Quote object-shaped text in
    // the same envelope so a pasted JSON example stays literal, even on dequeue.
    const submitPayload = images?.length || (session.bridge.backendId === "ash" && /^\s*\{/.test(query))
      ? JSON.stringify({ query, images: images ?? [] })
      : query;

    if (previous?.debug) previous.debug.local = false;
    const turn: DirectTurn | undefined = queued ? undefined : { stopRequested: false, cancellationSent: false, taskId, workflowDelivery: wake?.id };
    if (turn && localDebug && !taskId && !wake && queryFrame !== undefined) turn.debug = { local: true, resumed: localDebug === 'resume', queryFrame };
    if (turn) directTurns.set(session, turn);
    let checkpointReady = false;
    const stillCurrent = () => !turn || directTurns.get(session) === turn;
    const submitted = session.bridge.submit(submitPayload, queueId, delivery, turn && wake);
    Promise.race([submitted, timeout])
      .then((result) => {
        cleanup();
        if (session._closed || session._closing) { settled?.("cancelled", "Conversation closed"); return; }
        if (result.stopReason === "queued" || result.stopReason === "steering") {
          const item = queueId ? session.queuedItems?.get(queueId) : undefined;
          if (!item) return; // Already consumed/withdrawn: never resurrect pending UI.
          item.delivery = result.stopReason === "steering" ? "steer" : "queue";
          pushFrame(session, "agent:queued", sseFrame({ ...meta("agent:queued"), ts: item.queuedAt ?? Date.now() },
            { query, queueId, submissionId, delivery: item.delivery, ...(imageRefs?.length ? { images: imageRefs } : {}) }));
          return;
        }
        const cancelled = result.stopReason === "cancelled" || !!turn?.cancellationSent;
        if (stillCurrent() && cancelled && !turn?.cancellationSent) routeEvent(session, { name: "agent:cancelled", payload: {} });
        settled?.(cancelled ? "cancelled" : "completed");
        if (taskId) session.collaboration?.finish(taskId, cancelled ? "cancelled" : "completed");
        if (!stillCurrent()) return;
        flushSegment(session);
        session.isProcessing = false;
        // Only mark unread if no one is watching (no active SSE client).
        session.hasUnread = session.sseClients.size === 0;
        pushFrame(session, "agent:processing-done", sseFrame(meta("agent:processing-done"), {}));
        _flushBuf(session.id);
        saveSessionMetaDebounced(session);
        // Flush under the context lock so it can't interleave with an automatic
        // compaction or a rewind replacing the kernel mid-snapshot.
        let debugSave: Promise<void> | undefined;
        if (session.capture) {
          const captured = withContextLock(session, async () => {
            const synced = await session.capture!.flush();
            await tagLastQueryFrame(session);
            return synced;
          });
          if (turn?.debug?.finish && !cancelled && result.stopReason === 'end_turn') {
            // A previous turn's auto-title may still be committing. Include the
            // pending write in this checkpoint; finish rechecks for newer work.
            debugSave = Promise.all([captured, _titleLocks.get(session)]).then(
              ([synced]) => {
                // An unchanged snapshot can still resolve successfully. Never
                // restart from an earlier turn, even for the same prompt text.
                const user = session.store?.getTranscript().latestUser;
                checkpointReady = synced && !!user && user === turn.debug?.savedUser;
              }, error => console.error('[self-debug] checkpoint failed:', error));
          } else captured.catch(err => console.error(`[hub] capture.flush failed for ${session.id}:`, err));
        }

        // For external conversations, persist completion only for a successful turn.
        // Cancellation may emit a terminal frame to settle the UI, not a title source.
        if (isFirstTurn && !session.firstTurnDone && (!isExternalConversationKind(session.kind) || !cancelled)) {
          session.firstTurnDone = true;
          if (!debugSave) generateTitleAsync(session).catch((err) =>
            console.error(`[hub] auto-title failed for ${session.id}:`, err)
          );
        }
        return debugSave;
      })
      .catch((err) => {
        const cancelled = !!(turn?.stopRequested || turn?.cancellationSent);
        const state = cancelled ? "cancelled" : "failed";
        const detail = cancelled ? undefined : String(err);
        settled?.(state, detail);
        if (taskId) session.collaboration?.finish(taskId, state, detail);
        cleanup();
        if (session._closed || session._closing || !stillCurrent()) return;
        if (queueId) {
          if (session.queuedItems?.delete(queueId)) {
            pushFrame(session, "agent:queued-done", sseFrame(meta("agent:queued-done"), { query, queueId, submissionId, dropped: true }));
          }
          return;
        }
        // Persist any text the agent emitted before the error so it survives
        // reload/replay — and MUST run before the error frame so the segment
        // renders before the error card. Without it, the leftover text would
        // also bleed into the next turn's first flush (stale segment bug).
        flushSegment(session);
        session.isProcessing = false;
        if (cancelled) {
          if (!turn?.cancellationSent) routeEvent(session, { name: "agent:cancelled", payload: {} });
        } else pushFrame(session, "agent:error", sseFrame(meta("agent:error"), { message: String(err) }));
        void withContextLock(session, async () => { await session.capture?.flush(); await tagLastQueryFrame(session); })
          .catch(e => console.error("[hub] error-turn capture failed:", e));
        _flushBuf(session.id);
        saveSessionMetaDebounced(session);
      }).finally(() => {
        turn?.debug?.finish?.(checkpointReady && stillCurrent() && !turn.stopRequested && !turn.cancellationSent);
        if (turn && stillCurrent()) directTurns.delete(session);
      });

    return { ok: true, queued, ...(queueId ? { queueId } : {}) };
  });
}

async function setThinking(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  session: Session,
): Promise<void> {
  const body = await readBody(req);
  if (session._hostOperation) { res.writeHead(409); res.end("Conversation operation in progress"); return; }
  let level = "", model: unknown, provider: unknown, fast: unknown;
  try {
    const parsed = JSON.parse(body);
    level = typeof parsed.level === "string" ? parsed.level.trim() : "";
    model = parsed.model; provider = parsed.provider; fast = parsed.codexFast;
    if (fast !== undefined && (typeof fast !== 'boolean' || 'level' in parsed || !model || !provider)) {
      res.writeHead(400); res.end('Invalid Fast mode selection'); return;
    }
  } catch {}
  if (fast === undefined && !level) { res.statusCode = 400; res.end("missing level"); return; }
  if (!session.bridge.setThinking) { res.statusCode = 501; res.end("bridge does not support setThinking"); return; }
  const current = session.bridge.getThinking?.();
  if (current && ((model !== undefined && model !== current.model) || (provider !== undefined && provider !== current.provider))) {
    res.statusCode = 409; res.end("Model changed; reopen the model picker"); return;
  }
  if (fast !== undefined && session.isProcessing) { res.writeHead(409); res.end('Wait for the current task to finish'); return; }
  try {
    if (typeof fast === 'boolean') {
      if (!session.bridge.setCodexFast || typeof current?.codexFast !== 'boolean') throw new Error('Fast mode unavailable for this model');
      session.bridge.setCodexFast(fast);
    } else {
      if (current && (!current.supported || (level !== "default" && !current.levels.includes(level)))) {
        res.statusCode = 400; res.end("Unsupported thinking level for this model"); return;
      }
      session.bridge.setThinking(level);
    }
  } catch (err) {
    res.statusCode = 400; res.end(String(err)); return;
  }
  saveSessionMetaDebounced(session);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, ...session.bridge.getThinking?.() }));
}

async function execCommand(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  session: Session,
): Promise<void> {
  const body = await readBody(req);
  if (session._hostOperation) { res.writeHead(409); res.end("Conversation operation in progress"); return; }
  let name = "", args = "";
  try {
    const parsed = JSON.parse(body) as { name?: string; args?: string };
    name = (parsed.name ?? "").trim();
    args = (parsed.args ?? "").trim();
  } catch {}
  if (!name) { res.statusCode = 400; res.end("missing name"); return; }
  if (!session.bridge.execCommand) {
    res.statusCode = 501; res.end("bridge does not support commands"); return;
  }
  session.lastModified = Date.now();
  // Echo the command into the stream so users see what they ran. Slash output
  // arrives back via ui:info / ui:error frames the bridge already forwards.
  // `command: true` marks the frame as a slash command (not a real turn) so
  // clients skip it when counting turns for rewind — the kernel gets no user
  // message for these, so counting them would misalign rewind-to-turn.
  const meta = (n: string) => ({
    source: session.id, ts: Date.now(),
    id: `hub:${session.id}:${n}`, name: n,
  });
  // Live child inspection/control is out of band. Echoing it as a query would
  // split the parent's current reply and record private steering instructions.
  if (name !== '/tasks') pushFrame(session, "agent:query", sseFrame(meta("agent:query"), { query: args ? `${name} ${args}` : name, command: true }));
  session._commandsRunning = (session._commandsRunning ?? 0) + 1;
  try { await session.bridge.execCommand(name, args); } catch (err) {
    pushFrame(session, "ui:error", sseFrame(meta("ui:error"), { message: String(err) }), { transient: true });
    res.writeHead(err instanceof ModelSwitchBusyError ? 409 : 500); res.end(`command failed: ${String(err)}`); return;
  } finally { session._commandsRunning = (session._commandsRunning ?? 1) - 1; }
  saveSessionMetaDebounced(session);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

async function autocomplete(
  res: http.ServerResponse,
  session: Session,
  buffer: string,
): Promise<void> {
  if (!session.bridge.autocomplete) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ items: [] }));
    return;
  }
  try {
    const items = (await session.bridge.autocomplete(buffer)) ?? [];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ items }));
  } catch (err) {
    res.statusCode = 500;
    res.end(`autocomplete failed: ${err instanceof Error ? err.message : err}`);
  }
}

function contextRevision(session: Session, messages: unknown[]): string {
  return createHash("sha256").update(JSON.stringify([session.store?.getActiveLeaf() ?? null, messages])).digest("hex");
}

function requireContextRevision(session: Session, messages: unknown[], revision: unknown): void {
  if (typeof revision !== "string" || revision !== contextRevision(session, messages)) {
    throw new ContextBusyError("Context changed; refresh before changing messages");
  }
}

// The frontend re-fetches the branch after every turn; spawning a git child
// process each time is wasteful, so cache per cwd with a short TTL.  The
// branch changing mid-TTL just means the badge lags a few seconds.
const GIT_BRANCH_CACHE_TTL_MS = 5_000;
const _gitBranchCache = new Map<string, { branch: string | null; ts: number }>();
const _gitBranchPending = new Map<string, Promise<string | null>>();

async function gitBranchEndpoint(res: http.ServerResponse, session: Session): Promise<void> {
  res.setHeader("Content-Type", "application/json");
  // The session can change directories while Git is running. Cache the result
  // for the directory we actually queried, not the session's later cwd.
  const cwd = session.cwd;
  const cached = _gitBranchCache.get(cwd);
  if (cached && Date.now() - cached.ts < GIT_BRANCH_CACHE_TTL_MS) {
    res.end(JSON.stringify({ branch: cached.branch }));
    return;
  }
  let pending = _gitBranchPending.get(cwd);
  if (!pending) {
    pending = currentBranch(cwd).catch(() => null).then(branch => {
      // Keep positive and negative results short-lived and bounded.
      if (_gitBranchCache.size > 500) _gitBranchCache.clear();
      _gitBranchCache.set(cwd, { branch, ts: Date.now() });
      _gitBranchPending.delete(cwd);
      return branch;
    });
    _gitBranchPending.set(cwd, pending);
  }
  const branch = await pending;
  if (!res.destroyed && !res.writableEnded) res.end(JSON.stringify({ branch }));
}

async function setModelEndpoint(req: http.IncomingMessage, res: http.ServerResponse, session: Session): Promise<void> {
  const body = await readBody(req);
  if (session._hostOperation || session._closing || session._closed) { res.writeHead(409); res.end('session busy or closing'); return; }
  let model: string;
  let provider: string | undefined;
  try {
    const parsed = JSON.parse(body) as { model?: unknown; provider?: unknown };
    if (typeof parsed.model !== "string" || !parsed.model) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid model" }));
      return;
    }
    model = parsed.model;
    provider = typeof parsed.provider === "string" ? parsed.provider : undefined;
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "invalid JSON" }));
    return;
  }

  if (!session.bridge.execCommand) {
    res.writeHead(409, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "session does not support model switching" }));
    return;
  }

  const target = provider ? `${model}@${provider}` : model;
  try { await session.bridge.execCommand("/model", target); }
  catch (err) { res.writeHead(err instanceof ModelSwitchBusyError ? 409 : 500); res.end(`model switch failed: ${String(err)}`); return; }

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, model, provider }));
}

async function setCwdEndpoint(req: http.IncomingMessage, res: http.ServerResponse, session: Session): Promise<void> {
  const body = await readBody(req);
  if (session._hostOperation) { res.writeHead(409); res.end("Conversation operation in progress"); return; }
  let cwd: string;
  try { cwd = JSON.parse(body).cwd; } catch { res.statusCode = 400; res.end("invalid body"); return; }
  if (!cwd || typeof cwd !== "string") { res.statusCode = 400; res.end("missing cwd"); return; }
  if (!session.bridge?.supportsCwdChange || !session.bridge.relayEvent) { res.writeHead(409); res.end("backend does not support changing cwd"); return; }
  try { if (!path.isAbsolute(cwd) || !(await fs.promises.stat(cwd)).isDirectory()) throw new Error(); }
  catch { res.writeHead(400); res.end("cwd must be an existing absolute directory"); return; }
  try {
    await withIdleContextLock(session, async () => {
      session.bridge.relayEvent!("shell:cwd-change", { cwd });
      session.cwd = cwd;
      await saveSessionMeta(session);
    });
  } catch (err) { res.writeHead(err instanceof ContextBusyError ? 409 : 500); res.end(String(err)); return; }

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}


function isContextPlaceholder(message: unknown): boolean {
  // Old branch rewrites could give a retained summary a real entry ID.
  // Its durable checkpoint marker, not its text, identifies it on reopen.
  const meta = (message as AgentMessage)?.meta;
  return meta?.hubPlaceholder === true || typeof meta?.ashubCheckpoint === 'string';
}

class ContextBusyError extends Error {}
function withIdleContextLock<T>(session: Session, fn: () => Promise<T>): Promise<T> {
  return withContextLock(session, async () => {
    if (session._hostOperation) throw new ContextBusyError("Conversation operation in progress");
    if (session._closing || session._closed) throw new ContextBusyError("session closing");
    if (session._contextBroken) throw new ContextBusyError("context recovery required; restart alpha before continuing this session");
    if (session.bridge.readOnlyContext) throw new ContextBusyError("backend context is read-only");
    // A stop can seal the UI before the submission settles. Its final
    // callbacks still own the replay tail, even if the bridge reports idle.
    if (session.isProcessing || directTurns.has(session) || session.bridge?.isProcessing?.()) throw new ContextBusyError("turn in progress");
    return fn();
  });
}

function withContextLock<T>(session: Session, fn: () => Promise<T>): Promise<T> {
  const prev = session.contextLock;
  let release!: () => void;
  session.contextLock = new Promise<void>((r) => { release = r; });
  const operation = prev.then(() => {
    session._historyWriterLifecycle?.shutdownSignal?.throwIfAborted();
    return fn();
  }).finally(release);
  // Register before waiting on the lock or on a bridge snapshot. Both can
  // defer the first store write until after the bridge leaves the session map.
  session._historyWriterLifecycle?.onOperationPending?.(operation);
  return operation;
}

/**
 * Resolve the tree leaf for a rewind target WITHOUT mutating anything.
 * Callers validate through this before touching the kernel so a synthetic
 * target slot fails fast instead of leaving kernel and tree out of sync.
 */
function resolveRewindLeaf(session: Session, newLength: number): string {
  if (!session.store || !session.capture) throw new Error("tree store not attached");
  if (newLength <= 0) return session.store.getRootId();
  // Walk back past invisible slots (system-note placeholders have a null
  // entry id and cannot be a tree leaf) to the last persisted entry.
  for (let i = newLength - 1; i >= 0; i--) {
    const leafId = session.capture.getEntryIdAt(i);
    if (leafId) return leafId;
  }
  // Every slot up to the target is a null placeholder (a compaction summary
  // and/or system notes).  The correct leaf is the entry just before the last
  // compaction — the last evicted message — not the root.  Returning the root
  // would orphan the pre-compaction history, so the next append/rebuild would
  // silently drop the evicted context ("rewind jumped back to the root node").
  const branch = session.store.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i]!;
    if (e.type === "compaction") return e.parentId;
  }
  return session.store.getRootId();
}

async function syncTreeAfterRewind(session: Session, newLength: number): Promise<void> {
  if (!session.store || !session.capture) return;
  const leafId = resolveRewindLeaf(session, newLength);
  session.store.setActiveLeaf(leafId);
  if (newLength <= 0) session.capture.resetTo([]);
  else session.capture.truncateTo(newLength);
}

/**
 * After a turn's capture.flush(), the user message that opened the turn has
 * a real tree entry id.  Broadcast it as an agent:query-tagged frame so
 * clients can address rewind targets by stable entryId instead of by
 * client-counted turn number (which drifts whenever the replay window is
 * truncated).  The replay file stays append-only (original query frame +
 * tag frame); the IN-MEMORY copy of the query frame is additionally patched
 * to carry the entryId, which keeps this scan from re-tagging frames on
 * later flushes and lets full-file rewrites persist the id inline.
 *
 * Queued turns finish back-to-back, so several query frames may be awaiting
 * a tag when one flush lands — tag them all.  Matching is by query text
 * against the kernel's real user messages (newest first): a turn that died
 * before reaching the kernel has no message and is dropped after
 * MAX_TAG_ATTEMPTS flushes; unaddressed frames cannot rewind from the UI.
 *
 * Scanning is incremental: _tagScanIdx watermarks the replay so each frame
 * is classified exactly once, instead of re-parsing the whole tail (down to
 * the last tagged query) on every turn-end flush.
 */
const MAX_TAG_ATTEMPTS = 3;

/** Migrate a complete, verifiable legacy replay before sending it to clients.
 * Position and existing IDs disambiguate identical queries. If the sequences
 * differ (e.g. an uncaptured failed turn), leave the replay untouched. */
function migrateLegacyQueryTags(session: Session): boolean {
  if (!session.store || session.backendId === "acp") return false;
  const queries: Array<{ index: number; line: number; lines: string[]; data: { payload: { query?: unknown; command?: boolean; entryId?: string } } }> = [];
  for (let index = 0; index < session.replay.length; index++) {
    const frame = session.replay[index]!;
    if (parseFrameName(frame) !== "agent:query") continue;
    const lines = frame.split("\n");
    const line = lines.findIndex(l => l.startsWith("data: "));
    if (line < 0) return false;
    try {
      const data = JSON.parse(lines[line]!.slice(6));
      if (data.payload?.command === true) continue;
      if (typeof data.payload?.query !== "string") return false;
      queries.push({ index, line, lines, data });
    } catch { return false; }
  }
  if (!queries.some(q => !q.data.payload.entryId)) return false;
  // Only legacy queries need a branch comparison. Use the current store,
  // never the messages handed to the bridge during its asynchronous setup.
  const store = session.store;
  const { messages, entryIds } = store.buildBranchWithIds();
  const visibleUsers = messages.flatMap((message, i) => message.role === "user" && !isSystemNoteMessage(message) && entryIds[i]
    ? [{ query: stripContextWrappers(extractText(message.content)).trim(), entryId: entryIds[i]! }] : []);
  // Older rich replays may include the full pre-compaction conversation.
  const fullUsers = store.getBranch().flatMap(entry => entry.type === "message"
    && entry.message.role === "user" && !isSystemNoteMessage(entry.message)
    ? [{ query: stripContextWrappers(extractText(entry.message.content)).trim(), entryId: entry.id }] : []);
  const users = [visibleUsers, fullUsers].find(candidate => queries.length === candidate.length
    && queries.every((q, i) => (q.data.payload.query as string).trim() === candidate[i]!.query
      && (!q.data.payload.entryId || q.data.payload.entryId === candidate[i]!.entryId)));
  if (!users) return false;
  for (let i = 0; i < queries.length; i++) {
    const q = queries[i]!;
    if (q.data.payload.entryId) continue;
    q.data.payload.entryId = users[i]!.entryId;
    q.lines[q.line] = "data: " + JSON.stringify(q.data);
    session.replay[q.index] = q.lines.join("\n");
  }
  return true;
}

// Project a commit immediately, before compaction can remove its capture slots.
// Only settlement sends the one final receipt with the complete reply bindings.
function tagLastQueryFrame(session: Session, commit?: { through: number; ids: readonly string[] }): void {
  const { capture, store } = session;
  if (!capture || !store || session._closed || session._historyWriterLifecycle?.shutdownSignal?.aborted) return;
  if (session._tagScanIdx === undefined) {
    // First scan for this session (fresh restore / replay just loaded):
    // one legacy backward pass establishes the settled boundary — everything
    // at or below the newest already-tagged query frame (or the first
    // unparseable one) is addressed and never re-examined.
    let floor = 0;
    for (let i = session.replay.length - 1; i >= 0; i--) {
      const f = session.replay[i]!;
      if (parseFrameName(f) !== "agent:query") continue;
      const dataLine = f.split("\n").find((l) => l.startsWith("data: "));
      if (!dataLine) { floor = i + 1; break; }
      try {
        const inner = JSON.parse(dataLine.slice("data: ".length));
        if (inner?.payload?.command === true) continue;
        if (inner?.payload?.entryId) { floor = i + 1; break; }
      } catch { floor = i + 1; break; }
    }
    session._tagScanIdx = floor;
    session._tagPending = [];
  }
  // Classify only frames appended since the last scan.
  for (let i = session._tagScanIdx; i < session.replay.length; i++) {
    const f = session.replay[i]!;
    if (parseFrameName(f) !== "agent:query") continue;
    const dataLine = f.split("\n").find((l) => l.startsWith("data: "));
    if (!dataLine) continue;
    try {
      const inner = JSON.parse(dataLine.slice("data: ".length));
      if (inner?.payload?.command === true) continue;
      if (inner?.payload?.entryId) continue; // already addressed
      session._tagPending!.unshift({
        idx: i,
        query: typeof inner?.payload?.query === "string" ? inner.payload.query : "",
        attempts: 0,
      });
    } catch { continue; }
  }
  session._tagScanIdx = session.replay.length;
  const pending = session._tagPending!;
  if (pending.length === 0) return;
  // Use the exact IDs and immutable messages from the completed capture.
  // A second bridge snapshot can fail or include a later same-text turn,
  // leaving a saved ID available for a subsequently rejected submission.
  const claimedIds = new Set<string>();
  // Fresh IDs cannot have been assigned in a previous flush. Only the
  // legacy/retry path needs to search the previously captured context.
  if (!commit && pending.some(p => !p.entryId)) for (const frame of session.replay) {
    if (parseFrameName(frame) !== "agent:query") continue;
    try {
      const line = frame.split("\n").find(l => l.startsWith("data: "));
      const payload = line ? JSON.parse(line.slice(6)).payload : undefined;
      if (typeof payload?.entryId === "string") claimedIds.add(payload.entryId);
    } catch { /* malformed legacy frame cannot claim an ID */ }
  }
  const tags: typeof pending = [];
  for (const p of pending) {
    if (p.entryId) {
      if (!commit) tags.push(p);
      continue;
    }
    if (commit && (replayFrameId(session.replay[p.idx]!) ?? Infinity) > commit.through) continue;
    // Both sequences are chronological: newest-frame ↔ newest-message
    // keeps distinct, identical prompts paired within this snapshot.
    for (let i = (commit ? commit.ids.length : capture.length()) - 1; i >= 0; i--) {
      const entryId = commit ? commit.ids[i] : capture.getEntryIdAt(i);
      if (!entryId || claimedIds.has(entryId)) continue;
      const entry = store.getEntry(entryId);
      if (entry?.type !== 'message' || entry.message.role !== 'user' || isSystemNoteMessage(entry.message)) continue;
      const m = entry.message;
      // Normalize before comparing: kernel user messages may carry a
      // <query_context> wrapper (shell_events injection) or arrive as a
      // multimodal content array (image parts join as empty strings,
      // leaving stray spaces) — strict equality would never match those
      // turns, silently keeping them on the legacy turn-number rewind.
      if (stripContextWrappers(extractText(m.content)).trim() !== p.query.trim()) continue;
      claimedIds.add(entryId);
      p.entryId = entryId;
      tags.push(p);
      break;
    }
  }
  // Repeated mid-turn checkpoints must neither consume retries nor finalize
  // response bindings. Receipt order stays chronological for older clients.
  if (!commit) session._tagPending = pending.filter(p => !p.entryId && ++p.attempts < MAX_TAG_ATTEMPTS);
  for (const { idx, query, entryId } of tags.reverse()) {
    if (!entryId) continue;
    // Patch the in-memory frame (same SSE id, entryId added to payload).
    // Verify frame identity first: pushTransientFrame evictions adjust the
    // watermark/pending indices on splice, but a belt-and-braces check here
    // guarantees a stale idx can never stamp an entryId onto an unrelated
    // frame (which would rewind the user to the wrong tree node).
    const f = session.replay[idx];
    if (f === undefined || parseFrameName(f) !== "agent:query") continue;
    const dataLine = f.split("\n").find((l) => l.startsWith("data: "));
    let queryId: string | undefined;
    if (dataLine) {
      let queryMatches = false;
      try {
        const inner = JSON.parse(dataLine.slice("data: ".length));
        const frameQuery = typeof inner?.payload?.query === "string" ? inner.payload.query : "";
        if (frameQuery.trim() === query.trim()) {
          queryMatches = true;
          const frameId = replayFrameId(f);
          queryId = inner.payload?.queryId ?? (frameId === null ? undefined : String(frameId));
          if (inner.payload?.entryId && inner.payload.entryId !== entryId) continue;
          // Only a fresh durable capture can authorize a debug handoff, not
          // the legacy text match against an older branch on a later flush.
          const debug = commit && directTurns.get(session)?.debug;
          if (debug && frameId === debug.queryFrame) debug.savedUser = entryId;
          if (!inner.payload?.entryId) {
            inner.payload = { ...inner.payload, entryId, queryId };
            const idLine = f.split("\n").find((l) => l.startsWith("id: "));
            const tagged = `${idLine ?? ""}\ndata: ${JSON.stringify(inner)}\n\n`;
            session.replay[idx] = tagged;
            if (latestDesktopQueries.get(session) === f) latestDesktopQueries.delete(session);
            if (queryId) linkSubmission(session.replay, queryId, entryId);
          }
        }
      } catch { /* leave frame as-is; the tag frame below still covers it */ }
      // Wrong frame at this index (a splice shifted the array after the
      // match) — drop the tag entirely rather than risk pairing it to a
      // different query client-side.
      if (!queryMatches) continue;
    }
    if (commit) continue;
    // Persist the binding with the existing append-only query receipt. A
    // reconnect can split one message into several segments with the same ID.
    const bindings = queryId && session.store ? bindResponses(session, idx, queryId, entryId) : undefined;
    pushFrame(session, "agent:query-tagged", sseFrame({
      source: session.id,
      ts: Date.now(),
      id: `hub:${session.id}:agent:query-tagged`,
      name: "agent:query-tagged",
    }, { query, entryId, queryId, ...(bindings && { bindings }) }));
  }
}

function bindResponses(session: Session, start: number, turnId: string, user: string) {
  const index = session.store?.getTranscript();
  if (!index) return;
  const rows = [];
  let id = index.latest;
  for (let i = 0; id && id !== user && i < 512; i++, id = index.before(id)) {
    const row = index.textEntry(id);
    if (row?.role === 'user') rows.length = 0;
    else if (row) rows.push(row);
  }
  if (id !== user || !rows.length) return;
  const bindings: {messageId:string; entryId:string; through:number; epoch:string}[] = [];
  let offset = 0, text = '', messageId = '';
  for (let i = start + 1; i < session.replay.length && rows.length; i++) {
    const frame = session.replay[i]!;
    const name = parseFrameName(frame);
    if (name === 'agent:processing-done' || name === 'agent:cancelled' || name === 'agent:error') break;
    if (name !== 'agent:response-segment' && name !== 'agent:query') continue;
    try {
      const {meta, payload} = JSON.parse(frame.slice(frame.indexOf('\ndata: ') + 7));
      if (name === 'agent:query' && payload.command) continue;
      const stamp = meta.timeline;
      if (stamp?.turnId !== turnId || stamp.offset !== offset || typeof payload.text !== 'string') break;
      if (text && stamp.messageId !== messageId) break;
      messageId = stamp.messageId;
      text += payload.text;
      offset += payload.text.length;
      const row = rows.at(-1)!;
      if (text === row.text || text === row.text + '\n') {
        bindings.push({messageId, entryId:row.id, through:stamp.seq, epoch:stamp.epoch});
        rows.pop();
        text = '';
      } else if (!row.text.startsWith(text)) break;
    } catch { break; }
  }
  return bindings.length ? bindings : undefined;
}

function synthesizeBranchFrames(
  session: Session,
  messages: unknown[],
  entryIds: (string | null)[] = [],
  knownReplay: string[] = [],
  interruptedReplies?: ReadonlyMap<string, InterruptedReply>,
): string[] {
  const frames: string[] = [];
  let seq = 0;
  const meta = (name: string) => ({
    source: session.id,
    ts: Date.now(),
    id: `hub:${session.id}:branch:${seq++}`,
    name,
  });
  frames.push(sseFrame(meta("hub:branch-switched"), {}));
  frames.push(sseFrame(meta("session:title"), { title: session.title }));

  const msgs = messages as (AgentMessage & { meta?: { ashubCheckpoint?: string } })[];
  let turnStarted = false;
  let userEntryId: string | null = null;
  let interrupted: InterruptedReply | undefined, restoredChars = 0;
  const subagents = subagentReplayState(knownReplay);
  const submitted = submissionTimes(knownReplay, parseFrameName);
  // A null entryId slot only marks a compaction summary when the tag system
  // is actually in use. Sessions without a tree store report all-null tags,
  // and their user messages are real messages, not summaries.
  const hasEntryIdTags = entryIds.some((id) => id !== null);

  const closeTurn = () => {
    if (!turnStarted) return;
    // Transport errors can leave a visible suffix outside the journal. Keep
    // it only when the retained messages agree with the exact replay prefix.
    if (interrupted && restoredChars >= 0) {
      const text = interrupted.text.slice(restoredChars);
      if (text.trim()) {
        frames.push(sseFrame(meta('agent:response-segment'), {text}));
        frames.push(sseFrame(meta(interrupted.terminal), interrupted.message ? {message:interrupted.message} : {}));
      }
    }
    frames.push(sseFrame(meta("agent:response-done"), {}));
    frames.push(sseFrame(meta("agent:processing-done"), {}));
    turnStarted = false;
    interrupted = undefined;
    restoredChars = 0;
  };

  for (let idx = 0; idx < msgs.length; idx++) {
    const m = msgs[idx]!;
    // System notes are invisible to the UI — never synthesize a user turn
    // or a compaction marker for them (a note carries a null entry-id
    // placeholder in new sessions and would otherwise match the marker
    // branch below).
    if (isSystemNoteMessage(m)) continue;
    if (((hasEntryIdTags && entryIds[idx] === null) || isContextPlaceholder(m)) && m.role === "user" && typeof m.content === "string") {
      closeTurn();
      userEntryId = null;
      const evictedCount = parseEvictedCount(m.content);
      const checkpoint = m.meta?.ashubCheckpoint ? session.store?.getEntry(m.meta.ashubCheckpoint) : undefined;
      const details = checkpoint?.type === "compaction" ? {
        checkpointId: checkpoint.id, compactedAt: checkpoint.timestamp, beforeTokens: checkpoint.tokensBefore,
        afterTokens: checkpoint.checkpoint?.diagnostics?.estimatedAfter,
        mode: checkpoint.checkpoint?.mode, elapsedMs: checkpoint.checkpoint?.diagnostics?.elapsedMs,
      } : {};
      frames.push(sseFrame(meta("hub:compaction-marker"), { evictedCount, summary: m.content, ...details }));
      continue;
    }
    if (m.role === "user") {
      closeTurn();
      userEntryId = entryIds[idx] ?? null;
      interrupted = userEntryId ? interruptedReplies?.get(userEntryId) : undefined;
      const images = extractImages(m.content);
      // Rebuilt replay should show the same query as live replay, not the
      // model-only context that the kernel freezes into the journal.
      const payload: Record<string, unknown> = { query: stripContextWrappers(extractText(m.content)) };
      if (images.length > 0) payload.images = images;
      // Stable rewind address: the tree entry this message is persisted
      // under.  Clients prefer it over the volatile client-counted turn.
      if (userEntryId) {
        payload.entryId = userEntryId;
        payload.submittedAt = submitted.get(userEntryId);
      }
      // Only a retained entry can identify a steer; repeated prompt text cannot.
      if (userEntryId && subagents.steeringEntries.has(userEntryId)) payload.steering = true;
      frames.push(sseFrame(meta("agent:query"), payload));
      frames.push(sseFrame(meta("agent:processing-start"), {}));
      turnStarted = true;
      continue;
    }
    if (m.role === "assistant") {
      const text = transcriptText('assistant', m.content);
      const tcs = m.tool_calls;
      // A legacy compacted branch can begin mid-turn. Its historical
      // activity still needs a terminal, even when there was no query frame.
      if (text || tcs?.length) turnStarted = true;
      if (text) {
        if (interrupted && restoredChars >= 0) {
          restoredChars = interrupted.text.startsWith(text, restoredChars) ? restoredChars + text.length : -1;
        }
        const delivery = isDeliveryReply(m, msgs[idx-1], msgs[idx-2]);
        frames.push(sseFrame(meta("agent:response-segment"), { text, entryId: entryIds[idx] ?? undefined, ...(delivery && {delivery:true}) }));
      }
      if (tcs && tcs.length > 0) {
        const groups = [{
          kind: "execute",
          tools: tcs.map((tc) => ({ name: tc.function?.name ?? "tool" })),
        }];
        frames.push(sseFrame(meta("agent:tool-batch"), { groups }));
        for (let i = 0; i < tcs.length; i++) {
          const tc = tcs[i]!;
          let rawInput: unknown = undefined;
          try { rawInput = tc.function?.arguments ? JSON.parse(tc.function.arguments) : undefined; } catch {}
          frames.push(sseFrame(meta("agent:tool-started"), {
            name: tc.function?.name ?? "tool",
            title: tc.function?.name ?? "tool",
            toolCallId: tc.id,
            kind: "execute",
            rawInput,
            batchIndex: i,
            batchTotal: tcs.length,
          }));
          if (userEntryId && tc.id) {
            const input = rawInput as { task?: unknown; tasks?: unknown } | undefined;
            if (tc.function?.name === 'spawn_agent' && Array.isArray(input?.tasks)) {
              for (const child of subagents.activeBatch(userEntryId, tc.id, input.tasks))
                frames.push(sseFrame(meta("subagent:started"), child));
            } else {
              const child = subagents.active(userEntryId, tc.id, tc.function?.name, input?.task);
              if (child) frames.push(sseFrame(meta("subagent:started"), child));
            }
          }
        }
      }
      continue;
    }
    if (m.role === "tool") {
      const content = typeof m.content === "string" ? m.content : extractText(m.content);
      const outcome = userEntryId && m.tool_call_id ? subagents.outcome(userEntryId, m.tool_call_id) : undefined;
      const exitCode = outcome ? outcome.cancelled || outcome.error !== undefined ? 1 : 0 : inferToolExitCode(content);
      frames.push(sseFrame(meta("agent:tool-completed"), {
        toolCallId: m.tool_call_id,
        exitCode,
        rawOutput: content,
        kind: "execute",
        ...outcome,
      }));
      continue;
    }
  }
  closeTurn();
  return frames;
}

/**
 * Infer a tool call's exit code from its persisted result content so branch
 * rebuilds after rewind or compaction keep failure marks instead of rendering
 * every historical tool call as ✓ success.
 *
 * agent-sh persists tool results as plain content: every failed call gets a
 * canonical "Error: " prefix (see agent-sh tool-protocol.ts recordResults
 * AND every built-in tool's error returns — e.g. `Error: old_text not
 * found…`).  The structured exitCode/isError fields never reach the
 * persisted message.  Bash output itself does NOT carry an "exit N" line
 * (executor.ts keeps the code out of `output`), so prefix sniffing is the
 * only reliable signal.
 */
function inferToolExitCode(content: string): number {
  return /^Error: /.test(String(content ?? "").trimStart()) ? 1 : 0;
}

async function publishCompaction(session: Session, messages: unknown[]): Promise<void> {
  if (session._closed) return;
  // The compactor changes the model projection, not the visible timeline.
  // Flush pending prose before placing the annotation so reconnect sees the
  // same order as live clients. The journal still owns model restoration.
  flushSegment(session);
  const checkpoint = session.store?.getEntry(session.store.getActiveLeaf());
  const summary = (messages[0] as AgentMessage | undefined)?.content;
  if (checkpoint?.type !== 'compaction' || typeof summary !== 'string') return;
  const name = 'hub:compaction-marker';
  pushFrame(session, name, sseFrame({source: session.id, ts: Date.now(), name}, {
    checkpointId: checkpoint.id, evictedCount: parseEvictedCount(summary),
    beforeTokens: checkpoint.tokensBefore, afterTokens: checkpoint.checkpoint?.diagnostics?.estimatedAfter,
    mode: checkpoint.checkpoint?.mode, elapsedMs: checkpoint.checkpoint?.diagnostics?.elapsedMs,
  }));
  await persistReplayFile(session.id, session.replay);
}

async function rebuildReplay(
  session: Session,
  messages: unknown[],
  entryIds: (string | null)[] = [],
  interruptedReplies?: ReadonlyMap<string, InterruptedReply>,
): Promise<void> {
  // Session closed (e.g. compaction hook fired after close): skip —
  // persisting rebuilt frames would recreate the deleted replay file.
  if (session._closed) return;
  if (interruptedReplies?.size && session.store) {
    const projected = new Set(entryIds);
    if ([...interruptedReplies.keys()].some(id => !projected.has(id))) {
      const visible = session.store.getHistoryEntries();
      const boundary = visible.findIndex(entry => projected.has(entry.id));
      // Compaction can hide earlier turns from the model without removing
      // them from the visible branch. Restore that journal prefix for replay
      // only. A mid-turn legacy boundary cannot safely split a partial reply.
      if (boundary > 0 && visible[boundary]!.message.role === 'user') {
        const prefix = visible.slice(0, boundary);
        if (prefix.some(entry => interruptedReplies.has(entry.id))) {
          messages = [...prefix.map(entry => entry.message), ...messages];
          entryIds = [...prefix.map(entry => entry.id), ...entryIds];
        }
      }
    }
  }
  const frames = synthesizeBranchFrames(session, messages, entryIds, session.replay, interruptedReplies);
  latestDesktopQueries.delete(session);
  responseTimelines.delete(session);
  session.replay = frames;
  session._replayUnordered = false;
  session.segmentText = "";
  session.segmentStartedAt = undefined;
  session.segmentSeq = 0;
  // The replay array was replaced wholesale — the transient-frame FIFO's
  // references are no longer in it, so reset the accounting.
  session._transientFrames = [];
  session._transientSize = 0;
  // Rebuilt frames carry their entryIds inline (or were deliberately left
  // untagged by the rebuild), so tagLastQueryFrame treats them as settled:
  // only frames pushed after this rebuild are tag candidates.
  session._tagScanIdx = frames.length;
  session._tagPending = [];
  for (const r of session.sseClients) {
    if (r.writableEnded) continue;
    const view = recentSubscribers.get(r)?.get(session.id);
    const window = view ? recentConversationFrames(session, frames, view, true) : frames.slice();
    void getSseWriter(r).replay(window);
  }
  // Terminal marker so clients can mount the rebuilt batch atomically.
  // Mirrors openSseMulti's replay-done: broadcast-only, never buffered or
  // persisted (the name is deliberately not in REPLAY_NAMES).
  // Synthetic terminals close the rendered history, not a live turn that
  // triggered compaction. Snapshot live activity at this replay boundary.
  pushFrame(session, "hub:replay-done", sseFrame({ source: session.id, ts: Date.now(), name: "hub:replay-done" }, { activity: session.isProcessing }));
  await persistReplayFile(session.id, frames);
}

/** The idle context lock is held throughout; failed durable commits restore
 * the kernel and capture. If rollback itself fails, refuse further writes. */
async function contextTransaction<T>(session: Session, operation: () => Promise<T>): Promise<T> {
  const old = await session.bridge.snapshot();
  if (old.readOnly) throw new ContextBusyError('Conversation history is read-only until a model is available');
  const leaf = session.store?.getActiveLeaf();
  const ids = session.capture ? old.messages.map((_, i) => session.capture!.getEntryIdAt(i)) : [];
  try { return await operation(); }
  catch (err) {
    try {
      await session.bridge.compact({ kind: "replace", messages: old.messages });
      if (leaf && session.store?.getActiveLeaf() !== leaf) session.store!.setActiveLeaf(leaf);
      session.capture?.resetTo(ids);
    } catch (rollbackError) {
      session._contextBroken = true;
      session._historyWriterLifecycle?.onRecoveryRequired?.();
      console.error("[hub] context rollback failed:", rollbackError);
    }
    throw err;
  }
}

async function applyBranchMessages(session: Session, leafId?: string, interruptedReplies?: ReadonlyMap<string, InterruptedReply>): Promise<void> {
  if (!session.store || !session.capture) throw new Error("tree store not attached");
  const view = await contextTransaction(session, async () => {
    const { messages, entryIds } = session.store!.buildBranchWithIds(leafId);
    await session.bridge.compact({ kind: "replace", messages: tagMessagesWithEntryIds(messages, entryIds) });
    const sanitized = await session.bridge.snapshot();
    session.store!.setActiveLeaf(leafId ?? session.store!.getActiveLeaf());
    const ids = readEntryIdTags(sanitized.messages);
    session.capture!.resetTo(ids);
    return {messages:sanitized.messages, ids};
  });
  await rebuildReplay(session, view.messages, view.ids, interruptedReplies);
}

function parseEvictedCount(summary: string): number {
  const m = summary.match(/(\d+)\s+message\(s\)\s+elided/);
  return m ? Number(m[1]) : 0;
}

// A cut through an assistant/tool message removes part of its owning turn;
// only whole, verified earlier turns may contribute display-only prose.
function interruptedReplayBeforeEntry(session: Session, entryId: string | null | undefined) {
  if (!entryId || !session.store) return;
  let owner: string | undefined;
  for (const entry of session.store.getBranch()) {
    if (entry.type === 'message' && entry.message.role === 'user' && !isSystemNoteMessage(entry.message) &&
        !isContextPlaceholder(entry.message) && !entry.message.meta?.ashubCheckpoint) owner = entry.id;
    if (entry.id === entryId) return owner ? interruptedRepliesBefore(session.replay, owner) : undefined;
  }
}

// All callers hold the idle context lock. Resolve the old ownership boundary
// before mutating the journal or truncating the capture slot map.
async function rewindContextToIndex(session: Session, toIndex: number) {
  if (session.store && session.capture) resolveRewindLeaf(session, toIndex);
  const interrupted = interruptedReplayBeforeEntry(session, session.capture?.getEntryIdAt(toIndex));
  const {result, messages, ids} = await contextTransaction(session, async () => {
    const result = await session.bridge.compact({ kind: "rewind", toIndex });
    // Snapshot failures must still roll back the rewind. Normal turns after
    // the last replace carry real entry IDs only in the capture slot map.
    const {messages} = await session.bridge.snapshot();
    await syncTreeAfterRewind(session, toIndex);
    const ids = session.capture ? messages.map((_, i) => session.capture!.getEntryIdAt(i)) : readEntryIdTags(messages);
    return {result, messages, ids};
  });
  await rebuildReplay(session, messages, ids, interrupted);
  return result;
}

/**
 * Rewind by stable tree entry id (preferred over client-counted turn
 * numbers, which drift whenever the replay window is truncated).
 * Semantically "drop this message and everything after it": the context
 * ends at the message's parent on the current timeline.
 */
async function rewindToEntry(res: http.ServerResponse, session: Session, entryId: string): Promise<void> {
  if (!session.store || !session.capture) { res.statusCode = 409; res.end("session has no tree store"); return; }
  const entry = session.store.getEntry(entryId);
  if (!entry) { res.statusCode = 404; res.end("entry not found"); return; }
  if (entry.type !== "message") { res.statusCode = 400; res.end("entry is not a message"); return; }
  const leafId = entry.parentId;
  try {
    const stats = await withIdleContextLock(session, async () => {
      // Resolve the no-op only after capture and while holding the same lock
      // that protects the commit. An in-flight turn may not be captured yet.
      await session.capture!.flush();
      if (session.store!.getActiveLeaf() === leafId) return null;
      // Old tabs can retain entry IDs after another window rewinds. Never
      // switch to an abandoned branch, but keep compacted original turns.
      if (!session.store!.getHistoryEntries().some(e => e.id === entryId)) {
        throw new ContextBusyError('This turn is no longer part of the conversation. Reload before rewinding.');
      }
      const interrupted = interruptedReplayBeforeEntry(session, entryId);
      // Apply the target branch BEFORE moving the active leaf: if the kernel
      // replace fails, the leaf still points at the branch the kernel contains.
      await applyBranchMessages(session, leafId, interrupted);
      return { leafId };
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, stats }));
  } catch (err) {
    res.statusCode = err instanceof ContextBusyError ? 409 : 500;
    res.end(`rewind failed: ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * Atomically find a user message by its turn number and rewind the context
 * to drop everything from that message onward.  This avoids the TOCTOU race
 * where the client fetches context then rewinds in two separate requests.
 *
 * Accepts { entryId } (preferred — stable across replay truncation) or
 * { turn } (legacy fallback for frames rendered before entryId tagging).
 */
async function rewindToTurn(req: http.IncomingMessage, res: http.ServerResponse, session: Session): Promise<void> {
  if (session.isProcessing) { res.statusCode = 409; res.end("cannot rewind while a turn is in progress"); return; }
  const body = await readBody(req);
  let turn: number;
  let revision: unknown;
  try {
    const parsed = JSON.parse(body) as { turn?: number; entryId?: string; revision?: unknown };
    revision = parsed.revision;
    if (typeof parsed.entryId === "string" && parsed.entryId) {
      return await rewindToEntry(res, session, parsed.entryId);
    }
    turn = Number(parsed.turn);
  } catch {
    res.statusCode = 400; res.end("invalid body"); return;
  }
  if (!Number.isInteger(turn) || turn < 0) {
    res.statusCode = 400; res.end("turn must be a non-negative integer"); return;
  }
  try {
    const stats = await withIdleContextLock(session, async () => {
      requireContextRevision(session, (await session.bridge.snapshot()).messages, revision);
      // Synchronize message slots before resolving the context-relative index.
      if (session.capture) { try { await session.capture.flush(); } catch {} }
      const snap = await session.bridge.snapshot();
      const msgs = snap.messages as Array<{ role?: string }>;
      // Count real turns only: synthetic user messages (compaction summaries,
      // drop placeholders) occupy slots with no tree entry, and system notes
      // (project-skills discovery, role:"user") are invisible to the UI — so
      // neither has a matching agent:query frame on the client, and counting
      // them would misalign the requested turn with the wrong message index.
      const isRealTurn = (i: number) =>
        msgs[i]?.role === "user"
        && !isSystemNoteMessage(msgs[i]) && !isContextPlaceholder(msgs[i])
        && (!session.capture || session.capture.getEntryIdAt(i) !== null);
      let seen = 0;
      let toIndex = -1;
      for (let i = 0; i < msgs.length; i++) {
        if (isRealTurn(i)) {
          if (seen === turn) { toIndex = i; break; }
          seen++;
        }
      }
      // The model context may have fewer turns than the display history.
      // No matching context-relative target is a no-op, never a replay cut.
      if (toIndex === -1) return null;
      return rewindContextToIndex(session, toIndex);
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, stats }));
  } catch (err) {
    res.statusCode = err instanceof ContextBusyError ? 409 : 500;
    res.end(`rewind-to-turn failed: ${err instanceof Error ? err.message : err}`);
  }
}

function invalidateSkillCaches(sessions?: Map<string, Session>): void { featuresFor(sessions).skills.invalidate(); }

function readLimitedBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0, failed = false;
    const fail = (error: Error) => { if (!failed) { failed = true; chunks.length = 0; reject(error); } };
    req.on('data', (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) { fail(Object.assign(Error('Upload too large'), { status: 413 })); return; }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks)); });
    req.on('error', fail); req.on('aborted', () => fail(Error('Upload cancelled')));
  });
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", () => resolve(""));
  });
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, root: string, urlPath: string): void {
  // Normalize and resolve to absolute path to prevent directory traversal
  const resolvedRoot = path.resolve(root);
  const filePath = path.resolve(path.join(resolvedRoot, urlPath));
  if (!filePath.startsWith(resolvedRoot + path.sep) && filePath !== resolvedRoot) {
    res.statusCode = 403; res.end(); return;
  }
  fs.stat(filePath, (statErr, st) => {
    if (statErr || !st.isFile()) { res.statusCode = 404; res.end("not found"); return; }
    const etag = `W/"${st.size}-${Math.floor(st.mtimeMs)}"`;
    const lastModified = st.mtime.toUTCString();
    // Vendor assets live under versioned directories (katex/fonts/…) — safe
    // to cache for a day.  Everything else revalidates (no-cache + ETag →
    // cheap 304s) so app updates take effect immediately.
    const cacheControl = urlPath.includes("/vendor/")
      ? "public, max-age=86400"
      : "no-cache";
    const inm = req.headers["if-none-match"];
    const ims = req.headers["if-modified-since"];
    const imsMs = typeof ims === "string" ? Date.parse(ims) : NaN;
    // HTTP dates have 1s resolution — compare at second granularity.
    const mtimeMs = Math.floor(st.mtimeMs / 1000) * 1000;
    if ((typeof inm === "string" && inm === etag) || (!inm && !Number.isNaN(imsMs) && imsMs >= mtimeMs)) {
      res.writeHead(304, { ETag: etag, "Last-Modified": lastModified, "Cache-Control": cacheControl });
      res.end();
      return;
    }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.statusCode = 404; res.end("not found"); return; }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME[ext] ?? "application/octet-stream",
        ETag: etag,
        "Last-Modified": lastModified,
        "Cache-Control": cacheControl,
      });
      res.end(data);
    });
  });
}

async function projectRolesEndpoint(req: http.IncomingMessage, res: http.ServerResponse, store: CustomSubagentStore, projectId: string, current: () => boolean, changed: () => void): Promise<void> {
  const send = (status: number, payload: object) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(payload));
  };
  const success = ({ revision, profiles }: ReturnType<CustomSubagentStore['read']>) => send(200,
    { projectId, revision, profiles: profiles.map(({ id, name, description, systemPrompt, tools, writeGrant }) => ({
      id, name, description, systemPrompt, tools,
      ...(writeGrant ? { writePaths: writeGrant.paths, writeRoot: writeGrant.root } : {}),
    })) });
  try {
    if (!current()) return send(404, { error: 'Project unavailable' });
    if (req.method === 'GET') return success(store.read(projectId));
    // The only creation path is a model proposal with explicit approval.
    if (req.method !== 'DELETE' && req.method !== 'PATCH') {
      res.setHeader('Allow', 'GET, DELETE, PATCH');
      return send(405, { error: 'Method not allowed' });
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return send(415, { error: 'Expected JSON' });
    const body = await readLimitedBody(req, 4096);
    let input: Record<string, unknown>;
    try { input = JSON.parse(body.toString('utf8')); } catch { return send(400, { error: 'Invalid JSON' }); }
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 3 ||
        !['projectId', 'revision', 'id'].every(field => Object.hasOwn(input, field))) return send(400, { error: 'Invalid role request' });
    // No await between scope revalidation, revision check and atomic write.
    if (input.projectId !== projectId || !current()) return send(409, { error: 'Current project changed' });
    const snapshot = store.mutate(projectId, input.revision, req.method === 'PATCH' ? { revoke: input.id } : { remove: input.id });
    changed();
    return success(snapshot);
  } catch (error) {
    if (error instanceof CustomSubagentError) return send(error.status, { error: error.message });
    if ((error as { status?: unknown }).status === 413) return send(413, { error: 'Profile request too large' });
    return send(503, { error: 'Custom subagent settings are unavailable' });
  }
}

async function unpinSession(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const body = await readBody(req);
  let id = "";
  try { id = JSON.parse(body).id; } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "invalid JSON" }));
    return;
  }
  await updatePinnedSessions(pinned => { pinned.delete(id); });
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

// Permission decision forwarded from client to bridge.
async function decidePermission(req: http.IncomingMessage, res: http.ServerResponse, sessions: Map<string, Session>): Promise<void> {
  try {
    const body = await readBody(req);
    const { requestId, outcome, sessionId, sessionWide, onceOnly } = JSON.parse(body) as Record<string, unknown>;
    if (!requestId || !outcome || !sessionId) {
      res.writeHead(400);
      res.end("missing parameters");
      return;
    }
    const session = sessions.get(String(sessionId));
    if (!session) {
      res.writeHead(404);
      res.end("session not found");
      return;
    }
    if (session._closing || session._closed) { res.writeHead(409); res.end("permission expired or already handled"); return; }
    // Ensure bridge is created — restored sessions are lazy-loaded.
    try { await session._ensureBridge?.(); } catch (err) {
      console.error(`[hub] decidePermission _ensureBridge failed:`, err);
      res.writeHead(500);
      res.end("failed to restore session");
      return;
    }
    if (session._closing || session._closed) { res.writeHead(409); res.end("permission expired or already handled"); return; }
    if (!session.bridge?.decidePermission) {
      res.writeHead(404);
      res.end("permission not supported");
      return;
    }
    if (outcome !== "approved" && outcome !== "denied") { res.writeHead(400); res.end("invalid outcome"); return; }
    const pending = session.pendingPermissions?.get(String(requestId));
    if (!pending || pending.deciding || pending.expiresAt <= Date.now()) { res.writeHead(409); res.end("permission expired or already handled"); return; }
    if (onceOnly === true && outcome === "approved" && pending.requiresDesktop) {
      res.writeHead(403); res.end("此请求需要在电脑端确认"); return;
    }
    pending.deciding = true;
    let decisionResult: void | PermissionOutcome;
    try {
      decisionResult = await session.bridge.decidePermission(String(requestId), String(outcome), sessionWide === true && onceOnly !== true);
    } finally {
      pending.deciding = false;
    }
    // A bridge can settle synchronously with a different outcome (deadline or ACP option).
    // Do not overwrite that result with the button the client pressed.
    const settled = pending.outcome ?? decisionResult ?? (session._closed ? "unconfirmed" : outcome);
    if (!pending.outcome) routeEvent(session, { name: "permission:resolved", payload: { requestId, outcome: settled } });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, outcome: settled }));
  } catch {
    res.writeHead(400);
    res.end("invalid request");
  }
}

// Upload a base64-encoded image. Returns { id: "img_xxx" } that can be
// referenced in the submit body's images array as { id: "...", mimeType: "..." }.
async function uploadImage(req: http.IncomingMessage, res: http.ServerResponse, sessions: Map<string, Session>): Promise<void> {
  let body: string;
  try {
    body = await readBody(req);
  } catch (err) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "failed to read body" }));
    return;
  }

  let parsed: { data?: string; mimeType?: string; sessionId?: string };
  try {
    parsed = JSON.parse(body);
  } catch (err) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `invalid JSON: ${err instanceof Error ? err.message : err}` }));
    return;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { res.writeHead(400); res.end("invalid upload"); return; }
  const { data, mimeType, sessionId } = parsed;
  if (!data || !mimeType) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "missing data or mimeType" }));
    return;
  }
  // sessionId is embedded in the output filename — reject anything that
  // doesn't look like a session id to keep the write inside uploadsDir.
  if (sessionId && !/^[0-9a-f]{4,32}$/i.test(sessionId)) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "invalid sessionId" }));
    return;
  }

  const session = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
  if (!session || session._closing || session._closed) { res.writeHead(404); res.end("session not found or closing"); return; }
  if (session._hostOperation) { res.writeHead(409); res.end("Conversation operation in progress"); return; }
  if (typeof data !== "string" || typeof mimeType !== "string" || !/^image\/(png|jpe?g|gif|webp)$/i.test(mimeType)) { res.writeHead(400); res.end("invalid image"); return; }
  try {
    const id = await persistSessionImage(session, data, mimeType);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id }));
  } catch (err) {
    res.writeHead(session._closing || session._closed ? 409 : 500);
    res.end(String(err));
  }
}

function persistSessionImage(session: Session, data: string, mimeType: string, staged?: string[]): Promise<string> {
  if (session._closing || session._closed) return Promise.reject(new Error("session closing"));
  const write = persistImageData(session.id, data, mimeType, staged).then(id => {
    if (session._closing || session._closed) throw new Error("session closing");
    return id;
  });
  (session._uploads ??= new Set()).add(write);
  void write.finally(() => session._uploads!.delete(write)).catch(() => {});
  return write;
}

// Persist a base64 image into uploads/ with a session-prefixed id (same
// naming as uploadImage, so cleanup on session delete covers it). Used by
// submit() when the client sends raw data instead of an uploaded id.
async function persistImageData(sessionId: string, data: string, mimeType: string, staged?: string[]): Promise<string> {
  if (typeof data !== 'string' || typeof mimeType !== 'string' || !/^image\/(png|jpe?g|gif|webp)$/i.test(mimeType)) throw new Error("unsupported image type");
  const uploadsDir = path.join(SESSIONS_DIR, "uploads");
  await fs.promises.mkdir(uploadsDir, { recursive: true });
  const baseId = `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const id = `${sessionId}_${baseId}`;
  const ext = mimeType.split("/")[1]!.toLowerCase().replace("jpeg", "jpg");
  const file = path.join(uploadsDir, `${id}.${ext}`);
  const handle = await fs.promises.open(file, 'wx');
  try {
    try { await handle.writeFile(Buffer.from(data, 'base64')); }
    finally { await handle.close(); }
  } catch (error) {
    // Exclusive creation succeeded: even a short write belongs to this request.
    await unlinkIfExists(file);
    throw error;
  }
  staged?.push(file);
  return id;
}

// Match the entire upload ID, excluding only the stored image extension.
function uploadFile(names: string[], id: string): string | undefined {
  return names.find(name => name.startsWith(id + '.') && name.lastIndexOf('.') === id.length);
}

async function serveUpload(res: http.ServerResponse, id: string): Promise<void> {
  if (!/^[0-9a-z_]+$/i.test(id)) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "invalid image id" }));
    return;
  }
  const uploadsDir = path.join(SESSIONS_DIR, "uploads");
  let match: string | undefined;
  try {
    match = uploadFile(await fs.promises.readdir(uploadsDir), id);
  } catch { /* dir missing */ }
  if (!match) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }
  const ext = match.split(".").pop()?.toLowerCase() ?? "png";
  const types: Record<string, string> = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
  const buf = await fs.promises.readFile(path.join(uploadsDir, match));
  res.writeHead(200, {
    "Content-Type": types[ext] ?? "application/octet-stream",
    // Ids are unique per upload — the content at this URL never changes.
    "Cache-Control": "public, max-age=31536000, immutable",
  });
  res.end(buf);
}

async function listPinnedSessions(res: http.ServerResponse): Promise<void> {
  const pinned = await loadPinnedSessions();
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ pinned: [...pinned] }));
}

async function togglePin(req: http.IncomingMessage, res: http.ServerResponse, session: Session): Promise<void> {
  if (req.method === "POST") {
    // Drain the (ignored) body so the client's request completes cleanly.
    try { await readBody(req); } catch {}
  }
  const pinned = await updatePinnedSessions(pinned => {
    if (session._hostOperation || session._closing || session._closed) return;
    if (pinned.has(session.id)) pinned.delete(session.id);
    else pinned.add(session.id);
  });
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ pinned: pinned.has(session.id) }));
}

/** Project membership is checked on every call, including after lazy restore. */
function conversationAccess(sourceId: string, sessions: Map<string, Session>, projects: ProjectStore, tasks?: CollaborationTasks): ConversationAccess {
  return createConversationAccess(sourceId, { sessions, projects, tasks, tasksDirectory: path.join(SESSIONS_DIR, "collaboration"), withContextLock, submitQuery, turnBinding,
    publishQueue(session, name, payload) {
      const queuedAt = name === 'agent:queued' ? (payload as QueuedMessage | undefined)?.queuedAt : undefined;
      pushFrame(session, name, sseFrame({source: session.id, ts: queuedAt ?? Date.now(), name}, payload));
      session._onHostChange?.("queue-updated");
    },
  });
}

/** Bind source identity at composition; extensions cannot choose a different actor. */
function hostAccess(sourceId: string, sessions: Map<string, Session>, projects: ProjectStore, opts: HubOpts, operations: HostOperations, deleting: () => boolean): HostAccess {
  const service = sessionServices.get(sessions) ?? new SessionService({ busy: sessionBusy, thinking: sessionThinkingLevel });
  return createHostAccess(sourceId, { sessions, projects, operations, signal: opts.signal, deleting,
    busy: sessionBusy, describe: service.describe, version: () => service.events.version(), writeNetworkPolicy: service.writeNetworkPolicy,
    sessionThinkingLevel, expandHome, withContextLock, setSessionTitle, saveSessionMeta,
    create: (cwd, setup) => createSession(sessions, opts, cwd, undefined, 'agent', setup),
    archive: id => archiveSessionById(sessions, id), delete: (id, approved) => deleteSession(sessions, id, approved),
  });
}
