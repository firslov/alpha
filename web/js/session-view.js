import { effect, signal } from '../vendor/signals-core.js';
import { conversationEntries } from './extensions/entry-state.js';
import { getSession } from './store.js';
import { hydrateImages } from './stream/reply.js';
import { resetActivity, disposeActivity, activityEvent, beginActivityFrame, mergeActivityAtReplayBoundary } from "./stream/activity.js";
import { handlers, onReplayDone, hidePageLoader, seedSessionInfo, REPLAY_FLUSH_DELAY } from "./sse.js";
import { activeSessionId, registerSession, unregisterSession, subscribeSession, unsubscribeSession, resyncSession, sessionProjectWorker } from "./session-manager.js";
import { compactReasoning } from "./stream/compact.js";
import { forceScrollBottom } from "./stream/scroll.js";
import { hideUsage } from "./stream/renderers.js";
import { discardPendingThinking, resumeLiveThinking } from "./stream/thinking.js";
import { createLiveOutputState } from "./stream/live-output.js";
import { ConversationHistory, captureTranscriptAnchor, restoreTranscriptAnchor } from "./conversation-history.js";

import { STATE_DEFAULTS } from "./state.js";
import { t, lang, scanI18n } from "./i18n.js";

const parseId = () =>
  (location.pathname.match(/^\/([0-9a-f]{4,32})\/?$/) ?? [])[1] ?? "";

const SCROLL_SLOP = 40;

class SessionView extends HTMLElement {
  workerMode = signal(undefined);
  backendAvailability = signal(undefined);

  get backendUnavailable() { return this.backendAvailability.value; }

  get projectWorker() { return sessionProjectWorker(this.id) === true; }
  get projectWorkerPending() { return sessionProjectWorker(this.id) === undefined; }

  connectedCallback() {
    this.id = this.getAttribute("session-id") || parseId();
    this.agentInfo = { name: "", model: "", provider: "", thinkingLevel: "", thinkingSupported: false };
    this.files = { expandedDirs: new Map() };
    // Registration can synchronously activate the first view. Both paths
    // share the same one-shot initializer, set before registration.
    this._initialized = false;
    this._metadataStarted = false;
    registerSession(this);
    if (!this._deferSubscribe || !this.id) this.initialize();
    if (this.id && activeSessionId.peek() === this.id) this.activateDeferred();
  }

  initialize() {
    if (this._initialized) return;
    this._initialized = true;
    this.initStreamShell();
    if (this.usageStripEl) this.usageStripEl.hidden = false;
    if (!this.id) { hidePageLoader(); return; }
    this.enterReplayMode();
    subscribeSession(this.id);
  }

  activateDeferred() {
    this.initialize();
    if (!this.id || this._metadataStarted) return;
    this._metadataStarted = true;
    const info = getSession(this.id) ?? this._startupInfo;
    this._startupInfo = undefined;
    if (info) this.applyStaticInfo(info);
    else void this.seedStaticInfo();
  }

  applyStaticInfo(info) {
    this.workerMode.value = info.projectWorker === true;
    // SSE capabilities are authoritative, including a live false value.
    seedSessionInfo(this, this.backendAvailability.peek() === undefined ? info : { ...info, readOnlyContext: false });
  }

  async seedStaticInfo() {
    // Metadata belongs to this mounted view, not to the stream shell that
    // resync may replace while the read is in flight.
    const read = new AbortController();
    this._metadataRead = read;
    const { signal } = read;
    try {
      const r = await fetch('/sessions', { signal });
      if (!r.ok) return;
      const list = await r.json();
      if (!this.isConnected || signal.aborted || this._metadataRead !== read) return;
      // Prefer the current store over a snapshot that started before it updated.
      const info = getSession(this.id) ?? (Array.isArray(list) ? list.find(s => s?.instanceId === this.id) : null);
      if (info) this.applyStaticInfo(info);
    } catch {}
    finally { if (this._metadataRead === read) this._metadataRead = undefined; }
  }

