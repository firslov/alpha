import { effect as networkEffect } from "../vendor/signals-core.js";
import { networkPolicy, loadNetworkPolicy, saveNetworkPolicy } from "./network-settings.js";
import { t } from "./i18n.js";
import { toast } from "./toast.js";
import { activeSessionId } from "./store.js";
import { invalidateModelCache, setModelCache, getModelCacheGeneration } from "./sse.js";

const configOverlay = document.getElementById("config-overlay");
const configToggle = document.getElementById("config-toggle");
const configClose = document.getElementById("config-close");
const configReset = document.getElementById("config-reset");

const configBodySimple = document.getElementById("config-body-simple");
const configProvider = document.getElementById("config-provider");
const configProviderDesc = document.getElementById("config-provider-desc");
const configApikey = document.getElementById("config-apikey");
const configApikeyToggle = document.getElementById("config-apikey-toggle");
const configSaveSimple = document.getElementById("config-save-simple");
const configUnsaved = document.getElementById("config-unsaved");
const cwdInput = document.getElementById("config-default-cwd");
const scaleSelect = document.getElementById("config-scale");

const configBodyAdvanced = document.getElementById("config-body-advanced");
const configEditor = document.getElementById("config-editor");
const configSave = document.getElementById("config-save");
const configFormat = document.getElementById("config-format");
const configValid = document.getElementById("config-valid");
const configInvalid = document.getElementById("config-invalid");

const configModeTabs = document.getElementById("config-mode-tabs");

let panelProviderCatalog = null;
let configMode = "simple";
let originalConfig = "";
const credentialEdits = new Map();
let inferDefaultFromKey = true;
let serverConfig = "";
let panelProviderRevision = "";
let originalApiKey = "";
let simpleProviderId = "";
let configLoadGeneration = 0;
let configReady = false;
let configSaving = false;
let configSaveOwner = -1;
const configLoadState = document.getElementById("config-load-state");
const configLoadMessage = document.getElementById("config-load-message");
const configLoadRetry = document.getElementById("config-load-retry");

const setConfigReady = (ready) => {
  configReady = ready;
  // Leave the close button available while loading or recovering from failure.
  const editingLocked = !ready || (configSaving && configSaveOwner === configLoadGeneration);
  configBodySimple.inert = editingLocked || !panelProviderCatalog;
  configBodyAdvanced.inert = editingLocked;
  configModeTabs.inert = editingLocked;
  configSave.disabled = !ready || configSaving;
  configSaveSimple.disabled = !ready || configSaving || !panelProviderCatalog || !configProvider.value;
  configModeTabs.querySelectorAll(".p-seg-item").forEach(tab => { tab.disabled = tab.dataset.mode === "simple" && !panelProviderCatalog; });
  configReset.disabled = editingLocked;
  configFormat.disabled = editingLocked;
  if (!ready) configValid.hidden = configInvalid.hidden = true;
  updateUnsaved();
};

let providerCatalog = null;
let providerCatalogPromise = null;
let providerCatalogGeneration = 0;

const invalidateProviderCatalog = () => {
  providerCatalogGeneration++;
  providerCatalog = null;
  providerCatalogPromise = null;
};
document.addEventListener("ash:models-changed", invalidateProviderCatalog);

const PROVIDER_LABELS = {
  deepseek: "DeepSeek",
  gemini: "Google Gemini",
  zhipu: "Z.AI",
  openrouter: "OpenRouter",
  "zai-coding-plan": "Z.AI Coding Plan",
};

export const providerLabel = (id) => Object.hasOwn(PROVIDER_LABELS, id) ? PROVIDER_LABELS[id] : id;

const providerEntry = (id) =>
  (panelProviderCatalog ?? providerCatalog)?.providers?.find((p) => p.name === id) ?? null;

const providerDescription = (id) => {
  const key = `provider.desc.${id}`;
  const text = t(key);
  if (text && text !== key) return text;
  const p = providerEntry(id);
  return p?.defaultModel ? `default: ${p.defaultModel}` : "";
};

