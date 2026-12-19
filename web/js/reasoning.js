// Keep subscription IDs unambiguous on the wire while showing the family name.
export const displayModel = (id, provider) => provider === 'antigravity' && id?.startsWith('antigravity/')
  ? id.slice('antigravity/'.length).split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
  : id;

// Preserve the kernel's persisted vocabulary while displaying provider-native levels.
export const reasoningLevels = (provider) => provider === "deepseek"
  ? ["off", "low", "high", "xhigh"]
  : ["off", "low", "medium", "high", "xhigh"];

export const normalizeReasoning = (level, provider) => {
  if (level === "max") return "xhigh";
  return provider === "deepseek" && level === "medium" ? "high" : level;
};

export const reasoningLabel = (level, provider) => {
  const value = normalizeReasoning(level, provider);
  return provider === "deepseek" && value === "xhigh" ? "max" : value;
};
