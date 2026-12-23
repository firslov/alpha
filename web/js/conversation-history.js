import { effect } from '../vendor/signals-core.js';
import { t, lang } from './i18n.js';
import { createUserBox } from './actions.js';
import { extractMath, renderMathIn } from './math.js';
import { artifactLink } from './links.js';
import { addReplyCopyBtn, enableReplyExcerpt } from './stream/reply.js';
import { embedActivity } from './stream/activity.js';

const cursor = value => typeof value === 'string' && value ? value : null;
const element = (tag, className) => Object.assign(document.createElement(tag), { className });
let nextRoleId = 0;

function releaseOffscreenActions(event) {
  const host = event.currentTarget;
  if (host.contains(event.relatedTarget)) return;
  host.removeEventListener('focusout', releaseOffscreenActions);
  host.querySelector('.reply-actions')?.remove();
}

// History prose is deliberately not replayed through the activity reducers.
// A single nested section keeps it out of turn compaction and live append.
export class ConversationHistory {
  constructor(view, { boundary, before, pinned, limited, activity }) {
    this.view = view;
    this.boundary = cursor(boundary);
    this.initialBefore = this.before = cursor(before);
    this.ids = new Set();
    this.replayActivity = new Map();
    this.restoreOriginals = [];
    this.requests = new AbortController();
    this.activityReads = new AbortController();
    this.root = element('section', 'conversation-history');
    this.root.tabIndex = -1;
    this.controls = element('div', 'conversation-history-controls');
    this.button = this.createButton('history.earlier', () => this.loadEarlier());
    this.status = element('div', 'conversation-history-status');
    this.status.setAttribute('role', 'status');
    this.status.tabIndex = -1;
    this.messages = element('div', 'conversation-history-messages');
    this.controls.append(this.button, this.status);
    this.notice = element('p', 'conversation-history-status');
    this.notice.hidden = !limited;
    if (limited) this.setLabel(this.notice, 'history.limited');
    this.pinned = element('div', 'conversation-history-pinned');
    this.pinned.hidden = !pinned;
    this.pinnedId = pinned?.id;
    this.tail = element('div', 'conversation-history-tail');
    this.root.append(this.controls, this.notice, this.pinned, this.messages, this.tail);
    this.updateTail(activity);
    if (pinned) this.addMessages([pinned], false, this.pinned);
    this.disposeLanguage = effect(() => {
      lang.value;
      this.root.setAttribute('aria-label', t('history.label'));
    });
    this.updateControls();
  }

  toolHistory(info) {
    return globalThis.AsHubConversationPresentation?.historyActivity(info, {
      read: key => this.get('detail', key, AbortSignal.any([this.activityReads.signal, AbortSignal.timeout(12000)])),
      change: fn => this.mutate(fn), language: lang.value,
      onRecords: (card, items) => this.pairOriginals(card, items),
    });
  }

  plans = new Map();

  attachPlan(id, block) {
    if (!/^[a-f0-9]{8}$/.test(id)) return false;
    const selector = `.history-user[data-history-id="${id}"]`;
    const user = this.messages.querySelector(selector) || this.pinned.querySelector(selector);
    if (!user && !this.before) return false;
    this.plans.set(id, block);
    if (user) user.after(block);
    else this.messages.before(block);
    return true;
  }

  attachActivity(id, box) {
    if (!/^[a-f0-9]{8}$/.test(id)) return;
    const article = this.messages.querySelector(`.history-assistant[data-history-id="${id}"]`);
    if (!article && !this.before) return;
    let boxes = this.replayActivity.get(id);
    if (!boxes) this.replayActivity.set(id, boxes = []);
    boxes.push(box);
    if (article) this.mountActivity(article, box);
    // The linked reply may be on an older page. Keep diagnostics readable
    // above the visible window until that page arrives.
    else this.messages.before(box);
  }

  mountActivity(article, box) {
    const card = article.querySelector('.history-activity');
    if (!card) article.querySelector('.conversation-history-prose').before(box);
    else {
      embedActivity(box);
      const list = card.querySelector('.history-activity-list');
      list.before(box);
      if (list.childElementCount) this.pairOriginals(card, [...list.children]);
    }
  }

  // A saved result can have a richer replay renderer (a diff, child or
  // failure). Offer its raw fields on that call instead of listing it twice.
  // Match only inside this reply, never globally by a provider's call ID.
  pairOriginals(card, items) {
    const calls = new Map();
    for (const row of card.querySelectorAll('.activity-call > .tool-row[data-call-id], .subagent-block[data-call-id]')) {
      const id = row.dataset.callId;
      calls.set(id, calls.has(id) ? null : row);
    }
    for (const item of items) {
      const row = calls.get(item.dataset.callId);
      if (!row || (row.dataset.toolName && row.dataset.toolName !== item.dataset.toolName)) continue;
      const owner = row.closest('.activity-call') ?? row;
      if (owner.querySelector(':scope > .history-original')) continue;
      const original = element('details', 'history-original');
      const title = element('summary', 'history-original-title');
      title.textContent = lang.value === 'zh' ? '原始输入与结果' : 'Original input and result';
      const slot = document.createComment('original');
      item.replaceWith(slot);
      original.append(title, item);
      owner.append(original);
      this.restoreOriginals.push(() => slot.replaceWith(item));
    }
  }

