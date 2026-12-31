import './composer-media.js';
import { loadThinking, saveThinking, thinkingChoices, thinkingLabel } from "./thinking-control.js";
import { currentSessionId, state, queryHistory } from "./state.js";
import { escape, toBlobUrl } from "./utils.js";
import { appendAfterPending } from "./stream/tool-group.js";
import { createUserBox } from "./actions.js";
import { attachAutocomplete } from "./autocomplete.js";
import { attachAtMentionAutocomplete } from "./at-mention.js";
import { loadFeature, featureEnabled, features } from './extensions/feature-state.js';
import { activeSession, sessions } from "./session-manager.js";
import { toast } from "./toast.js";
import { t } from "./i18n.js";
import { effect } from "../vendor/signals-core.js";

const form = document.getElementById("form");
const input = document.getElementById("query");
const help = document.getElementById('composer-help');
const shortcuts = document.querySelector('#composer-help .composer-notice-text');
const stopBtn = document.getElementById('composer-stop-btn');
stopBtn?.addEventListener('click', () => {
  if (!stopBtn.hidden && activeSession.peek()?.state?.isProcessing) cancelTurn();
});
const backendNotice = document.getElementById("backend-unavailable-notice");
const canCompose = session => !!session && !session.projectWorker && !session.projectWorkerPending && !session.backendUnavailable;
const sendBtn = document.getElementById("send-btn");
const deliveryButton = document.getElementById("delivery-mode");
const imageStatus = document.createElement('span');
imageStatus.id = 'composer-image-status';
imageStatus.setAttribute('role', 'status');
imageStatus.hidden = true;
help?.appendChild(imageStatus);
const syncNotice = () => { if (help) help.hidden = imageStatus.hidden && (!shortcuts || shortcuts.hidden); };
let deliveryMode = "steer";
try { if (localStorage.getItem("ash.delivery-mode") === "queue") deliveryMode = "queue"; } catch {}
deliveryButton?.addEventListener("click", () => {
  deliveryMode = deliveryMode === "steer" ? "queue" : "steer";
  try { localStorage.setItem("ash.delivery-mode", deliveryMode); } catch {}
  updateSendBtn();
});
const mediaInput = globalThis.AsHubComposerMedia.mount({container:document.getElementById('composer-media-slot'),input,form,
  owner:()=>activeSession.peek()?.id || '',
  enabled:()=>canCompose(activeSession.peek()) && !state.isSubmitting,
  request:async(sid,action,args,signal)=>{
    const route=`/${sid}/composer-inputs`+(action==='list'?'':`/${args.input}/${args.requestId}`);
    const response=await fetch(route,{method:({list:'GET',start:'POST',status:'GET',cancel:'DELETE'})[action],signal,
      ...(action==='start'?{headers:{'Content-Type':'application/json'},body:JSON.stringify(args)}:{})});
    const result = await response.json();
    if (!response.ok) throw Object.assign(Error(result.error || '语音输入暂不可用'), {status:response.status});
    return result;
  }});
let mediaSession, mediaCanCompose;
effect(()=>{
  const session=activeSession.value, enabled=canCompose(session);
  if(session===mediaSession && enabled===mediaCanCompose) return;
  mediaSession=session;mediaCanCompose=enabled;mediaInput.cancel();void mediaInput.refresh();
});
features.subscribe(()=>void mediaInput.refresh());
const imagePreviews = document.getElementById("image-previews");
const visionIndicator = document.getElementById("vision-indicator");

// ── IME composition: freeze textarea height while composing ──────
// During Chinese/Japanese IME composition, `input` fires on every pinyin
// candidate and `field-sizing: content` relayouts the textarea each time —
// that per-keystroke forced layout delays the OS candidate window.  We pin
// the CURRENT height via inline style for the duration of the composition
// (inline height overrides field-sizing, so no per-keystroke relayout), then
// clear it on compositionend so field-sizing resizes once from the final
// text.  Pinning offsetHeight (not switching to field-sizing: fixed) avoids
// collapsing a multi-line box to its rows="1" default mid-composition.
input?.addEventListener("compositionstart", () => {
  input.style.height = input.offsetHeight + "px";
});
input?.addEventListener("compositionend", () => {
  input.style.height = "";
});

const imageDrafts = new Map();
const decodingImages = new Map();
// Keep a failed attachment notice with its original draft, not its current tab.
const failedImageDrafts = new WeakSet();
const imageOrder = new WeakMap();
let nextImageOrder = 0;
const textDrafts = new Map();
const pendingSubmits = new Set();
let attachedImages = [];
const externalBackend = kind => !!kind && kind !== "agent";
const isExternalBackend = () => externalBackend(activeSession.peek()?.kind);

// ── Send button (submit when idle, cancel while busy) ─────────────