  initStreamShell() {
    resetActivity(this);
    discardPendingThinking(this);
    this.controller = new AbortController();

    const tpl = document.getElementById("session-view-tpl");
    this.appendChild(tpl.content.cloneNode(true));
    // Template content isn't scanned by initial scanI18n — rescan now
    scanI18n(this);
    this.streamEl = this.querySelector(".session-stream");
    this.emptyStateEl = this.querySelector(".stream-empty");
    const prompt = this.querySelector('.stream-empty-prompt');
    const hintsEl = this.querySelector('.stream-empty-hints');
    const hintsReady = signal(false);
    if (hintsEl) setTimeout(() => { hintsReady.value = true; }, 800);
    this.entryCopyDispose?.();
    this.entryCopyDispose=effect(()=>{
      const worker = this.projectWorker;
      const pending = this.projectWorkerPending;
      const entry = worker ? null : conversationEntries.value.find(e=>e.sessionId===this.id);
      lang.value;
      const external = !!this.kind && this.kind !== "agent";
      const legacyCopy = this.kind === 'antigravity';
      const backendLabel = external ? getSession(this.id)?.backendLabel || (legacyCopy ? t('new.antigravity') : this.kind) : undefined;
      if (prompt) {
        prompt.hidden = worker || pending;
        prompt.style.display = prompt.hidden ? 'none' : '';
      }
      if (hintsEl) hintsEl.hidden = worker || pending || !hintsReady.value;
      for(const [selector,key,value] of [
        ['.welcome-title',worker ? 'project.worker.title' : 'welcome.title',entry?.label ?? (worker ? undefined : backendLabel)],
        ['.welcome-description',worker ? 'project.worker.description' : pending ? 'project.worker.loading' : legacyCopy ? 'antigravity.session.hint' : 'welcome.description',entry?.description ?? (external && !worker && !pending && !legacyCopy ? '' : undefined)],
      ]){
        const el=this.emptyStateEl?.querySelector(selector);if(!el)continue;
        if(value!==undefined){el.removeAttribute('data-i18n');el.textContent=value;}
        else{el.setAttribute('data-i18n',key);el.textContent=t(key);}
      }
      this.emptyStateEl?.classList.toggle('plugin-conversation-empty',!!entry);
    });
    this.loadingEl = this.querySelector(".stream-loading");
    this.pillEl = this.querySelector(".scroll-pill");
    this.usageStripEl = this.querySelector(".usage-strip");
    this.usageEl = this.querySelector(".chat-usage");
    this.branchEl = this.querySelector(".usage-location");
    this.modelEl = this.querySelector(".usage-model-balance");
    this.balanceEl = this.querySelector(".usage-model-balance");
    this.modelPickerEl = this.querySelector(".model-picker");
    this.cwdEl = this.querySelector(".usage-location");

    this.state = { ...STATE_DEFAULTS,
      cwd: this.state?.cwd ?? STATE_DEFAULTS.cwd,
      contextWindow: this.state?.contextWindow ?? STATE_DEFAULTS.contextWindow,
      isSubmitting: this.state?.isSubmitting ?? false,
      readOnlyContext: this.state?.readOnlyContext ?? false,
    };
    this.reply = { current: null, text: "", pendingChunkRender: false, liveSegment: false };
    this.thinking = { el: null, block: null };
    this.toolGroup = { current: null };
    this.liveOutput = createLiveOutputState();
    this.shellBlock = { current: null };
    this._subagent = null;
    this._subagentBlock = null;
    // These indexes refer to DOM nodes from the previous stream shell.
    this._saBlocksByCallId?.clear();
    this._saBlocksBySaId?.clear();
    this._nativeTasks = null;
    this._swarms?.clear();
    this._pendingSwarmCalls?.clear();
    this.scroll = { stickToBottom: true, lastSeen: 0 };
    this.replayFlushTimer = null;

    const ac = this.controller.signal;
    this.streamEl.addEventListener("scroll", () => this.captureScrollPosition(), { signal: ac, passive: true });
    // Composer/status and window resizing can change the gap without a scroll event.
    if (typeof ResizeObserver === "function") {
      const streamSize = new ResizeObserver(() => {
        if (!ac.aborted) this.captureScrollPosition();
      });
      streamSize.observe(this.streamEl);
      ac.addEventListener("abort", () => streamSize.disconnect(), { once: true });
    }
    this.pillEl?.addEventListener("click", () => {
      const hadFocus = document.activeElement === this.pillEl;
      forceScrollBottom(this);
      if (hadFocus) this.streamEl.focus({ preventScroll: true });
    }, { signal: ac });
    prompt?.addEventListener("click", () => {
      if (!this.projectWorker && !this.projectWorkerPending) document.getElementById("query")?.focus();
    }, { signal: ac });

    // Hint chips: click to fill input and submit
    if (hintsEl) {
      hintsEl.querySelectorAll(".hint-chip").forEach((chip) => {
        chip.addEventListener("click", () => {
          if (this.projectWorker || this.projectWorkerPending) return;
          // Localized query: prefer data-query-{lang}, fall back to data-query.
          const query = (lang.value === "zh" ? chip.dataset.queryZh : chip.dataset.queryEn) || chip.dataset.query;
          if (!query) return;
          const q = document.getElementById("query");
          if (q) {
            q.value = query;
            q.focus();
            q.dispatchEvent(new Event("input", { bubbles: true }));
            // Trigger submit via Enter key event
            q.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
          }
        }, { signal: ac });
      });
    }
  }

