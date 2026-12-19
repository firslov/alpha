import { effect } from "../vendor/signals-core.js";
import { activeSessionId, startupReady } from "./session-manager.js";
import { createSession } from "./sidebar.js";
import { t } from "./i18n.js";
import { toast } from "./toast.js";
import {
  loadProviderCatalog,
  providerLabel,
  saveProviderApiKey,
} from "./config-panel.js";

const panel = document.getElementById("no-session-empty");
const cta = document.getElementById("no-session-cta");

cta?.addEventListener("click", () => {
  void createSession();
});

effect(() => {
  if (!panel) return;
  panel.hidden = !startupReady.value || !!activeSessionId.value;
});

// ── First-run API key onboarding ─────────────────────────────────────
const setup = document.getElementById("welcome-setup");
const select = document.getElementById("welcome-provider");
const keyInput = document.getElementById("welcome-api-key");
const saveBtn = setup?.querySelector('button[type="submit"]');

// Prefer the backend-reported flag (covers env vars and keys files);
// fall back to scanning settings.json apiKeys for older backends.
const hasAnyApiKey = (cfg) => {
  if (cfg?.anyProviderConfigured === true) return true;
  const providers = cfg?.providers;
  if (!providers || typeof providers !== "object") return false;
  return Object.entries(providers).some(
    ([id, p]) => id !== 'antigravity' && p && typeof p.apiKey === "string" && p.apiKey.trim()
  );
};

let onboardingCheckSeq = 0;
const finishOnboarding = (restoreFocus = false) => {
  ++onboardingCheckSeq;
  const hadFocus = !setup.hidden && setup.contains(document.activeElement);
  if (!setup.hidden) setup.reset();
  setup.hidden = true;
  if (!panel.hidden && (hadFocus || (restoreFocus && document.activeElement === document.body))) {
    cta.focus();
  }
};

setup?.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (setup.hidden || saveBtn.disabled || !select.value) return;
  const apiKey = keyInput.value.trim();
  if (!apiKey) {
    toast(t("onboarding.key.required"), { type: "error" });
    keyInput.focus();
    return;
  }
  const restoreFocus = setup.contains(document.activeElement);
  saveBtn.disabled = true;
  try {
    if (await saveProviderApiKey(select.value, apiKey)) finishOnboarding(restoreFocus);
  } finally {
    saveBtn.disabled = false;
  }
});

// Show the onboarding only when no provider has an API key configured.
// Any /api/config failure is silent — the landing page stays as-is.
const checkFirstRun = async () => {
  if (!panel || !setup || !select) return;
  const request = ++onboardingCheckSeq;
  let cfg;
  try {
    const r = await fetch("/api/config");
    if (!r.ok) return;
    cfg = await r.json();
  } catch {
    return;
  }
  if (request !== onboardingCheckSeq) return;
  if (hasAnyApiKey(cfg)) { finishOnboarding(); return; }
  if (!setup.hidden) return;
  const catalog = await loadProviderCatalog();
  if (request !== onboardingCheckSeq) return;
  const ids = (catalog?.providers ?? []).map((p) => p.name);
  const providerIds = ids.length ? ids : ["deepseek", "zhipu", "openrouter"];
  select.replaceChildren(...providerIds.map(id => new Option(providerLabel(id), id)));
  setup.hidden = false;
};
document.addEventListener("ash:models-changed", checkFirstRun);
checkFirstRun();