export const loadProviderCatalog = async ({ force = false } = {}) => {
  if (force) invalidateProviderCatalog();
  if (providerCatalog) return providerCatalog;
  if (providerCatalogPromise) return providerCatalogPromise;

  const generation = providerCatalogGeneration;
  const pending = (async () => {
    try {
      const r = await fetch("/api/models", { headers: { Prefer: 'respond-async' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      if (generation !== providerCatalogGeneration) return loadProviderCatalog();
      if (!Array.isArray(data?.providers) || !data.providers.every(p =>
        typeof p?.name === "string" && Array.isArray(p.models) &&
        p.models.every(m => typeof m?.id === "string"))) {
        throw new Error("Invalid provider catalog");
      }
      // This catalog feeds only API-key forms, not the agent model picker.
      providerCatalog = { ...data, providers: data.providers.filter(p => p.name !== 'antigravity') };
      return providerCatalog;
    } catch (err) {
      if (generation !== providerCatalogGeneration) return loadProviderCatalog();
      console.error("[providers] catalog fetch failed:", err);
      return null;
    }
  })().finally(() => {
    if (providerCatalogPromise === pending) {
      providerCatalogPromise = null;
    }
  });
  providerCatalogPromise = pending;
  return pending;
};

const populateProviderSelect = () => {
  if (!configProvider || !panelProviderCatalog) return;
  const ids = (panelProviderCatalog.providers ?? []).map((p) => p.name);
  const current = configProvider.value;
  configProvider.replaceChildren(...ids.map(id => {
    const option = document.createElement("option");
    option.value = id;
    option.textContent = providerLabel(id);
    return option;
  }));
  configProvider.value = current && ids.includes(current) ? current : ids[0] ?? "";
};

// Keep explicit JSON settings separate from pending credential edits. Reverting
// an input then restores the original entry, including whether it existed.
const providerDraft = (edits = credentialEdits) => {
  const config = JSON.parse(originalConfig || "{}");
  for (const [id, key] of edits) {
    config.providers ??= {};
    const provider = { ...config.providers[id] };
    if (key) {
      provider.apiKey = key;
      if (inferDefaultFromKey && !config.defaultProvider) config.defaultProvider = id;
    } else {
      delete provider.apiKey;
    }
    config.providers = { ...config.providers, [id]: provider };
  }
  return config;
};

const buildConfig = (providerId = configProvider.value, edits = credentialEdits) => {
  if (!providerId || providerId === 'antigravity') return null;
  const apiKey = _revealedApiKey && configApikey.value === _revealedApiKey
    ? _maskedApiKey : configApikey.value.trim();
  const base = JSON.parse(originalConfig || "{}");
  if (apiKey === (base.providers?.[providerId]?.apiKey ?? "")) edits.delete(providerId);
  else edits.set(providerId, apiKey);
  return providerDraft(edits);
};

let savedCwd = "", savedScale = "1";
const loadLocalPreferences = () => {
  savedCwd = "";
  savedScale = "1";
  try {
    savedCwd = localStorage.getItem("ash.default-cwd") ?? "";
    const scale = localStorage.getItem("ash.scale");
    if (scale && scaleSelect?.querySelector(`option[value="${scale}"]`)) savedScale = scale;
  } catch {}
  if (cwdInput) cwdInput.value = savedCwd;
  if (scaleSelect) scaleSelect.value = savedScale;
};

// Whitespace alone clears the default; spaces in a real path are significant.
const draftCwd = () => cwdInput.value.trim() ? cwdInput.value : "";

// Preview the same payload as Save without committing edits (or a revealed key).
// Browsing providers and the independently persisted switches are not draft edits.
const updateUnsaved = () => {
  if (!configReady || configMode !== "simple") {
    configUnsaved.hidden = true;
    return;
  }
  const draft = buildConfig(configProvider.value, new Map(credentialEdits)) ?? providerDraft();
  configUnsaved.hidden = JSON.stringify(draft, null, 2) === serverConfig
    && (!cwdInput || draftCwd() === savedCwd)
    && (!scaleSelect || scaleSelect.value === savedScale);
};
cwdInput?.addEventListener("input", updateUnsaved);
scaleSelect?.addEventListener("change", updateUnsaved);

// Preserve undo for simple-form edits when someone changes a different
// provider or an unrelated field in the JSON editor.
const acceptAdvancedDraft = (edited) => {
  const preview = providerDraft();
  if (JSON.stringify(preview) === JSON.stringify(edited)) return;
  const previous = JSON.parse(originalConfig || "{}");
  const base = JSON.parse(JSON.stringify(edited));
  const defaultEdited = base.defaultProvider !== preview.defaultProvider;
  // Capture where the default came from before reconciling removed or edited keys.
  const inferredDefault = !defaultEdited && !previous.defaultProvider && credentialEdits.has(preview.defaultProvider);
  if (defaultEdited) inferDefaultFromKey = Boolean(base.defaultProvider);
  for (const id of credentialEdits.keys()) {
    const provider = base.providers?.[id];
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) {
      credentialEdits.delete(id);
      continue;
    }
    const prior = previous.providers?.[id];
    if (provider.apiKey !== preview.providers?.[id]?.apiKey) {
      if (typeof provider.apiKey !== "string" || !provider.apiKey || provider.apiKey === prior?.apiKey) {
        credentialEdits.delete(id);
        continue;
      }
      // A replacement is still an edit to the same credential. Keep its order
      // and allow undo without making the preview's default permanent.
      credentialEdits.set(id, provider.apiKey);
    }
    if (Object.hasOwn(prior ?? {}, "apiKey")) provider.apiKey = prior.apiKey;
    else delete provider.apiKey;
    if (!Object.hasOwn(previous.providers ?? {}, id) && !Object.keys(provider).length) delete base.providers[id];
  }
  if (inferredDefault) {
    if (Object.hasOwn(previous, "defaultProvider")) base.defaultProvider = previous.defaultProvider;
    else delete base.defaultProvider;
  }
  if (credentialEdits.size && base.providers && !Object.keys(base.providers).length && !Object.hasOwn(previous, "providers")) delete base.providers;
  originalConfig = JSON.stringify(base, null, 2);
};

const parseConfigToSimple = (config) => {
  const knownIds = (panelProviderCatalog?.providers ?? []).map(p => p.name);
  const fallback = knownIds[0] ?? "";

  if (!config || typeof config !== "object" || Object.keys(config).length === 0) {
    configProvider.value = fallback;
    configApikey.value = "";
    simpleProviderId = configProvider.value;
    originalApiKey = "";
    return;
  }

  const dp = config.defaultProvider;
  let detectedProvider = null;
  let detectedApiKey = "";

  if (dp && knownIds.includes(dp)) {
    detectedProvider = dp;
  } else if (config.providers && typeof config.providers === "object") {
    for (const key of Object.keys(config.providers)) {
      if (knownIds.includes(key)) { detectedProvider = key; break; }
    }
  }

  if (detectedProvider) {
    configProvider.value = detectedProvider;
    if (config.providers && config.providers[detectedProvider]) {
      const p = config.providers[detectedProvider];
      if (typeof p.apiKey === "string") {
        detectedApiKey = p.apiKey;
      }
    }
  } else {
    configProvider.value = fallback;
  }

  configApikey.value = detectedApiKey;
  simpleProviderId = configProvider.value;
  originalApiKey = storedApiKey(simpleProviderId);
};

const updateProviderDesc = () => {
  if (!configProviderDesc) return;
  configProviderDesc.textContent = providerDescription(configProvider.value);
};

const validateJson = () => {
  const val = configEditor.value;
  try {
    const parsed = JSON.parse(val);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected settings object");
    configValid.hidden = false;
    configInvalid.hidden = true;
    configEditor.classList.remove("config-error");
    return true;
  } catch {
    configValid.hidden = true;
    configInvalid.hidden = false;
    configEditor.classList.add("config-error");
    return false;
  }
};

const switchConfigMode = (mode) => {
  if (mode === "simple" && !panelProviderCatalog) mode = "advanced";
  // An incomplete advanced draft cannot be represented by the simple form.
  // Keep it visible until corrected; initial/retry loads already supply a valid object.
  if (configReady && configMode === "advanced" && mode === "simple" && !validateJson()) {
    configEditor.focus();
    return;
  }
  resetApiKeyReveal();
  configMode = mode;
  configSaveSimple.hidden = configReset.hidden = mode !== 'simple';
  configFormat.hidden = configSave.hidden = mode !== 'advanced';
  configValid.hidden = configInvalid.hidden = configUnsaved.hidden = true;

  configModeTabs.querySelectorAll(".p-seg-item").forEach((tab) => {
    tab.classList.toggle("active", tab.dataset.mode === mode);
  });

  if (mode === "simple") {
    configBodySimple.removeAttribute("hidden");
    configBodyAdvanced.setAttribute("hidden", "");
    const edited = JSON.parse(configEditor.value || "{}");
    acceptAdvancedDraft(edited);
    parseConfigToSimple(providerDraft());
    updateProviderDesc();
    setConfigReady(configReady);
  } else {
    configBodySimple.setAttribute("hidden", "");
    configBodyAdvanced.removeAttribute("hidden");
    const config = panelProviderCatalog ? buildConfig() : null;
    configEditor.value = config
      ? JSON.stringify(config, null, 2)
      : originalConfig || "{}";
    validateJson();
    configEditor.focus();
  }
};

let apiKeyVisible = false;
let apiKeyRequest = 0;
let _maskedApiKey = "";
let _revealedApiKey = "";
configApikey?.addEventListener("input", () => {
  apiKeyRequest++;
  _revealedApiKey = "";
  updateUnsaved();
});
configApikeyToggle?.addEventListener("click", async () => {
  const request = ++apiKeyRequest;
  apiKeyVisible = !apiKeyVisible;
  configApikey.type = apiKeyVisible ? "text" : "password";
  configApikeyToggle.classList.toggle("showing", apiKeyVisible);
  if (apiKeyVisible) {
    // GET /api/config masks API keys by design — fetch the real value on
    // demand so the "show" button actually reveals it.
    _maskedApiKey = configApikey.value;
    const providerId = configProvider.value;
    if (providerId && originalApiKey && configApikey.value === originalApiKey) {
      try {
        const r = await fetch(`/api/config/apikey?provider=${encodeURIComponent(providerId)}`);
        if (r.ok) {
          const data = await r.json();
          if (typeof data.apiKey === "string" && data.apiKey && apiKeyVisible && request === apiKeyRequest && configProvider.value === providerId) {
            _revealedApiKey = data.apiKey;
            configApikey.value = data.apiKey;
          }
        }
      } catch { /* keep masked */ }
    }
  } else {
    // Restore the masked placeholder so the real key doesn't linger in the
    // DOM after hiding — but only if the user didn't edit the revealed key.
    if (_revealedApiKey && configApikey.value === _revealedApiKey) {
      configApikey.value = _maskedApiKey;
    }
    _revealedApiKey = "";
  }
});

// Only server placeholders may be revealed. Draft values must never trigger
// a read that could restore an older credential over an edit or deletion.
const storedApiKey = (id) => {
  try {
    const key = JSON.parse(serverConfig || "{}").providers?.[id]?.apiKey;
    return typeof key === "string" ? key : "";
  } catch { return ""; }
};
const resetApiKeyReveal = () => {
  ++apiKeyRequest;
  apiKeyVisible = false;
  if (_revealedApiKey && configApikey.value === _revealedApiKey) configApikey.value = _maskedApiKey;
  _maskedApiKey = "";
  _revealedApiKey = "";
  configApikey.type = "password";
  configApikeyToggle?.classList.remove("showing");
};

configProvider?.addEventListener("change", () => {
  resetApiKeyReveal();
  // The select has already changed, but the input still belongs to the
  // previous provider. Merge it into the draft before showing the next one.
  const draft = buildConfig(simpleProviderId);
  simpleProviderId = configProvider.value;
  const key = draft?.providers?.[simpleProviderId]?.apiKey;
  configApikey.value = typeof key === "string" ? key : "";
  originalApiKey = storedApiKey(simpleProviderId);
  updateProviderDesc();
  setConfigReady(configReady);
});

let configOpener = null;
export const setConfigOpen = async (on) => {
  const wasOpen = !configOverlay.hidden;
  if (!on && autoApproveArmed) disarmAutoApprove();
  // Like other drawers, publish the layout state directly on the shell.
  document.querySelector('.app')?.classList.toggle('config-open', on);
  if (on && !wasOpen) {
    const active = document.activeElement;
    configOpener = active && active !== document.body && !configOverlay.contains(active) ? active : configToggle;
  }
  credentialEdits.clear();
  inferDefaultFromKey = true;
  const generation = ++configLoadGeneration;
  setConfigReady(false);
  resetApiKeyReveal();
  if (on) {
    panelProviderCatalog = null;
    configOverlay.removeAttribute("hidden");
    configToggle?.classList.add("active");
    if (!wasOpen) configClose?.focus();

    configLoadState.hidden = false;
    configLoadMessage.textContent = t("loading");
    configLoadRetry.hidden = true;
    const catalog = await loadProviderCatalog();
    if (generation !== configLoadGeneration) return;
    panelProviderCatalog = catalog;
    populateProviderSelect();

    let rawConfig, revision;
    try {
      const r = await fetch("/api/config");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      revision = r.headers?.get("X-asHub-Provider-Revision") || "";
      rawConfig = await r.json();
      if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
        throw new Error("Invalid configuration");
      }
    } catch {
      if (generation !== configLoadGeneration) return;
      configLoadMessage.textContent = t("config.load.failed");
      configLoadRetry.hidden = false;
      return;
    }
    if (generation !== configLoadGeneration) return;
    originalConfig = JSON.stringify(rawConfig, null, 2);
    panelProviderRevision = revision;
    serverConfig = originalConfig;
    configEditor.value = originalConfig;

    switchConfigMode("simple");
    setConfigReady(true);
    configLoadState.hidden = !!catalog;
    if (!catalog) {
      configLoadMessage.textContent = t("config.catalog.failed");
      configLoadRetry.hidden = false;
    }

    loadLocalPreferences();
    updateUnsaved();
  } else {
    const active = document.activeElement;
    const returnFocus = wasOpen && (!active || active === document.body || configOverlay.contains(active));
    configOverlay.setAttribute("hidden", "");
    configToggle?.classList.remove("active");
    const opener = configOpener;
    configOpener = null;
    if (returnFocus) {
      if (opener?.isConnected) opener.focus();
      if (document.activeElement !== opener) configToggle?.focus();
    }
  }
};

configLoadRetry?.addEventListener("click", async () => {
  if (!configReady) return setConfigOpen(true);
  // Catalog-only retry must not replace the editable advanced draft.
  const generation = configLoadGeneration;
  configLoadRetry.disabled = true;
  try {
    const catalog = await loadProviderCatalog({ force: true });
    if (generation !== configLoadGeneration || !catalog) return;
    panelProviderCatalog = catalog;
    populateProviderSelect();
    setConfigReady(configReady);
    configLoadState.hidden = true;
  } finally { configLoadRetry.disabled = false; }
});

configModeTabs?.addEventListener("click", (ev) => {
  if (!configReady) return;
  const tab = ev.target.closest(".p-seg-item");
  if (!tab || tab.dataset.mode === configMode) return;
  switchConfigMode(tab.dataset.mode);
});

configEditor?.addEventListener("input", () => { resetApiKeyReveal(); validateJson(); });

configEditor?.addEventListener("keydown", (ev) => {
  if (ev.key === "Tab") {
    if (ev.defaultPrevented || ev.isComposing || ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    ev.preventDefault();
    const start = configEditor.selectionStart;
    const end = configEditor.selectionEnd;
    configEditor.value = configEditor.value.substring(0, start) + "  " + configEditor.value.substring(end);
    configEditor.selectionStart = configEditor.selectionEnd = start + 2;
  }
  if (ev.key === "s" && (ev.metaKey || ev.ctrlKey)) {
    ev.preventDefault();
    configSave?.click();
  }
});

let doSave = async (jsonStr, revision = "") => {
  try {
    const r = await fetch("/api/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...(revision ? { "X-asHub-Provider-Revision": revision } : {}) },
      body: jsonStr,
    });
    if (!r.ok) throw new Error(await r.text());
    const generation = invalidateModelCache();
    document.dispatchEvent(new CustomEvent("ash:models-changed"));
    // OpenRouter fetches models asynchronously after re-registration.
    // Poll for up to 12 seconds, then cache whatever is available.
    let attempts = 0;
    const pollModels = async () => {
      if (generation !== getModelCacheGeneration()) return;
      if (attempts++ > 12) {
        // Final fetch to pick up current state
        try {
          const r = await fetch("/api/models", { headers: { Prefer: 'respond-async' } });
          if (r.ok) setModelCache(await r.json(), generation);
        } catch { /* ignore */ }
        return;
      }
      try {
        const r = await fetch("/api/models", { headers: { Prefer: 'respond-async' } });
        if (!r.ok) return;
        const data = await r.json();
        if (generation !== getModelCacheGeneration()) return;
        const hasOpenRouter = (data.providers || []).some((p) => p.name === "openrouter" && (p.models?.length || 0) > 1);
        if (hasOpenRouter && setModelCache(data, generation)) return;
      } catch { /* ignore */ }
      setTimeout(pollModels, 1000);
    };
    setTimeout(pollModels, 1500);
    toast(t("config.save.done"), { type: "success" });
    // Surface the risky state after every settings save.
    if (autoApproveConfirmed && configOverlay.querySelector('[data-i18n="permission.auto_approve.legacy"]')?.hidden) {
      toast(t("permission.auto_approve.on"), { type: "info" });
    }
    return true;
  } catch (e) {
    toast(t("config.save.failed", { msg: e.message ?? e }), { type: "error" });
    return false;
  }
};

// Minimal save for the first-run onboarding: merge provider + apiKey into
// the current server config (GET then merged PUT), leaving other fields —
// and other providers' settings — untouched.
export const saveProviderApiKey = async (providerId, apiKey) => {
  if (!providerId || providerId === 'antigravity') return false;
  let existing, revision;
  try {
    const r = await fetch("/api/config");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    revision = r.headers?.get("X-asHub-Provider-Revision") || "";
    existing = await r.json();
  } catch (e) {
    toast(t("config.save.failed", { msg: e.message ?? e }), { type: "error" });
    return false;
  }
  if (!existing || typeof existing !== "object") existing = {};
  const prev =
    existing.providers && typeof existing.providers[providerId] === "object"
      ? existing.providers[providerId]
      : {};
  const config = {
    ...existing,
    providers: {
      ...(existing.providers ?? {}),
      [providerId]: { ...prev, apiKey },
    },
    defaultProvider: existing.defaultProvider || providerId,
  };
  return doSave(JSON.stringify(config, null, 2) + "\n", revision);
};

// A save belongs to the opening that started it. Its eventual completion
// must not replace or close a later draft (including onboarding saves).
const savePanelConfig = async (jsonStr) => {
  if (!configReady || configSaving) return false;
  const owner = configLoadGeneration;
  configSaveOwner = owner;
  configSaving = true;
  setConfigReady(configReady);
  try {
    const ok = await doSave(jsonStr, panelProviderRevision);
    if (ok && owner === configLoadGeneration) {
      originalConfig = jsonStr;
      setConfigOpen(false);
    }
    return ok;
  } finally {
    configSaving = false;
    setConfigReady(configReady);
  }
};

configSave?.addEventListener("click", async () => {
  if (!configReady || configSaving) return;
  if (!validateJson()) return;
  await savePanelConfig(configEditor.value);
});

configSaveSimple?.addEventListener("click", async () => {
  if (!configReady || configSaving || !panelProviderCatalog) return;
  const config = buildConfig();
  if (!config) { toast(t("config.provider.required"), { type: "error" }); return; }

  // Snapshot only this submission's edits. A reopened panel owns a new draft.
  const cwd = cwdInput ? draftCwd() : savedCwd;
  const scale = scaleSelect?.value ?? savedScale;
  const cwdChanged = cwd !== savedCwd;
  const scaleChanged = scale !== savedScale;
  if (!await savePanelConfig(JSON.stringify(config, null, 2) + "\n")) return;

  if (cwdChanged) {
    try {
      if (cwd) localStorage.setItem("ash.default-cwd", cwd);
      else localStorage.removeItem("ash.default-cwd");
    } catch {
      toast(t("config.save.failed", { msg: t("default.cwd") }), { type: "error" });
    }
  }
  if (scaleChanged) {
    try {
      localStorage.setItem("ash.scale", scale);
      applyScale(scale);
    } catch {
      toast(t("config.save.failed", { msg: t("display.scale") }), { type: "error" });
    }
  }
});

configFormat?.addEventListener("click", () => {
  try {
    const parsed = JSON.parse(configEditor.value);
    configEditor.value = JSON.stringify(parsed, null, 2);
    validateJson();
  } catch {}
});

configReset?.addEventListener("click", () => {
  if (!configReady) return;
  credentialEdits.clear();
  inferDefaultFromKey = true;
  loadLocalPreferences();
  resetApiKeyReveal();
  if (configMode === "advanced") {
    configEditor.value = serverConfig;
    originalConfig = serverConfig;
    validateJson();
  } else {
    originalConfig = serverConfig;
    configEditor.value = serverConfig;
    parseConfigToSimple(JSON.parse(serverConfig || "{}"));
    updateProviderDesc();
    updateUnsaved();
  }
});

configClose?.addEventListener("click", () => setConfigOpen(false));

document.addEventListener("langchange", () => {
  updateNotifyLabels();
  if (autoApproveArmed && autoApproveToggleLabel) {
    autoApproveToggleLabel.textContent = t("permission.auto_approve.confirm");
  }
  if (autoApproveRiskEl && !autoApproveRiskEl.hidden) {
    autoApproveRiskEl.textContent = t("permission.auto_approve.risk");
  }
  if (configOverlay && !configOverlay.hasAttribute("hidden")) {
    updateProviderDesc();
  }
});

// Directory picker for default cwd
document.getElementById("config-cwd-pick")?.addEventListener("click", async () => {
  const input = cwdInput;
  const generation = configLoadGeneration;
  if (!input) return;
  try {
    if (window.electronAPI?.pickDirectory) {
      const result = await window.electronAPI.pickDirectory();
      if (result?.cwd && generation === configLoadGeneration && configReady && !configSaving) {
        input.value = result.cwd;
        updateUnsaved();
      }
    }
  } catch {}
});

// Display scale — applied at boot by client.js (this module is lazy-loaded)
// and re-applied here on settings save.
const applyScale = (val) => {
  const scale = parseFloat(val) || 1;
  document.documentElement.style.fontSize = `${scale * 100}%`;
};

import { registerPanel } from './panel-manager.js';
// Granting requires a live approval card. Settings can only revoke.
const revokeCollaboration = document.getElementById('config-revoke-collaboration');
let grantSeq = 0;
async function refreshCollaboration(revoke = false) {
  const id = activeSessionId.peek(), seq = ++grantSeq;
  if (!revokeCollaboration) return;
  if (revoke && revokeCollaboration.dataset.sessionId !== id) return refreshCollaboration();
  revokeCollaboration.dataset.sessionId = id;
  revokeCollaboration.hidden = true;
  if (!id) return;
  try {
    const response = await fetch(`/${id}/collaboration-grant`, { method: revoke ? 'DELETE' : 'GET' });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    const { active } = await response.json();
    if (seq === grantSeq && id === activeSessionId.peek()) revokeCollaboration.hidden = !active;
  } catch (error) {
    if (revoke) { toast(String(error), { type: 'error' }); void refreshCollaboration(); }
  }
}
revokeCollaboration?.addEventListener('click', () => void refreshCollaboration(true));

// Auto-approve toggle — load when config panel opens
const autoApproveToggle = document.getElementById("config-auto-approve");
const autoApproveToggleLabel = autoApproveToggle
  ?.closest(".config-toggle")
  ?.querySelector(".config-toggle-label");

let autoApproveSeq = 0;
let autoApproveSaving = false;
let autoApproveConfirmed = null;
const loadAutoApprove = async () => {
  if (autoApproveSaving) return;
  const request = ++autoApproveSeq;
  if (autoApproveToggle) autoApproveToggle.disabled = true;
  const field = autoApproveToggle?.closest?.('.config-field');
  const legacy = field?.querySelector('[data-i18n="permission.auto_approve.legacy"]');
  const failure = field?.querySelector('[data-i18n="permission.auto_approve.failed"]');
  try {
    const r = await fetch("/api/settings/auto-approve");
    if (!r.ok) throw Error(`HTTP ${r.status}`);
    const { autoApprove, scope } = await r.json();
    if (request !== autoApproveSeq || autoApproveSaving) return;
    if (typeof autoApprove !== 'boolean') throw Error('Invalid auto-approve response');
    autoApproveConfirmed = autoApprove;
    if (autoApproveToggle) {
      autoApproveToggle.checked = autoApprove;
      autoApproveToggle.indeterminate = false;
      autoApproveToggle.disabled = false;
    }
    if (legacy) legacy.hidden = !autoApprove || scope === 'all';
    if (failure) failure.hidden = true;
  } catch {
    if (request !== autoApproveSeq || autoApproveSaving) return;
    autoApproveConfirmed = null;
    if (autoApproveToggle) autoApproveToggle.indeterminate = true;
    if (legacy) legacy.hidden = true;
    if (failure) failure.hidden = false;
  }
};

const putAutoApprove = async (on) => {
  if (autoApproveSaving) return;
  const write = ++autoApproveSeq;
  autoApproveSaving = true;
  if (autoApproveToggle) autoApproveToggle.disabled = true;
  const fail = (msg, detail) => {
    // Revert the optimistic toggle — the setting was not persisted.
    if (autoApproveToggle) autoApproveToggle.checked = autoApproveConfirmed ?? !on;
    toast(t("config.save.failed", { msg }), { type: "error", detail });
  };
  try {
    const r = await fetch("/api/settings/auto-approve", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoApprove: on, scope: 'all' }),
    });
    if (!r.ok) {
      const text = await r.text();
      fail(`HTTP ${r.status}`, text || undefined);
      return;
    }
    autoApproveConfirmed = on;
    if (autoApproveToggle) {
      autoApproveToggle.checked = on;
      const legacy = autoApproveToggle.closest?.('.config-field')?.querySelector('[data-i18n="permission.auto_approve.legacy"]');
      if (legacy) legacy.hidden = true;
    }
    if (on) toast(t("permission.auto_approve.on"), { type: "info" });
  } catch (e) {
    // A lost acknowledgement is not a rejected write. Read back, never replay.
    autoApproveSaving = false;
    const refresh = loadAutoApprove();
    const request = autoApproveSeq;
    await refresh;
    if (request === autoApproveSeq && autoApproveConfirmed !== on) toast(t("config.save.failed", { msg: String(e?.message ?? e) }), { type: "error" });
  } finally {
    if (write === autoApproveSeq) {
      autoApproveSaving = false;
      if (autoApproveToggle) autoApproveToggle.disabled = false;
    }
  }
};