  captureScrollPosition({ beforeHide = false } = {}) {
    const el = this.streamEl;
    const scroll = this.scroll;
    if (!scroll || this.hidden || !el?.clientHeight) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    // Preserve an actual bottom anchor across hidden layout changes, even without new output.
    if (beforeHide) {
      scroll.pendingBottom = distance <= 1;
      this._historyHiddenAnchor = this.conversationHistory && captureTranscriptAnchor(this);
    }
    const stick = distance <= SCROLL_SLOP;
    scroll.stickToBottom = stick;
    if (this.pillEl) {
      const hidden = beforeHide || !!this.state?.replaying || stick;
      if (this.pillEl.hidden !== hidden) {
        if (stick && !beforeHide && document.activeElement === this.pillEl) {
          el.focus({ preventScroll: true });
        }
        this.pillEl.hidden = hidden;
      }
    }
  }

  resync({ force = false } = {}) {
    if (!this.id || !this.streamEl) return;
    if (this.replayFlushTimer) { clearTimeout(this.replayFlushTimer); this.replayFlushTimer = null; }
    this.controller?.abort();
    this.clearConversationHistory();
    globalThis.AsHubConversationPresentation.resetCompactions(this);
    this._todoBlock = null; // let any pending sticky watcher exit
    this.innerHTML = "";
    this.initStreamShell();
    this.enterReplayMode();
    resyncSession(this.id);
  }

  clearConversationHistory() {
    this.conversationHistory?.dispose();
    this.conversationHistory = null;
    this._historyReplayAnchor = this._historyHiddenAnchor = null;
    this._historyChangedWhileHidden = false;
    this._awaitingHistoryMetadata = false;
    this._historyReplay = false;
  }

  beginReconnectReplay() {
    if (!this._awaitingHistoryMetadata && this.conversationHistory) {
      this._historyReplayAnchor = this._historyHiddenAnchor ?? captureTranscriptAnchor(this);
    }
    this.conversationHistory?.pause();
    this._awaitingHistoryMetadata = true;
    this.resetForBranchSwitch({ preserveHistory: true });
    this.enterReplayMode();
  }