const selectionPending = session => !!(session?._modelSelectionPending || session?._thinkingPending || session?._thinkingCycleLoading);
const updateSendBtn = () => {
  if (!sendBtn) return;
  const session = activeSession.peek();
  const busy = !!session?.state?.isProcessing;
  const writable = canCompose(session);
  const hasText = writable && (!!input?.value.trim() || attachedImages.length > 0);
  const preparing = writable && decodingImages.has(session.id);
  const failed = writable && failedImageDrafts.has(imageDrafts.get(session.id));
  const status = [preparing && t('image.preparing'), failed && t('image.prepareFailed')].filter(Boolean).join(' ');
  imageStatus.hidden = !status;
  if (imageStatus.textContent !== status) imageStatus.textContent = status;
  // Preparing a follow-up must never turn Send into Stop under the pointer.
  const cancel = busy && !hasText && !preparing;
  syncNotice();
  if (stopBtn) stopBtn.hidden = !(busy && writable && (hasText || preparing));
  sendBtn.hidden = !!session && !writable && (!cancel || session.projectWorker || session.projectWorkerPending);
  // The button's author display style overrides the default [hidden] rule.
  sendBtn.style.display = sendBtn.hidden ? 'none' : '';
  sendBtn.classList.toggle("busy", cancel);
  if (deliveryButton) {
    deliveryButton.hidden = !writable || !busy || isExternalBackend() || input?.value.trim().startsWith("/");
    deliveryButton.textContent = t('delivery.' + deliveryMode);
    deliveryButton.title = t('delivery.' + deliveryMode + '.hint');
    deliveryButton.setAttribute('aria-label', deliveryButton.title);
  }
  const saving = selectionPending(session);
  sendBtn.disabled = !!session?._backendSwitchPending || (!cancel && (saving || preparing || !writable || !hasText));
  const label = cancel ? 'interrupt' : saving ? 'submit.configPending' : preparing ? 'image.preparing' : 'send';
  sendBtn.setAttribute('data-i18n-title', label);
  sendBtn.title = t(label);
};

sendBtn?.addEventListener("click", (ev) => {
  // While running with no draft, the button acts as cancel.
  if (sendBtn.classList.contains("busy")) {
    ev.preventDefault();
    cancelTurn();
  }
});

input?.addEventListener("input", updateSendBtn);
document.addEventListener("langchange", updateSendBtn);
// isProcessing flips outside the signal graph (state.js setBusy) — listen for
// its explicit event so the button toggles between send and cancel.
document.addEventListener("ash:busy-change", updateSendBtn);
document.addEventListener("ash:thinking-changed", updateSendBtn);
document.addEventListener('ash:model-pending', updateSendBtn);
effect(() => {
  // Track session switch and busy flips (same pattern as sse.js).
  const s = activeSession.value;
  void s?.state?.isProcessing;
  updateSendBtn();
});

// ── Image attachments ──────────────────────────────────────────────



const MAX_IMAGE_PX = 1200; // max width/height in pixels

/** Return base64 with the actual encoded type (canvas can fall back to PNG). */
const compressImage = (file) => new Promise((resolve, reject) => {
  const img = new Image();
  const url = URL.createObjectURL(file);
  const read = blob => {
    try {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = reader.result;
        if (typeof dataUrl !== 'string') { reject(new Error('image read failed')); return; }
        const data = dataUrl.slice(dataUrl.indexOf(',') + 1);
        // A file's declared type can come from its extension, not its contents.
        const header = data.length >= 16 ? atob(data.slice(0, 16)) : '';
        const mimeType = header.startsWith('\x89PNG\r\n\x1a\n') ? 'image/png'
          : header.startsWith('\xff\xd8\xff') ? 'image/jpeg'
          : /^GIF8[79]a/.test(header) ? 'image/gif'
          : header.startsWith('RIFF') && header.endsWith('WEBP') ? 'image/webp'
          : blob.type || 'image/png';
        resolve({ data, mimeType });
      };
      reader.onerror = () => reject(reader.error ?? new Error('image read failed'));
      reader.onabort = () => reject(new Error('image read aborted'));
      reader.readAsDataURL(blob);
    } catch (error) { reject(error); }
  };
  img.onload = () => {
    URL.revokeObjectURL(url);
    try {
      const { width, height } = img;
      const scale = Math.min(1, MAX_IMAGE_PX / Math.max(width, height));
      // A file without a declared type must be encoded, not just labelled PNG.
      if (scale === 1 && file.type) { read(file); return; }
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('image canvas unavailable');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(blob => {
        if (blob) read(blob);
        else reject(new Error('canvas toBlob failed'));
      }, file.type || 'image/png', 0.85);
    } catch (error) { reject(error); }
  };
  img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("image load failed")); };
  img.src = url;
});