// Risk note shown next to the confirm copy while arming auto-approve.
let autoApproveRiskEl = null;
const ensureAutoApproveRisk = () => {
  if (autoApproveRiskEl) return autoApproveRiskEl;
  const field = autoApproveToggle?.closest(".config-field");
  if (!field) return null;
  autoApproveRiskEl = document.createElement("span");
  autoApproveRiskEl.className = "config-hint";
  autoApproveRiskEl.style.color = "var(--warning)";
  autoApproveRiskEl.textContent = t("permission.auto_approve.risk");
  autoApproveRiskEl.hidden = true;
  field.appendChild(autoApproveRiskEl);
  return autoApproveRiskEl;
};

// Two-step confirm for enabling auto-approve: first click only arms a
// ~3s confirm window (state unchanged); a second click within it really
// enables + PUTs.  Disabling needs no confirmation.
let autoApproveArmed = false;
let autoApproveConfirmTimer = null;

const disarmAutoApprove = () => {
  autoApproveArmed = false;
  if (autoApproveConfirmTimer) {
    clearTimeout(autoApproveConfirmTimer);
    autoApproveConfirmTimer = null;
  }
  if (autoApproveToggleLabel) {
    autoApproveToggleLabel.textContent = t("permission.auto_approve_desc");
    autoApproveToggleLabel.classList.remove("armed");
  }
  if (autoApproveRiskEl) autoApproveRiskEl.hidden = true;
};

