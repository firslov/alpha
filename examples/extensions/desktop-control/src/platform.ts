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