const addImage = async (file, sid = currentSessionId()) => {
  const session = sessions.get(sid);
  if (!file || !canCompose(session) || session._backendSwitchPending) return;
  const draft = imageDrafts.get(sid) ?? [];
  imageDrafts.set(sid, draft);
  decodingImages.set(sid, (decodingImages.get(sid) ?? 0) + 1);
  const editingDraft = () => sid === currentSessionId() && imageDrafts.get(sid) === draft;
  if (editingDraft()) updateSendBtn();
  try {
    // Keep selection order across concurrent jobs without adding fields to the payload.
    const order = nextImageOrder++;
    const image = await compressImage(file);
    if (imageDrafts.get(sid) !== draft) return;
    imageOrder.set(image, order);
    const later = draft.findIndex(item => imageOrder.get(item) > order);
    const index = later < 0 ? draft.length : later;
    draft.splice(index, 0, image);
    if (editingDraft()) {
      attachedImages = draft;
      // Keep the open dialog's blob URL and native focus-return target intact.
      insertImagePreview(image, index);
    }
  } catch (e) {
    console.error("Failed to attach image:", e);
    if (imageDrafts.get(sid) === draft) failedImageDrafts.add(draft);
  } finally {
    const remaining = decodingImages.get(sid) - 1;
    if (remaining) decodingImages.set(sid, remaining);
    else decodingImages.delete(sid);
    if (editingDraft()) updateSendBtn();
  }
};

const removeImage = (index) => {
  attachedImages.splice(index, 1);
  renderImagePreviews();
  updateSendBtn();
};

let previewDialog;
const enlargeImage = (url) => {
  const dialog = document.createElement('dialog');
  dialog.className = 'composer-image-dialog';
  dialog.setAttribute('aria-label', t('image.enlarge'));
  const full = document.createElement('img');
  full.src = url;
  full.alt = '';
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '×';
  close.setAttribute('aria-label', t('close'));
  dialog.append(full, close);
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape') event.stopPropagation(); // Native close only, not cancelTurn.
  });
  dialog.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (previewDialog === dialog) previewDialog = null;
    dialog.remove();
  });
  document.body.appendChild(dialog);
  previewDialog = dialog;
  dialog.showModal();
};

const renderImagePreviews = () => {
  if (!imagePreviews) return;
  previewDialog?.close();
  // Revoke old blob URLs before replacing
  imagePreviews.querySelectorAll("img").forEach((img) => {
    if (img.src?.startsWith("blob:")) URL.revokeObjectURL(img.src);
  });
  imagePreviews.innerHTML = "";
  imagePreviews.hidden = attachedImages.length === 0;
  attachedImages.forEach(insertImagePreview);
};

const insertImagePreview = (img, index) => {
  if (!imagePreviews) return;
  imagePreviews.hidden = false;
  const wrap = document.createElement("div");
  wrap.className = "image-preview-item";
  const url = img.id ? "/api/uploads/" + encodeURIComponent(img.id) : toBlobUrl(img.data, img.mimeType);
  wrap.innerHTML =
    `<button type="button" class="image-preview-zoom" data-i18n-title="image.enlarge"><img src="${url}" alt=""></button>` +
    `<button type="button" class="image-preview-remove" data-i18n-title="remove">&times;</button>`;
  const zoom = wrap.querySelector('.image-preview-zoom');
  zoom.title = t('image.enlarge');
  zoom.addEventListener('click', () => enlargeImage(url));
  const remove = wrap.querySelector('.image-preview-remove');
  remove.title = t('remove');
  remove.setAttribute('aria-label', remove.title);
  remove.addEventListener('click', () => {
    const current = attachedImages.indexOf(img);
    if (current !== -1) removeImage(current);
  });
  imagePreviews.insertBefore(wrap, imagePreviews.children.item(index));
};

// Paste handler for images
document.addEventListener("paste", (ev) => {
  const session = activeSession.peek();
  if (!canCompose(session) || !session.agentInfo?.modalities?.includes("image")) return;
  if (ev.defaultPrevented || !input || document.activeElement !== input || input.readOnly || input.disabled) return;
  const clipboard = ev.clipboardData;
  if (!clipboard || session._backendSwitchPending || session.id !== draftSessionId) return;
  const files = Array.from(clipboard.items ?? [])
    .filter(item => item.type.startsWith('image/'))
    .map(item => item.getAsFile()).filter(Boolean);
  if (!files.length) {
    for (const file of clipboard.files ?? []) if (file.type.startsWith('image/')) files.push(file);
  }
  if (!files.length) return;

  // Snapshot clipboard data and register all pending jobs before input listeners run.
  const text = clipboard.getData?.('text/plain')?.replace(/\r\n?/g, '\n');
  ev.preventDefault();
  for (const file of files) addImage(file, session.id);
  if (text) {
    input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: text }));
  }
});