autoApproveToggle?.addEventListener("change", async () => {
  if (!autoApproveToggle.checked) {
    disarmAutoApprove();
    await putAutoApprove(false);
    return;
  }
  if (!autoApproveArmed) {
    // First click: revert the checkbox and arm the confirm window.
    autoApproveToggle.checked = false;
    autoApproveArmed = true;
    if (autoApproveToggleLabel) {
      autoApproveToggleLabel.textContent = t("permission.auto_approve.confirm");
      autoApproveToggleLabel.classList.add("armed");
    }
    const risk = ensureAutoApproveRisk();
    if (risk) {
      risk.textContent = t("permission.auto_approve.risk");
      risk.hidden = false;
    }
    autoApproveConfirmTimer = setTimeout(disarmAutoApprove, 3000);
    return;
  }
  disarmAutoApprove();
  await putAutoApprove(true);
});

// ── System notification toggle (dynamically injected) ────────────
// Mirrors the auto-approve row's class structure; hidden entirely when
// the Notification API is unavailable.  State in localStorage
// "ash.notify" ("1" = on, default off).
const NOTIFY_LS_KEY = "ash.notify";
const notifySupported = typeof Notification !== "undefined";
let notifyToggleEl = null;
let notifyLabelEl = null;
let notifyToggleLabelEl = null;