  updateTail(info) {
    if (cursor(info?.cursor) === this.tailCursor) return;
    this.tailCursor = cursor(info?.cursor);
    const card = this.toolHistory(info);
    this.tail.replaceChildren(...(card ? [card] : []));
  }

  createButton(label, action) {
    const button = element('button', 'conversation-history-button');
    button.type = 'button';
    button.addEventListener('click', () => {
      if (button.getAttribute('aria-disabled') !== 'true') action();
    });
    this.setLabel(button, label);
    return button;
  }

  setLabel(node, key) {
    if (key) node.dataset.i18n = key;
    else delete node.dataset.i18n;
    node.textContent = key ? t(key) : '';
  }

  updateControls() {
    this.setLabel(this.status, this.error);
    if (!this.before && document.activeElement === this.button) {
      (this.error ? this.status : this.messages.firstElementChild ?? this.root).focus({ preventScroll: true });
    }
    this.button.hidden = !this.before;
    // Keep the keyboard origin while reading; createButton guards duplicate activation.
    if (this.loading) this.button.setAttribute('aria-disabled', 'true');
    else this.button.removeAttribute('aria-disabled');
    this.setLabel(this.button, this.loading ? 'history.loading' : 'history.earlier');
    this.controls.hidden = !this.before && !this.error;
    this.root.hidden = !this.before && !this.error && !this.ids.size && this.notice.hidden && this.pinned.hidden && !this.tail.childElementCount;
  }

  pause() {
    this.activityReads.abort();
    this.pendingPage?.abort();
    this.pendingPage = null;
    this.loading = false;
    this.updateControls();
  }

  resume(metadata) {
    // Keep the saved, possibly expanded page. Only the bounded diagnostic
    // stream is replaced on reconnect.
    for (const restore of this.restoreOriginals.splice(0)) restore();
    for (const boxes of this.replayActivity.values()) for (const box of boxes) box.remove();
    this.replayActivity.clear();
    for (const plan of this.plans.values()) {
      plan._stickyWatch?.disconnect();
      const marker = plan.previousElementSibling;
      if (marker?.classList.contains('todo-sticky-sentinel')) marker.remove();
      plan.remove();
    }
    this.plans.clear();
    this.activityReads.abort();
    this.activityReads = new AbortController();
    const before = cursor(metadata.before);
    const stale = this.error === 'history.stale';
    if (metadata.canonical && Array.isArray(metadata.context)) {
      const incoming = new Set(metadata.context.map(message => message.id));
      const overlap = [...this.messages.children].some(node => incoming.has(node.dataset.historyId));
      if (!this.earlierLoaded || !overlap) {
        for (const node of [...this.messages.children]) if (!incoming.has(node.dataset.historyId)) {
          const actions = node.querySelector('.conversation-history-copy');
          if (actions) this.actionObserver?.unobserve(actions);
          this.ids.delete(node.dataset.historyId); node.remove();
        }
        this.earlierLoaded = false;
        this.before = before;
      }
      this.addMessages(metadata.context);
    }
    if (stale || (!this.earlierLoaded && this.before === this.initialBefore)) this.before = before;
    this.initialBefore = before;
    this.updateTail(metadata.activity);
    this.notice.hidden = !metadata.limited;
    this.setLabel(this.notice, metadata.limited ? 'history.limited' : null);
    if (!this.loading) this.error = null;
    this.updateControls();
  }

  dispose() {
    this.activityReads.abort();
    this.requests.abort();
    this.actionObserver?.disconnect();
    this.disposeLanguage();
    this.root.remove();
  }

  mutate(fn) {
    const view = this.view;
    const anchor = this.root.isConnected && captureTranscriptAnchor(view);
    fn();
    if (anchor) restoreTranscriptAnchor(view, anchor);
    else if (view.hidden) view._historyChangedWhileHidden = true;
  }