// Upload button
visionIndicator?.addEventListener("click", () => {
  const session = activeSession.peek();
  if (!canCompose(session)) return;
  const sid = session.id;
  const inp = document.createElement("input");
  inp.type = "file";
  inp.accept = "image/png,image/jpeg,image/gif,image/webp";
  inp.multiple = true;
  inp.onchange = () => {
    for (const file of inp.files) addImage(file, sid);
    inp.remove();
  };
  inp.click();
});

effect(() => {
  const id = activeSession.value?.id;
  attachedImages = imageDrafts.get(id) ?? [];
  if (id) imageDrafts.set(id, attachedImages);
  renderImagePreviews();
  updateSendBtn();
});

// Show/hide upload button based on model capabilities
effect(() => {
  const session = activeSession.value;
  const hasVision = canCompose(session) && !!session.agentInfo?.modalities?.includes("image");
  if (visionIndicator) visionIndicator.hidden = !hasVision;
});

effect(() => {
  const session = activeSession.value;
  if (input) input.disabled = !canCompose(session);
  if (form) form.style.opacity = session ? "" : "0.5";
  if (backendNotice) {
    const message = session?.backendUnavailable;
    backendNotice.hidden = !message;
    backendNotice.textContent = message || "";
  }
  updateSendBtn();
});

// Draft ownership is independent of the replayable SessionView state.
let draftSessionId = currentSessionId();
let pendingDraftSelection = null;
const finishDraftSelection = (restore) => {
  if (!restore || restore !== pendingDraftSelection) return;
  pendingDraftSelection = null;
  if (restore.id === draftSessionId && input.value === restore.text) {
    const { start, end, direction } = restore.selection;
    input.setSelectionRange(start, end, direction);
    input.scrollTop = restore.scrollTop;
  }
};
// A direct pointer gesture in the textarea chooses its own edit position.
input?.addEventListener('pointerdown', () => { pendingDraftSelection = null; });
input?.addEventListener('input', () => {
  pendingDraftSelection = null;
  // Native edits and mixed pastes emit input; history navigation does not.
  if (queryHistory._index !== -1) queryHistory.reset();
});
input?.addEventListener('focus', () => finishDraftSelection(pendingDraftSelection));
document.addEventListener("ash:prepare-backend-switch", event => {
  const { id } = event.detail;
  if (pendingSubmits.has(id)) {
    event.preventDefault();
    toast(t("submit.busy"), { type: "info" });
    return;
  }
  if (!imageDrafts.get(id)?.length && !decodingImages.has(id)) return;
  event.preventDefault();
  toast(t("antigravity.switch.images"), { type: "info" });
});
document.addEventListener("ash:session-replaced", event => {
  const { from, to } = event.detail;
  const draft = from === draftSessionId
    ? { text: input?.value ?? "" }
    : textDrafts.get(from);
  if (draft) textDrafts.set(to, { text: draft.text });
  if (draftSessionId === from) draftSessionId = null;
  textDrafts.delete(from);
  imageDrafts.delete(from);
});
effect(() => {
  const id = activeSession.value?.id;
  if (id === draftSessionId) return;
  if (draftSessionId) {
    const text = input?.value ?? "";
    const pending = pendingDraftSelection?.id === draftSessionId && pendingDraftSelection.text === text
      ? pendingDraftSelection : null;
    const selection = pending?.selection ?? (input
      ? { start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection } : null);
    const scrollTop = pending?.scrollTop ?? input?.scrollTop ?? 0;
    textDrafts.set(draftSessionId, { text, selection, scrollTop });
  }
  pendingDraftSelection = null;
  draftSessionId = id;
  const draft = textDrafts.get(id);
  if (input) {
    input.value = draft?.text ?? "";
    input.style.height = "";
    const text = input.value;
    // Programmatic replacements use a new snapshot, without stale offsets.
    const { start, end, direction } = (text === draft?.text && draft.selection)
      || { start: text.length, end: text.length, direction: 'none' };
    input.setSelectionRange(start, end, direction);
    // Restore after field sizing and caret placement; the browser clamps short drafts to zero.
    const scrollTop = text === draft?.text ? draft.scrollTop ?? 0 : 0;
    input.scrollTop = scrollTop;
    // Chromium can clear the textarea's selection after a tab click changes
    // focus. Reapply once after the gesture, or when keyboard focus returns.
    if (text && document.activeElement !== input && typeof requestAnimationFrame === 'function') {
      const restore = pendingDraftSelection = { id, text, scrollTop, selection: { start, end, direction } };
      requestAnimationFrame(() => finishDraftSelection(restore));
    }
  }
  updateSendBtn();
});