  receiveConversationHistory(payload) {
    if (!payload || !this.streamEl) return;
    const previous = this.conversationHistory;
    const boundary = typeof payload.boundary === 'string' ? payload.boundary : null;
    const sameBoundary = this._awaitingHistoryMetadata && previous && boundary && previous.boundary === boundary;
    if (!this.state.replaying) {
      if (!this._awaitingHistoryMetadata) this.resetForBranchSwitch();
      this.enterReplayMode();
    }
    if (!sameBoundary) this.clearConversationHistory();
    this._awaitingHistoryMetadata = false;
    if (!sameBoundary) {
      this.conversationHistory = new ConversationHistory(this, payload);
      if (Array.isArray(payload.context)) this.conversationHistory.addMessages(payload.context);
    } else previous.resume(payload);
    if (payload.context?.length) this.hasHistory = true;
    this._historyReplay = true;
    const root = this.conversationHistory.root;
    this.streamEl.insertBefore(root, this.loadingEl);
  }

  restoreHistoryOnReveal() {
    const scroll = this.scroll;
    if (!scroll || this.state?.replaying || this._awaitingHistoryMetadata || this.hidden) return;
    const anchor = this._historyReplayAnchor ?? (this._historyChangedWhileHidden && this._historyHiddenAnchor);
    if (anchor && restoreTranscriptAnchor(this, anchor)) scroll.pendingBottom = false;
    this._historyReplayAnchor = this._historyHiddenAnchor = null;
    this._historyChangedWhileHidden = false;
    if (!scroll.pendingBottom) this.captureScrollPosition();
  }

  resetForBranchSwitch({ preserveHistory = false } = {}) {
    if (!preserveHistory) this.clearConversationHistory();
    resetActivity(this);
    globalThis.AsHubConversationPresentation.resetCompactions(this);
    discardPendingThinking(this);
    const wasReplaying = this.state.replaying;
    if (this.streamEl) {
      // Permission-card countdown/confirm timers would keep firing on
      // detached nodes after the stream is cleared — disarm them first.
      for (const card of this.streamEl.querySelectorAll(".permission-card")) {
        clearInterval(card._timer);
        card._disarm?.();
      }
      this.streamEl.innerHTML = "";
      // Replay resets must keep the welcome and loading nodes connected.
      // Their listeners belong to this view and remain valid after reattachment.
      if (this.emptyStateEl) this.streamEl.appendChild(this.emptyStateEl);
      if (this.loadingEl) this.streamEl.appendChild(this.loadingEl);
      // Reset the compaction cursor — a stale value larger than the new
      // child count would make compactReasoning early-return forever.
      this.streamEl._compactedUntil = 0;
    }
    this._replayFrag = null;
    this.state = { ...STATE_DEFAULTS,
      cwd: this.state?.cwd ?? STATE_DEFAULTS.cwd,
      contextWindow: this.state?.contextWindow ?? STATE_DEFAULTS.contextWindow,
      isSubmitting: this.state?.isSubmitting ?? false,
      readOnlyContext: this.state?.readOnlyContext ?? false,
    };
    this.state.replaying = wasReplaying; // preserve replay mode across branch resets
    this.reply = { current: null, text: "", pendingChunkRender: false, liveSegment: false };
    this.thinking = { el: null, block: null };
    this.toolGroup = { current: null };
    this.liveOutput = createLiveOutputState();
    this.shellBlock = { current: null };
    this._subagent = null;
    this._subagentBlock = null;
    // Full replay reuses subagent IDs, but must build fresh DOM blocks.
    this._saBlocksByCallId?.clear();
    this._saBlocksBySaId?.clear();
    this._nativeTasks = null;
    this._swarms?.clear();
    this._pendingSwarmCalls?.clear();
    // Drop the todo card reference so its sticky watcher (rAF loop waiting
    // for attachment) exits instead of spinning forever on detached DOM.
    this._todoBlock = null;
    // Drop stale usage/scroll state from the old branch.
    hideUsage(this);
    this.scroll = { stickToBottom: true, lastSeen: 0 };
    if (this.pillEl) this.pillEl.hidden = true;
  }