const updateNotifyLabels = () => {
  if (notifyLabelEl) notifyLabelEl.textContent = t("notify.settings");
  if (notifyToggleLabelEl) notifyToggleLabelEl.textContent = t("notify.settings.desc");
};

const createNotifyField = () => {
  if (!notifySupported || !autoApproveToggle) return;
  const anchor = autoApproveToggle.closest(".config-field");
  if (!anchor?.parentNode) return;

  const field = document.createElement("div");
  field.className = "config-field";

  notifyLabelEl = document.createElement("label");
  notifyLabelEl.className = "config-label";
  notifyLabelEl.htmlFor = "config-notify";

  const wrap = document.createElement("div");
  wrap.className = "config-toggle-wrap";
  const toggle = document.createElement("label");
  toggle.className = "config-toggle";
  notifyToggleEl = document.createElement("input");
  notifyToggleEl.type = "checkbox";
  notifyToggleEl.id = "config-notify";
  const slider = document.createElement("span");
  slider.className = "config-toggle-slider";
  notifyToggleLabelEl = document.createElement("span");
  notifyToggleLabelEl.className = "config-toggle-label";
  toggle.append(notifyToggleEl, slider, notifyToggleLabelEl);
  wrap.appendChild(toggle);

  field.append(notifyLabelEl, wrap);
  anchor.after(field);
  updateNotifyLabels();

  try { notifyToggleEl.checked = localStorage.getItem(NOTIFY_LS_KEY) === "1"; } catch {}
  // Permission revoked since it was stored — reflect the real state.
  if (notifyToggleEl.checked && Notification.permission !== "granted") {
    notifyToggleEl.checked = false;
    try { localStorage.setItem(NOTIFY_LS_KEY, "0"); } catch {}
  }

  notifyToggleEl.addEventListener("change", async () => {
    if (!notifyToggleEl.checked) {
      try { localStorage.setItem(NOTIFY_LS_KEY, "0"); } catch {}
      return;
    }
    try {
      const perm = Notification.permission === "granted"
        ? "granted"
        : await Notification.requestPermission();
      if (perm === "granted") {
        try { localStorage.setItem(NOTIFY_LS_KEY, "1"); } catch {}
      } else {
        notifyToggleEl.checked = false;
        try { localStorage.setItem(NOTIFY_LS_KEY, "0"); } catch {}
        toast(t("notify.denied"), { type: "error" });
      }
    } catch {
      notifyToggleEl.checked = false;
      try { localStorage.setItem(NOTIFY_LS_KEY, "0"); } catch {}
    }
  });
};

createNotifyField();

registerPanel('config', { toggleBtnId: 'config-toggle', panelId: 'config-overlay', open: () => { void setConfigOpen(true); void loadAutoApprove(); void refreshCollaboration(); void loadNetworkPolicy(); }, close: () => setConfigOpen(false) });

// Network preferences save immediately, like the other system toggles.
const proxyToggle = document.getElementById("config-network-proxy");
let proxySaving = false;
networkEffect(() => {
  const policy = networkPolicy.value;
  if (proxyToggle && policy && !proxySaving) { proxyToggle.checked = policy.proxyEnabled; proxyToggle.disabled = false; }
});
proxyToggle?.addEventListener("change", async () => {
  if (proxySaving) return;
  proxySaving = true; proxyToggle.disabled = true;
  try { await saveNetworkPolicy(proxyToggle.checked); }
  catch (e) { toast(t("network.failed"), { type: "error", detail: String(e) }); }
  finally { proxySaving = false; proxyToggle.checked = networkPolicy.peek()?.proxyEnabled ?? true; proxyToggle.disabled = false; }
});