const restoreDraft = (sid, text) => {
  if (!text) return; // Image-only messages have no text to merge into the current draft.
  const active = sid === currentSessionId();
  const draft = active ? { text: input?.value ?? "" } : (textDrafts.get(sid) ?? { text: "" });
  const restored = { text: draft.text ? text + "\n" + draft.text : text };
  textDrafts.set(sid, restored);
  if (active && input) {
    input.value = restored.text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.setSelectionRange(input.value.length, input.value.length);
  }
};

// Never insert recovered text into a message the user might be sending.
const queueDrafts = new Map();
const recoverEdit = document.createElement('button');
recoverEdit.type = 'button';
recoverEdit.className = 'queue-recover-edit';
recoverEdit.hidden = true;
input?.before?.(recoverEdit);
effect(() => showQueueDraft(activeSession.value?.id));
function showQueueDraft(sid) {
  const edits = queueDrafts.get(sid);
  recoverEdit.hidden = !edits?.length;
  recoverEdit.textContent = edits?.length ? `${t('queue.restored')} · ${edits.length}` : '';
}
recoverEdit.onclick = () => {
  const sid = currentSessionId(), edits = queueDrafts.get(sid);
  if (!edits?.length) return;
  restoreDraft(sid, edits.shift());
  if (!edits.length) queueDrafts.delete(sid);
  showQueueDraft(sid);
  input.focus();
};
document.addEventListener('ash:queue-draft', ({ detail: {sessionId, text} }) => {
  const edits = queueDrafts.get(sessionId) ?? [];
  edits.push(text);
  queueDrafts.set(sessionId, edits);
  showQueueDraft(currentSessionId());
});

// Transient chip in the composer confirming the new thinking level.
let thinkingChip = null;
const showThinkingChip = (level) => {
  if (!form) return;
  if (!thinkingChip) {
    thinkingChip = document.createElement("span");
    thinkingChip.className = "thinking-chip";
    form.appendChild(thinkingChip);
  }
  thinkingChip.textContent = t("thinking.level", { level });
  thinkingChip.classList.remove("show");
  void thinkingChip.offsetWidth;  // restart the fade animation
  thinkingChip.classList.add("show");
};