  addMessages(messages, prepend = false, target = this.messages) {
    const batch = document.createDocumentFragment();
    const pin = target === this.pinned;
    for (const message of messages) {
      if (typeof message?.id !== 'string' || this.ids.has(message.id) ||
          !['user', 'assistant'].includes(message.role) || typeof message.text !== 'string') continue;
      if (!pin) {
        this.ids.add(message.id);
        if (message.id === this.pinnedId) { this.pinned.hidden = true; this.pinned.replaceChildren(); }
      }
      const user = message.role === 'user';
      const durable = /^[a-f0-9]{8}$/.test(message.id);
      const article = user ? createUserBox(message.text, null, message.ts, durable && !message.more ? undefined : null) : element('article', 'history-assistant');
      article.classList.add('conversation-history-message', `history-${message.role}`);
      article.tabIndex = -1;
      article.dataset.historyId = message.id;
      if (durable) article.dataset.entryId = message.id;
      if (user) article.querySelector('.agent-box-head')?.remove();
      if (user && !Number.isFinite(message.ts)) article.querySelector('.msg-time')?.remove();
      const role = element('span', 'conversation-history-role');
      role.hidden = true;
      role.id = `history-role-${++nextRoleId}`;
      this.setLabel(role, pin && user ? 'history.pinned' : `history.${message.role}`);
      article.setAttribute('aria-labelledby', role.id);
      const content = user ? article.querySelector('.q-text') : element('div', 'conversation-history-prose agent-reply');
      const card = !pin && this.toolHistory(message.activity);
      article.prepend(role);
      if (card) role.after(card);
      if (!user) article.append(content);
      const presentation = globalThis.AsHubConversationPresentation;
      const when = !user && presentation?.activityTimestamp({ ts: message.ts });
      if (when) {
        const time = element('time', 'conversation-history-time');
        presentation.renderActivityTime(time, when);
        article.append(time);
      }
      let text = message.text;
      const addCopy = () => {
        if (user || !text.trim() || article.querySelector('.conversation-history-copy')) return;
        const actions = element('div', 'conversation-history-copy');
        if (typeof IntersectionObserver === 'undefined') addReplyCopyBtn(actions, text);
        else {
          enableReplyExcerpt(actions);
          actions._replyText = text;
          this.actionObserver ??= new IntersectionObserver(entries => {
            for (const { target, isIntersecting } of entries) {
              if (isIntersecting) {
                target.removeEventListener('focusout', releaseOffscreenActions);
                addReplyCopyBtn(target, target._replyText);
              } else if (target.matches(':focus-within')) {
                // The observer won't fire again when focus leaves offscreen.
                target.addEventListener('focusout', releaseOffscreenActions);
              } else target.querySelector('.reply-actions')?.remove();
            }
          }, { root: this.view.streamEl ?? null, rootMargin: '400px 0px' });
          this.actionObserver.observe(actions);
        }
        const time = article.querySelector('.conversation-history-time');
        if (time) actions.prepend(time);
        article.append(actions);
      };
      const render = () => {
        if (user || !presentation?.renderHistoryContent) { content.textContent = text; return; }
        if (message.delivery && presentation.renderDelivery?.(content, text, lang.value, true)) return;
        const owner = `/${this.view.id}/`;
        presentation.renderHistoryContent(content, text, (a, href) => {
          const file = artifactLink(href, location.origin + owner, true);
          if (file?.pathname === owner + 'artifacts' && file.searchParams.get('path')) a.href = file.href;
        }, { extractMath, renderMathIn });
      };
      render();
      for (const imageCursor of (Array.isArray(message.images) ? message.images.slice(0,8) : [])) {
        const status = element('span', 'conversation-history-status');
        status.setAttribute('role', 'status');
        const button = this.createButton('history.image', async () => {
          button.setAttribute('aria-disabled', 'true'); this.setLabel(status, 'history.loading');
          try {
            const src = await presentation.readHistoryImage(imageCursor, value => this.get('detail', value));
            if (!src || this.requests.signal.aborted || !article.isConnected) return;
            const image = element('img', 'agent-box-img'); image.alt = t('history.image'); image.src = src;
            await image.decode();
            if (!this.requests.signal.aborted && article.isConnected) this.mutate(() => {
              if (document.activeElement === button) article.focus({ preventScroll: true });
              button.replaceWith(image);
              status.remove();
            });
          } catch (error) {
            if (!this.requests.signal.aborted) this.setLabel(status, error.stale ? 'history.stale' : 'history.failed');
          } finally { button.removeAttribute('aria-disabled'); }
        });
        article.append(button, status);
      }
      let more = cursor(message.more);
      // Initial rows omit the cursor when the prose is already complete.
      if (message.more === undefined) addCopy();
      if (more) {
        const footer = element('div', 'conversation-history-detail');
        const status = element('span', 'conversation-history-status');
        status.setAttribute('role', 'status');
        content.id = `${role.id}-text`;
        let label = user ? 'history.moreMessage' : 'history.more';
        const hide = () => {
          if (document.activeElement === button) article.focus({ preventScroll: true });
          button.hidden = true;
        };
        const button = this.createButton(label, async () => {
          if (!more) return;
          button.setAttribute('aria-disabled', 'true');
          this.setLabel(status, null);
          this.setLabel(button, 'history.expanding');
          const boundary = this.boundary;
          const ownsReply = () => !this.requests.signal.aborted && article.isConnected && this.root.contains(article) && this.boundary === boundary;
          try {
            const deadline = AbortSignal.timeout(12000);
            const result = await this.get('detail', more, deadline);
            if (deadline.aborted) throw deadline.reason;
            if (!result || !ownsReply()) return;
            const next = cursor(result.more);
            if (typeof result.text !== 'string' || !result.text || next === more || (result.more !== null && !next)) throw new Error('Invalid history chunk');
            this.mutate(() => {
              text += result.text;
              render();
              more = next;
              label = 'history.moreNext';
              if (!more) {
                hide();
                footer.hidden = true;
                addCopy();
              }
            });
          } catch (err) {
            if (!ownsReply()) return;
            this.mutate(() => {
              if (err.stale) { more = null; hide(); }
              this.setLabel(status, err.stale ? 'history.stale' : 'history.detailFailed');
            });
          } finally {
            button.removeAttribute('aria-disabled');
            this.setLabel(button, label);
          }
        });
        button.classList.add('conversation-history-expand');
        button.setAttribute('aria-controls', content.id);
        footer.append(button, status);
        article.insertBefore(footer, article.querySelector('.conversation-history-time'));
      }
      if (!user) for (const box of this.replayActivity.get(message.id) ?? []) this.mountActivity(article, box);
      batch.append(article);
      const plan = user && !pin && this.plans.get(message.id);
      if (plan) {
        const marker = plan.previousElementSibling;
        if (marker?.classList.contains('todo-sticky-sentinel')) batch.append(marker);
        batch.append(plan);
      }
    }
    if (prepend) target.prepend(batch);
    else target.append(batch);
    this.updateControls();
  }