  disconnectedCallback() {
    this._metadataRead?.abort();
    this._metadataRead = undefined;
    this.clearConversationHistory();
    this.entryCopyDispose?.();
    disposeActivity(this);
    discardPendingThinking(this);
    if (this.replayFlushTimer) clearTimeout(this.replayFlushTimer);
    this.controller?.abort();
    // Permission-card countdown/confirm timers would keep firing on detached
    // nodes for up to 30s after the view is torn down — disarm them first
    // (same treatment as resetForBranchSwitch).
    for (const card of this.querySelectorAll(".permission-card")) {
      clearInterval(card._timer);
      card._disarm?.();
    }
    this._todoBlock = null; // let any pending sticky watcher exit
    if (this.id) unsubscribeSession(this.id);
    unregisterSession(this);
  }

  receiveFrame(frame) {
    if (!this._initialized) return;
    // Both a new shell and a branch/reconnect rebuild replace state. Keep
    // the cursor through replay-done and live continuation, not across rebuilds.
    const order = globalThis.AsHubConversationPresentation.consumeResponse(this.state.responseWatermarks ??= new Map(), frame?.meta, frame?.payload);
    if (order === 'duplicate' || order === 'empty') return;
    // Hide loading skeleton on first content frame to prevent layout shift.
    if (this.state.replaying && this.loadingEl && !this.loadingEl.hidden) {
      this.loadingEl.hidden = true;
    }
    if (this.state.replaying) {
      this._replayFrameCount++;
    }
    beginActivityFrame(this, frame?.meta);
    globalThis.AsHubConversationPresentation.observeCompaction(this, frame?.meta?.name, frame?.payload);
    const fn = handlers[frame?.meta?.name];
    if (fn) {
      if (this._replayWireDone && this.state.replaying &&
          ['agent:processing-start', 'agent:processing-done', 'agent:cancelled', 'agent:error'].includes(frame.meta.name)) {
        this.state.syncAfterReplay = true;
      }
      try { fn.call(this, frame.payload, frame.meta, order); }
      catch (e) { console.error(frame.meta.name, e); }
    }
    activityEvent(this, frame?.meta?.name, frame?.payload);
    // Keepalive frame resets safety timer manually; skip the 12ms debounce
    // since _ensureBridge may take 200ms+ before real frames arrive.
    if (frame?.meta?.name !== "hub:replay-starting") {
      this.scheduleReplayFlush();
    }
  }

  enterReplayMode() {
    this._replayWireDone = false;
    this.state.replaying = true;
    // Invalidate any in-flight chunked insert from a previous replay so its
    // remaining batches don't append stale nodes into the fresh stream.
    this._replayInsertToken = (this._replayInsertToken ?? 0) + 1;
    this._replayEnterTs = performance.now();
    this._initialReplayDeadline = this._replayEnterTs + 15_000;
    this._replayFrameCount = 0;
    if (this.replayFlushTimer) clearTimeout(this.replayFlushTimer);
    // Hide empty state immediately to prevent flash on SPA session switch.
    // If replay yields no content, exitReplayMode will restore it.
    if (this.emptyStateEl) this.emptyStateEl.hidden = true;
    // Show loading skeleton while replay frames stream in.
    if (this.loadingEl) this.loadingEl.hidden = false;
    // Batch DOM updates into a fragment during replay to avoid 1000+ reflows.
    this._replayFrag = document.createDocumentFragment();
    // Recheck after an idle gap; an empty replay still awaits its wire sentinel.
    this.replayFlushTimer = setTimeout(() => this.exitReplayMode(), 500);
  }

  scheduleReplayFlush() {
    if (!this.state.replaying || this._replayWireDone) return;
    if (this.replayFlushTimer) clearTimeout(this.replayFlushTimer);
    this.replayFlushTimer = setTimeout(() => this.exitReplayMode(), this._historyReplay ? 500 : REPLAY_FLUSH_DELAY);
  }