input?.addEventListener("keydown", async (ev) => {
  if (ev.key !== "Tab" || !ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (ev.isComposing || ev.keyCode === 229 || ev.defaultPrevented) return;
  const session = activeSession.peek();
  if (!session?.agentInfo?.thinkingSupported) return;
  ev.preventDefault();
  if (session.state?.isSubmitting || selectionPending(session)) return;
  try {
    session._thinkingCycleLoading = true;
    updateSendBtn();
    if (!Array.isArray(session.agentInfo.thinkingLevels) && !(await loadThinking(session))) return;
    if (activeSession.peek() !== session) return;
    const levels = thinkingChoices(session.agentInfo);
    if (!levels.length) return;
    const next = levels[(levels.indexOf(session.agentInfo.thinkingLevel) + 1) % levels.length];
    if (await saveThinking(session, next) && activeSession.peek() === session) showThinkingChip(thinkingLabel(next));
  } catch (err) {
    if (activeSession.peek() === session) toast(t("model.thinking.failed"), { type: "error", detail: String(err?.message ?? err) });
  } finally { session._thinkingCycleLoading = false; updateSendBtn(); }
});

effect(() => {
  const session = activeSession.value;
  const worker = session?.projectWorker;
  const pending = session?.projectWorkerPending;
  const antigravity = session?.kind === 'antigravity';
  const key = worker ? 'project.worker.placeholder' : pending ? 'project.worker.loading'
    : antigravity ? 'ask.antigravity' : 'ask.agent.unified';
  input?.setAttribute('data-i18n-placeholder', key);
  if (input) input.placeholder = t(key);
  const hint = worker ? 'project.worker.description' : pending ? 'project.worker.loading'
    : antigravity ? 'antigravity.model.hint' : '';
  if (shortcuts) {
    if (hint) shortcuts.setAttribute('data-i18n', hint);
    else shortcuts.removeAttribute('data-i18n');
    shortcuts.textContent = hint ? t(hint) : '';
    shortcuts.hidden = !hint;
  }
  syncNotice();
});

const submitSlash = async (raw) => {
  const trimmed = raw.trim();
  const space = trimmed.indexOf(" ");
  const name = space === -1 ? trimmed : trimmed.slice(0, space);
  const args = space === -1 ? "" : trimmed.slice(space + 1);
  await assertSubmitOk(await fetch(`/${currentSessionId()}/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, args }),
  }));
};

const slashAc = attachAutocomplete({
  inputEl: input,
  listEl: document.getElementById("autocomplete"),
  shouldOpen: (b) => {
    const t = b.trimStart();
    return !isExternalBackend() && t.startsWith("/") && !t.startsWith("//");
  },
  fetcher: async (buffer, signal) => {
    const r = await fetch(`/${currentSessionId()}/autocomplete?buffer=${encodeURIComponent(buffer)}`, { signal });
    if (!r.ok) return [];
    const data = await r.json();
    return data.items;
  },
  accept: (it) => {
    const trailing = it.name.includes(" ") ? "" : " ";
    input.value = it.name + trailing;
    // Trigger input so autocomplete re-evaluates for sub-command completions
    input.dispatchEvent(new Event("input", { bubbles: true }));
  },
});

// ── Lazy "#" quick-prompt autocomplete ─────────────────────────────
// prompt-manager.js (prompt list panel + "#" autocomplete) stays out of
// the first-screen module graph: it loads on the first "#" typed into the
// composer or on the first click of the prompts toolbar toggle.
let promptAcImpl = null;
let promptManagerMod = null;
let promptManagerPromise = null;

const loadPromptManager = () => {
  if (!featureEnabled('quick-prompts')) return Promise.resolve();
  if (promptManagerMod) return Promise.resolve();
  if (!promptManagerPromise) {
    // Cache the in-flight promise (not a boolean flag) so concurrent
    // triggers — typing "#" while the toolbar toggle click is awaiting —
    // share the same import instead of the later one returning early with
    // nothing ever wired up.
    promptManagerPromise = loadFeature('quick-prompts')
      .then((mod) => {
        if (!mod) { promptManagerPromise = null; return; }
        promptManagerMod = mod;
        if (input) promptAcImpl = mod.attachPromptAutocomplete(input);
      })
      .catch(() => {
        // Prompt autocomplete stays unavailable; allow a later retry.
        promptManagerPromise = null;
      });
  }
  return promptManagerPromise;
};

input?.addEventListener("input", () => {
  if (!featureEnabled('quick-prompts')) return;
  if (promptManagerMod || promptManagerPromise) return;
  if (!input.value.trimStart().startsWith("#")) return;
  loadPromptManager().then(() => {
    if (!promptAcImpl) return;
    // Replay the trigger so the freshly attached autocomplete evaluates
    // the current buffer and opens on this first "#" already.
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
});

features.subscribe(() => { if (!featureEnabled('quick-prompts')) promptAcImpl?.close(); });

// Stub delegating to the real autocomplete once prompt-manager.js loads;
// inert (never opens) until then.
const promptAc = {
  hasSelection: () => featureEnabled('quick-prompts') && (promptAcImpl?.hasSelection() ?? false),
  acceptCurrent: () => { if (featureEnabled('quick-prompts')) promptAcImpl?.acceptCurrent(); },
  close: () => promptAcImpl?.close(),
};
const atAc = attachAtMentionAutocomplete(input);

const acceptAc = () => {
  if (atAc.hasSelection()) { atAc.acceptCurrent(); return true; }
  if (promptAc.hasSelection()) { promptAc.acceptCurrent(); return true; }
  if (slashAc.hasSelection()) { slashAc.acceptCurrent(); return true; }
  return false;
};

/** Throw (with the server's response text) when a submit request is rejected. */
const assertSubmitOk = async (res) => {
  if (res.ok) return;
  const detail = await res.text().catch(() => "");
  throw new Error(detail || `HTTP ${res.status}`);
};

const doSubmit = async (original, retry = false, retryImages = []) => {
  const query = retry ? original : original.trim();
  const sv = activeSession.peek();
  if (!sv || !canCompose(sv) || sv._backendSwitchPending || decodingImages.has(sv.id)) return;
  if (selectionPending(sv)) {
    toast(t('submit.configPending'), { type: 'info' });
    return;
  }
  // Never consume the current draft or mutate an error card's image references.
  const draft = retry ? retryImages.slice() : attachedImages;
  if (!query && !draft.length) return;
  const external = isExternalBackend();
  const slash = !retry && !external && query.startsWith("/");
  if (pendingSubmits.has(sv.id) || sv.state.isSubmitting || (external && sv.state.isProcessing)) {
    toast(t("submit.busy"), { type: "info" });
    return;
  }
  const taskCommand = slash && /^\/tasks(?:\s|$)/.test(query);
  if (!taskCommand) {
    sv.state.lastQuery = query;
    queryHistory.push(query);
  }
  pendingSubmits.add(sv.id);
  sv.state.isSubmitting = true;
  document.dispatchEvent(new CustomEvent('ash:busy-change'));
  const hadImageFailure = failedImageDrafts.delete(draft);
  if (!retry) {
    mediaInput.cancel();
    input.value = "";
    input.style.height = "";
    // Return focus while the submit gesture still owns it, never after the response.
    input.focus({ preventScroll: true });
    updateSendBtn();
    slashAc.close();
    promptAc.close();
    atAc.close();
  }
  let optimisticBox = null;
  let optimisticSep = null;
  if (!slash) {
    optimisticSep = document.createElement("div");
    optimisticSep.className = "turn-sep";
    optimisticSep.innerHTML =
      `<span class="turn-line"></span>` +
      (sv.state.cwd ? `<span class="turn-cwd">${escape(sv.state.cwd)}</span>` : "") +
      `<span class="turn-time">${new Date().toLocaleTimeString()}</span>` +
      `<span class="turn-line"></span>`;
    appendAfterPending(sv, optimisticSep);
    optimisticBox = createUserBox(query, draft.length > 0 ? draft : null);
    optimisticBox.classList.add("pending");
    optimisticBox.dataset.queueHeading = t("queue.heading");
    optimisticBox.dataset.queued = query;
    // Correlation only, not an authorization or a replay key.
    optimisticBox.dataset.submissionId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    appendAfterPending(sv, optimisticBox);
  }
  // The input stays enabled so keystrokes during slow submits aren't
  // swallowed; sv.state.isSubmitting above guards against double submits.
  const sid = sv.id;
  const delivery = sv.state.isProcessing ? deliveryMode : undefined;
  const sentImages = draft.slice();
  try {
    if (taskCommand) {
      const args = query.slice(6).trim();
      const report = !args || args === 'list' ? globalThis.AsHubConversationPresentation.taskReport(document.documentElement.lang.startsWith('zh')) : null;
      sv.taskReport = report;
      let result;
      try {
        const res = await fetch(`/${sid}/native-tasks`, {method:'POST', headers:{'Content-Type':'application/json'},
          body:JSON.stringify({args, epoch:sv.taskListEpoch})});
        await assertSubmitOk(res);
        result = await res.json();
      } finally {
        if (!result || activeSession.peek() !== sv) sv.taskReport = null;
      }
      if (activeSession.peek() === sv) {
        const dialog = document.createElement('dialog');
        dialog.className = 'native-task-report';
        const close = document.createElement('button');
        close.textContent = '×'; close.setAttribute('aria-label', 'Close');
        close.onclick = () => dialog.close();
        const text = document.createElement('div');
        text.textContent = result.message;
        if (report) sv.taskListEpoch = report.mount(text, result) ? result.epoch : undefined;
        dialog.append(close, text);
        dialog.onclose = () => { if (sv.taskReport === report) sv.taskReport = null; dialog.remove(); };
        document.body.append(dialog); dialog.showModal();
      }
    } else if (slash) {
      await submitSlash(query);
    } else {
      // Upload images first, then submit with server IDs.
      let imageRefs = sentImages;
      if (sentImages.length) try {
        const uploaded = await Promise.all(
          sentImages.map(async (img) => {
            if (img.id) return { id: img.id, mimeType: img.mimeType };
            const r = await fetch("/api/upload", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ...img, sessionId: sid }),
            });
            if (!r.ok) throw new Error("upload failed");
            const { id } = await r.json();
            return { id, mimeType: img.mimeType };
          }),
        );
        imageRefs = uploaded;
      } catch {
        // Fallback: use base64 directly if upload fails
      }
      await assertSubmitOk(await fetch(`/${sid}/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Alpha-Submission": optimisticBox.dataset.submissionId },
        body: JSON.stringify({ query, images: imageRefs.length ? imageRefs : undefined, delivery }),
      }));
    }
  } catch (e) {
    // SSE can confirm admission or consumption before the HTTP response is lost.
    if (!optimisticBox?.dataset.queueId && !optimisticBox?.dataset.turn) {
      console.error("submit failed", e);
      optimisticBox?.remove();
      optimisticSep?.remove();
      toast(t("submit.failed"), { type: "error", detail: String(e?.message || e) });
      if (hadImageFailure) failedImageDrafts.add(draft);
      if (!retry) restoreDraft(sid, original);
      return;
    }
  } finally {
    pendingSubmits.delete(sid);
    sv.state.isSubmitting = false;
    document.dispatchEvent(new CustomEvent('ash:busy-change'));
  }
  if (!slash && sentImages.length) {
    for (const img of sentImages) { const i = draft.indexOf(img); if (i >= 0) draft.splice(i, 1); }
    if (sid === currentSessionId()) { renderImagePreviews(); updateSendBtn(); }
  }
};