  async get(key, token, requestSignal) {
    const signal = requestSignal ? AbortSignal.any([this.requests.signal, requestSignal]) : this.requests.signal;
    const response = await fetch(`/${encodeURIComponent(this.view.id)}/conversation-history?${key}=${encodeURIComponent(token)}`, { signal });
    if (signal.aborted) return null;
    if (!response.ok) throw Object.assign(new Error('History request failed'), { stale: response.status === 409 });
    const result = await response.json();
    return signal.aborted ? null : result;
  }

  async loadEarlier() {
    if (!this.before || this.loading) return;
    this.mutate(() => {
      this.loading = true;
      this.error = null;
      this.updateControls();
    });
    const token = this.before;
    const request = this.pendingPage = new AbortController();
    try {
      const page = await this.get('before', token, request.signal);
      if (!page || this.pendingPage !== request) return;
      if (!Array.isArray(page.messages) || cursor(page.before) === token) throw new Error('Invalid history page');
      this.mutate(() => {
        this.before = cursor(page.before);
        this.loading = false;
        this.earlierLoaded = true;
        this.addMessages(page.messages, true);
      });
    } catch (err) {
      if (this.requests.signal.aborted || this.pendingPage !== request) return;
      this.mutate(() => {
        if (err.stale) this.before = null;
        this.error = err.stale ? 'history.stale' : 'history.failed';
        this.loading = false;
        this.updateControls();
      });
    } finally {
      if (this.pendingPage === request) this.pendingPage = null;
    }
  }
}

const signature = node => node.dataset.entryId || `${node.classList[0]}:${node.textContent.slice(0, 120)}`;

export function captureTranscriptAnchor(view) {
  const stream = view.streamEl;
  if (!stream?.clientHeight) return null;
  const top = stream.getBoundingClientRect().top;
  const recent = [...stream.children].filter(node => !node.hidden && node !== view.conversationHistory?.root);
  const candidates = [...(view.conversationHistory?.messages.children ?? []), ...recent];
  const node = candidates.find(item => item.getBoundingClientRect().bottom > top);
  return {
    node, offset: node ? node.getBoundingClientRect().top - top : 0,
    key: recent.includes(node) ? signature(node) : null,
    distance: stream.scrollHeight - stream.scrollTop - stream.clientHeight,
  };
}

export function restoreTranscriptAnchor(view, anchor) {
  const stream = view.streamEl;
  if (!stream?.clientHeight) return false;
  const node = stream.contains(anchor.node) ? anchor.node : anchor.key &&
    [...stream.children].find(item => !item.hidden && signature(item) === anchor.key);
  if (node) {
    stream.scrollTop += node.getBoundingClientRect().top - stream.getBoundingClientRect().top - anchor.offset;
  } else {
    stream.scrollTop = stream.scrollHeight - stream.clientHeight - anchor.distance;
  }
  view.captureScrollPosition();
  return true;
}
