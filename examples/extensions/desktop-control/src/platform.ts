import { StdioDriver } from './mcp.js';
import { captureWindow, supportsModernCapture } from './capture.js';

// arc's stdio server waits on a queue on the main thread. NSWorkspace
// updates runningApplications only when that thread processes Cocoa events.
// Pump briefly at every discovery and PID check, without restarting the driver
// (which would invalidate active snapshots) or modifying installed packages.
const macServer = `
from Foundation import NSRunLoop, NSDate
from arc_cua.driver import Driver
from arc_cua.cli import main

list_apps = Driver.apps
def fresh_apps():
    NSRunLoop.currentRunLoop().runUntilDate_(NSDate.dateWithTimeIntervalSinceNow_(0.005))
    return list_apps()

# Chromium can return only window chrome after AXManualAccessibility.
# Never manufacture an editor or focus. Re-read the same authorized window
# once, through arc's normal traversal, with its stale node cache detached.
from arc_cua.backends.macos_ax import MacOSAXBackend
import ApplicationServices as AX
from AppKit import NSRunningApplication
from pathlib import Path

def chromium(self):
    if not hasattr(self, '_alpha_chromium'):
        try:
            app = NSRunningApplication.runningApplicationWithProcessIdentifier_(self.app.pid)
            frameworks = Path(app.bundleURL().path()) / 'Contents/Frameworks'
            self._alpha_chromium = any(frameworks.glob('*.framework/Versions/*/Resources/icudtl.dat'))
        except (AttributeError, OSError, TypeError):
            return False
    return self._alpha_chromium

# Arc calls _walk once beyond its limit. Extend only a clipped Chromium
# web branch, never the window root, siblings or the element count budget.
walk_ax = MacOSAXBackend._walk
def walk_editor(self, AS, ref, elements, refs, visited, **kw):
    limit = self.max_depth
    if (kw['depth'] == limit + 1 and limit == 18 and kw.get('web')
            and len(elements) < self.max_elements and chromium(self)):
        if getattr(self, '_alpha_deepen', False) is None:
            self._alpha_deepen = not any(e.role in ('TextArea','TextField','SearchField','ComboBox') for e in elements)
        if self._alpha_deepen:
            self.max_depth = 40
    try:
        return walk_ax(self, AS, ref, elements, refs, visited, **kw)
    finally:
        if self.max_depth != limit:
            self.max_depth = limit

MacOSAXBackend._walk = walk_editor
observe_ax = MacOSAXBackend.observe
def observe_editor(self, window_id=None):
    self._alpha_deepen = None if window_id is not None else False
    view = observe_ax(self, window_id)
    if (window_id is None or getattr(self, '_alpha_tree_checked', False)
            or not view.elements or len(view.elements) > 24
            or not all(e.role in ('Window','Group','Button','AXWindow','AXGroup','AXButton') for e in view.elements)):
        return view
    self._alpha_tree_checked = True
    try:
        if not chromium(self):
            return view
        ref = self.app.ax
        err, writable = AX.AXUIElementIsAttributeSettable(ref, 'AXEnhancedUserInterface', None)
        if not err and writable:
            AX.AXUIElementSetAttributeValue(ref, 'AXEnhancedUserInterface', True)
    except (AttributeError, OSError, TypeError):
        return view
    NSRunLoop.currentRunLoop().runUntilDate_(NSDate.dateWithTimeIntervalSinceNow_(0.12))
    if self._cache is not None:
        self._cache.reset(None, None)
    return observe_ax(self, window_id)

MacOSAXBackend.observe = observe_editor
Driver.apps = staticmethod(fresh_apps)
raise SystemExit(main())
`;

// Register a backend only when both window operations and capture are available.
// Approval, leases and snapshot verification stay in the platform-neutral service.
const mac = {
  connect: (python:string) => new StdioDriver(python, ['-I', '-B', '-c', macServer, 'mcp']),
  capture: captureWindow,
  supportsModernCapture,
  captureLabel: (modern:boolean) => modern ? 'ScreenCaptureKit' : 'CoreGraphics (legacy)',
};
export const unsupportedDesktop = 'Desktop control currently supports macOS only';
export function desktopBackend(platform: NodeJS.Platform = process.platform) {
  return platform === 'darwin' ? mac : undefined;
}