document.addEventListener('ash:retry-query', event => {
  const { session, query, images = [] } = event.detail;
  if (session === activeSession.peek() && (query?.trim() || images.length)) return doSubmit(query ?? '', true, images);
});

form?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const session = activeSession.peek();
  if (!canCompose(session) || decodingImages.has(session.id) || acceptAc()) return;
  await doSubmit(input.value);
});

const isMac = document.documentElement.dataset.platform === "darwin";

const killRange = (start, end) => {
  if (start >= end) return;
  input.setSelectionRange(start, end);
  if (document.execCommand && document.execCommand("delete")) return;
  const v = input.value;
  input.value = v.slice(0, start) + v.slice(end);
  input.setSelectionRange(start, start);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

input?.addEventListener("keydown", (ev) => {
  if (ev.isComposing || ev.keyCode === 229 || !canCompose(activeSession.peek())) return;
  if (isMac && ev.altKey && !ev.metaKey && !ev.ctrlKey && (ev.code === "KeyB" || ev.code === "KeyF")) {
    ev.preventDefault();
    const forward = ev.code === "KeyF";
    const v = input.value;
    const dir = input.selectionDirection;
    const active = dir === "backward" ? input.selectionStart : input.selectionEnd;
    let i = ev.shiftKey ? active : (forward ? input.selectionEnd : input.selectionStart);
    if (forward) {
      while (i < v.length && /\s/.test(v[i])) i++;
      while (i < v.length && /\S/.test(v[i])) i++;
    } else {
      while (i > 0 && /\s/.test(v[i - 1])) i--;
      while (i > 0 && /\S/.test(v[i - 1])) i--;
    }
    if (!ev.shiftKey) { input.setSelectionRange(i, i); return; }
    const anchor = dir === "backward" ? input.selectionEnd : input.selectionStart;
    if (i < anchor) input.setSelectionRange(i, anchor, "backward");
    else input.setSelectionRange(anchor, i, "forward");
    return;
  }
  if (ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
    const k = ev.key.toLowerCase();
    const isKill = k === "k" || (isMac && (k === "u" || k === "w"));
    if (isKill) {
      ev.preventDefault();
      const v = input.value;
      const s = input.selectionStart, e = input.selectionEnd;
      if (s !== e) { killRange(s, e); return; }
      if (k === "k") {
        let lineEnd = v.indexOf("\n", s);
        if (lineEnd === -1) lineEnd = v.length;
        const target = lineEnd === s && lineEnd < v.length ? lineEnd + 1 : lineEnd;
        killRange(s, target);
      } else if (k === "u") {
        const lineStart = v.lastIndexOf("\n", s - 1) + 1;
        killRange(lineStart, s);
      } else {
        let i = s;
        while (i > 0 && /\s/.test(v[i - 1])) i--;
        while (i > 0 && /\S/.test(v[i - 1])) i--;
        killRange(i, s);
      }
      return;
    }
  }
  if (ev.shiftKey) return;
  if (ev.key === "Enter") {
    // Shift+Enter = newline. Enter always submits directly,
    // bypassing autocomplete accept — Tab is for selecting items.
    ev.preventDefault();
    if (input.value.trim() || attachedImages.length) doSubmit(input.value);
  } else if (ev.key === "ArrowUp" && (!input.value || queryHistory._index !== -1) && queryHistory.hasItems) {
    ev.preventDefault();
    const recalled = queryHistory.recallUp(input.value);
    if (recalled !== null) {
      input.value = recalled;
      input.setSelectionRange(input.value.length, input.value.length);
      // Sync the action without dispatching input (which also opens autocomplete).
      updateSendBtn();
    }
  } else if (ev.key === "ArrowDown" && queryHistory._index !== -1) {
    ev.preventDefault();
    const recalled = queryHistory.recallDown();
    if (recalled !== null) {
      input.value = recalled;
      input.setSelectionRange(input.value.length, input.value.length);
      // Sync the action without dispatching input (which also opens autocomplete).
      updateSendBtn();
    }
  }
});

// Autosize is handled natively by `field-sizing: content` on the textarea
// (see live.css).  The previous JS implementation forced a synchronous
// reflow on EVERY keystroke (height="auto" → read scrollHeight → write
// height), which blocked the renderer and made typing lag on weaker GPUs
// (Windows / Intel Mac).  Removing it eliminates that per-keystroke reflow.
// (kept as a no-op listener removal note — no height writes here anymore)

document.addEventListener("keydown", (ev) => {
  const meta = ev.metaKey || ev.ctrlKey;
  if (meta && (ev.key === "k" || ev.key === "K")) {
    if (document.activeElement === input) return;
    ev.preventDefault();
    input?.focus();
  }
});

export const setComposerTextForSession = (sid, text) => {
  if (!sid) return;
  textDrafts.set(sid, { text: text ?? "" });
  if (currentSessionId() === sid) {
    setComposerText(text);
  }
};

export const setComposerText = (text) => {
  if (!input) return;
  input.value = text ?? "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
};

export const cancelTurn = () => {
  const sid = currentSessionId();
  if (!sid) return;
  if (!state.isProcessing) return;
  if (sendBtn && sendBtn.classList.contains("busy")) {
    sendBtn.classList.add("flash");
    setTimeout(() => sendBtn.classList.remove("flash"), 200);
  }
  fetch(`/${sid}/cancel`, { method: "POST" }).catch(() => {});
};
