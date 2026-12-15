// Local hints only. No title, task contents or model decisions are persisted.
const text = (cn, en) => document.documentElement.lang.startsWith('zh') ? cn : en;
const key = id => 'project-routing.v1:' + id;
function read(name) {
  try { return JSON.parse(localStorage.getItem(name)); } catch { return null; }
}
export function routingPreferences(id) {
  const value = read(key(id));
  return {
    mode: ['manual', 'auto'].includes(value?.mode) ? value.mode : 'recommend',
    provider: typeof value?.provider === 'string' ? value.provider : ''
  };
}
export function saveRouting(id, mode, provider) {
  try { localStorage.setItem(key(id), JSON.stringify({ mode, provider })); return true; }
  catch { return false; }
}

export const taskTypes = () => ({
  lookup: text('简单检索', 'Simple lookup'), development: text('常规开发', 'Routine development'),
  architecture: text('复杂架构', 'Complex architecture'), review: text('独立审查', 'Independent review')
});
function classify(title) {
  if (/审查|评审|审计|复核|审阅|\b(review|audit)\b/i.test(title)) return 'review';
  if (/架构|复杂|跨模块|重构|迁移|分布式|\b(architecture|architect|redesign|migration|refactor|distributed|complex)\b/i.test(title)) return 'architecture';
  if (/实现|开发|修复|新增|\b(implement|develop|fix|add)\b/i.test(title)) return 'development';
  if (/检索|搜索|查找|查询|定位|查阅|\b(search|lookup|find|locate|look up|grep)\b/i.test(title)) return 'lookup';
  return 'development';
}

// Rank by supported effort, not assumptions about particular model names.
const effort = { none: 0, off: 0, minimal: 1, low: 2, medium: 3, on: 3, high: 4, xhigh: 5, max: 6 };
const targets = { lookup: 'low', development: 'medium', architecture: 'max', review: 'high' };
function capability(model, target) {
  let thinking = 'default', distance = Infinity;
  for (const level of model.thinkingLevels || []) {
    if (!Object.hasOwn(effort, level)) continue;
    const delta = Math.abs(effort[level] - effort[target]);
    if (delta < distance) { thinking = level; distance = delta; }
  }
  return { thinking, distance };
}
export const priceKey = (provider, model) => 'project-usage.prices.v1:' + JSON.stringify([provider, model]);

// Match nonnegative number inputs, retaining blank fields separately from explicit zeroes.
const decimal = /^(?:\d+|\d*\.\d+)(?:[eE][+-]?\d+)?$/;
export function readPrices(provider, model) {
  const row = read(priceKey(provider, model));
  if (!Array.isArray(row) || row.length !== 3) return ['', '', ''];
  return row.map(v => typeof v === 'string' && decimal.test(v) && Number.isFinite(Number(v)) ? v : '');
}

function price(model) {
  const row = readPrices(model.provider, model.id);
  return row.includes('') ? Infinity : +row[0] + +row[1] + +row[2];
}

export function recommendRoute({ title, task, catalog, mode, provider, quota = '' }) {
  const types = taskTypes();
  const explicit = Object.hasOwn(types, task);
  const type = explicit ? task : classify(title);
  const auto = mode === 'auto';
  const reasons = [(explicit ? text('指定', 'Selected') : text('按标题推断', 'From title')) + ': ' + types[type]];
  const result = (note, choice = null) => ({ type, choice, reason: [...reasons, note].join(' · ') });
  if (auto && !provider) return result(text('请先选择允许自动预填的提供商', 'Choose a provider to allow autofill'));
  const rows = catalog.filter(m => !auto || m.provider === provider);
  if (!rows.length) return result(text('无可用模型', 'No available model'));
  const remaining = Array.from(quota.matchAll(/(\d+(?:\.\d+)?)%/g), m => Number(m[1]));
  const minimum = Math.min(...remaining);
  const candidates = rows.map(model => {
    const codex = model.provider.trim().toLowerCase() === 'codex';
    return { model, ...capability(model, targets[type]), codex, low: codex && minimum <= 10, price: codex ? Infinity : price(model) };
  });
  if (candidates.some(c => c.codex)) {
    reasons.push(text('Codex 剩余 ', 'Codex remaining ') + (quota || text('未知', 'unknown')));
    if (minimum <= 10) reasons.push(text('额度低，降低优先级', 'Low quota, deprioritized'));
  }
  const best = candidates.filter(c => !c.codex || minimum > 0).sort((a, b) =>
    Number(a.low) - Number(b.low) || a.distance - b.distance || a.price - b.price)[0];
  if (!best) return result(text('额度已用尽', 'Quota exhausted'));
  const { model, thinking } = best;
  reasons.push(thinking === 'default' ? text('无匹配档位，使用默认', 'No matching level; using default') :
    text('最接近目标强度 ', 'Closest to target ') + targets[type]);
  if (!best.codex) reasons.push(Number.isFinite(best.price)
    ? text('本地三项单价合计 $', 'Sum of three local rates $') + best.price
    : text('本地价格未知', 'Local price unknown'));
  return result(`${model.id} · ${model.provider} · ${thinking}`, { model, thinking });
}