  exitReplayMode() {
    if (this.replayFlushTimer) { clearTimeout(this.replayFlushTimer); this.replayFlushTimer = null; }
    // An idle gap before replay content (even after metadata) isn't an
    // empty conversation. Keep a bounded fallback for a missing done frame.
    const remaining = this._initialReplayDeadline - performance.now();
    if (remaining > 0 && !this._replayWireDone && !this._replayFrag?.firstChild) {
      this.replayFlushTimer = setTimeout(() => this.exitReplayMode(), remaining);
      return;
    }
    this._initialReplayDeadline = 0;
    // Run compaction on the fragment BEFORE appending to live DOM.
    // This avoids an extra layout pass: the fragment is not yet attached,
    // so DOM mutations here are free.
    const frag = this._replayFrag;
    if (frag && frag.childNodes.length > 0 && this.streamEl) {
      compactReasoning(frag);
      // Chunked insert: appending hundreds of nodes in ONE appendChild is a
      // single long task that freezes the main thread when opening a long
      // session.  Move nodes in small batches, yielding between batches.
      // NOTE: replaying stays TRUE until the last batch — during the insert,
      // newly-arriving live events keep appending to `frag` (replay path) and
      // are drained by later batches, so ordering is preserved.  Only
      // _insertReplayFragmentChunked flips replaying off when frag is empty.
      this._insertReplayFragmentChunked(frag);
    } else {
      this._replayFrag = null;
      this.state.replaying = false;
      this._finishReplayInsert();
    }
  }

  // Insert replay nodes a batch at a time, yielding to the event loop so the
  // UI stays responsive while a long history materializes.  Each batch is one
  // appendChild (one reflow), so this is cheaper per-node than appending
  // individually, but never blocks for more than a few nodes at once.
  // Nodes are pulled from the fragment dynamically (not a fixed snapshot) so
  // any live frames that arrive mid-insert — replaying is still true — are
  // also drained in order.
  _insertReplayFragmentChunked(frag) {
    const streamEl = this.streamEl;
    const token = ++this._replayInsertToken;
    const BATCH = 20;

    const insertBatch = () => {
      // A newer replay (or session close) superseded this insert — abandon it.
      if (token !== this._replayInsertToken || !streamEl?.isConnected) return;
      const batch = document.createDocumentFragment();
      let queueTail = false;
      while (frag.firstChild && (queueTail || batch.childNodes.length < BATCH)) {
        const node = frag.firstChild;
        // Pending submissions live at the end of the stream. Mount that tail
        // together: live queue events look in the replay fragment until the
        // drain ends, and must never see half of the queue or a split pair.
        queueTail ||= node.matches?.('.agent-box.pending, .turn-sep:has(+ .agent-box.pending)') ?? false;
        batch.appendChild(node);
      }
      if (batch.childNodes.length > 0) {
        const imageRoots = Array.from(batch.children);
        streamEl.appendChild(batch);
        for (const root of imageRoots) hydrateImages(this, [], root);
        if (imageRoots.length) mergeActivityAtReplayBoundary(imageRoots[0]);
      }
      if (frag.firstChild) {
        const schedule = typeof requestIdleCallback === "function"
          ? (fn) => requestIdleCallback(fn, { timeout: 100 })
          : (fn) => requestAnimationFrame(fn);
        schedule(insertBatch);
      } else {
        this._replayFrag = null;
        this.state.replaying = false;
        this._finishReplayInsert();
      }
    };
    insertBatch();
  }

  _finishReplayInsert() {
    // Hide loading skeleton now that content is rendered.
    if (this.loadingEl) this.loadingEl.hidden = true;
    hidePageLoader();
    resumeLiveThinking(this);
    this._historyReplay = false;
    const preserveScroll = !!this._historyReplayAnchor && this._historyReplayAnchor.distance > 1;
    if (!preserveScroll && !this._awaitingHistoryMetadata) this._historyReplayAnchor = null;
    onReplayDone(this, { preserveScroll });
    this.restoreHistoryOnReveal();
    // If replay produced no content, restore the empty state.
    if (this.emptyStateEl?.hidden && !this.streamEl?.querySelector('.conversation-history:not([hidden]), .turn-sep, .agent-box, .tool-row, .thinking-block, .shell-block, .todo-block, .subagent-block, .permission-card, .err-card, .agent-reply, .compaction-marker')) {
      this.emptyStateEl.hidden = false;
    }
  }
}

customElements.define("session-view", SessionView);
