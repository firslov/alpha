// Alpha does not generate installation IDs or report installation activity.
// Keep the legacy interface disabled even for callers that explicitly opt in.
function createUsageReporter() {
  return Object.freeze({
    enabled: false,
    getInstallId: () => '',
    setEnabled: () => ({ ok: false, enabled: false }),
    start() {}, tick() {}, stop() {},
  });
}
module.exports = { createUsageReporter };
