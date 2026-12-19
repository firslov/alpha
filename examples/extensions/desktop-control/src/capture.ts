import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import type { McpResult } from './mcp.js';
export const supportsModernCapture = () => process.platform === 'darwin' && Number(os.release().split('.')[0]) >= 23;
export interface Region { x: number; y: number; width: number; height: number; zoom: number }
/** Inspect only a previously captured frame, in memory. No desktop APIs. */
export async function inspectPNG(png: string, region: Region, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const { x, y, width, height, zoom } = region;
  return new Promise((resolve, reject) => {
    const child = execFile(fileURLToPath(new URL('../native/capture', import.meta.url)),
      ['--inspect', ...[x,y,width,height,zoom].map(String)],
      { signal, timeout: 5000, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer', killSignal: 'SIGKILL' }, (error, out) => {
        if (error || signal.aborted || out.length < 24 || out.readUInt32BE(0) !== 0x89504e47 ||
            out.readUInt32BE(16) !== width * zoom || out.readUInt32BE(20) !== height * zoom) {
          reject(Error('Cannot inspect this PNG. Rebuild or reinstall the desktop capture helper.')); return;
        }
        resolve(out.toString('base64'));
      });
    child.stdin?.on('error', () => reject(Error('Window image inspection failed.')));
    child.stdin?.end(Buffer.from(png,'base64'));
  });
}
/** One bounded, cancellable helper per capture; never discovers or captures another target. */
export async function captureWindow(pid: number, windowId: number, signal: AbortSignal): Promise<McpResult> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(fileURLToPath(new URL('../native/capture', import.meta.url)), [String(pid), String(windowId)],
      { signal, timeout: 15000, maxBuffer: 24 * 1024 * 1024, encoding: 'utf8', killSignal: 'SIGKILL' }, (error, stdout) => {
        if (signal.aborted) { reject(Error('Window capture cancelled')); return; }
        let value: any;
        try { value = JSON.parse(stdout); if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid capture response'); } catch { reject(Error('Window capture helper failed or timed out. Reinstall desktop-control if its native capture component is missing.')); return; }
        if (error || value.error) { reject(Error(`Window capture [${value.error || 'failed'}]: ${value.message || 'No image was accepted'}`)); return; }
        const c = value.screenshot;
        if (!c || c.pid !== pid || c.window_id !== windowId || !Number.isInteger(c.width) || c.width <= 0 || !Number.isInteger(c.height) || c.height <= 0 || c.width > 1568 || c.height > 1568 || !Number.isFinite(c.scale) || c.scale <= 0 || typeof value.png !== 'string' || !value.png.startsWith('iVBORw0KGgo')) {
          reject(Error('Window capture returned an invalid target, geometry or PNG')); return;
        }
        resolve({ structuredContent: { screenshot: c }, content: [{ type: 'image', mimeType: 'image/png', data: value.png }] });
      });
    // execFile handles cancellation and waits for process closure before its callback.
    child.stdin?.end();
  });
}
