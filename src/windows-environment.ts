import { statSync } from "node:fs";
import { win32 as path } from "node:path";

function isFile(file: string): boolean {
  try { return statSync(file, { throwIfNoEntry: false })?.isFile() ?? false; }
  catch { return false; } // Skip inaccessible PATH entries.
}

// Keep the original spelling (including quotes and empty entries) when
// modifying the PATH inherited by children. Quoted entries may contain ';'.
export function splitWindowsPath(value: string): string[] {
  if (!value) return [];
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '"' && !value.slice(start, i).trim()) {
      const end = value.indexOf('"', i + 1);
      if (end !== -1) i = end;
    } else if (value[i] === ';') {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

export const windowsPathEntry = (dir: string) => dir.includes(';') ? `"${dir}"` : dir;

/** Git's default Windows installer exposes git.exe, but not bash.exe, on PATH. */
export function configureWindowsEnvironment(env = process.env, platform = process.platform): string | undefined {
  if (platform !== "win32") return;
  const key = Object.keys(env).find(k => k.toLowerCase() === "path") || "Path";
  const original = env[key] || "";
  const roots: string[] = [];
  // Use Unicode PATH entries directly; where.exe output depends on the console code page.
  const directory = (entry: string) => {
    const dir = path.normalize(entry.trim().replace(/^"|"$/g, ''));
    return dir === path.parse(dir).root ? dir : dir.replace(/\\$/, '');
  };
  const entries = splitWindowsPath(original);
  for (const entry of entries) {
    const dir = directory(entry);
    if (path.isAbsolute(dir) && /^(cmd|bin)$/i.test(path.basename(dir))) roots.push(path.dirname(dir));
  }
  // A relative install hint would select files in the host's working directory.
  for (const base of [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]]) {
    if (base && path.isAbsolute(base)) roots.push(path.join(base, "Git"));
  }
  if (env.LOCALAPPDATA && path.isAbsolute(env.LOCALAPPDATA)) roots.push(path.join(env.LOCALAPPDATA, "Programs", "Git"));
  for (const root of roots) {
    const bin = path.join(root, "bin"), cmd = path.join(root, "cmd");
    if (!isFile(path.join(bin, "bash.exe")) || !isFile(path.join(cmd, "git.exe"))) continue;
    // Prefer native Git Bash over Windows' optional WSL bash.exe shim.
    const parts = entries.filter(p => directory(p).toLowerCase() !== bin.toLowerCase());
    // Preserve an earlier Git unless that would put another bash.exe first.
    let insert = 0;
    if (isFile(path.join(bin, "git.exe"))) {
      for (const [index, entry] of entries.entries()) {
        const dir = directory(entry);
        if (!path.isAbsolute(dir)) continue;
        if (dir.toLowerCase() === bin.toLowerCase() || dir.toLowerCase() === cmd.toLowerCase()
          || isFile(path.join(dir, "bash.exe"))) break;
        if (isFile(path.join(dir, "git.exe"))) { insert = index + 1; break; }
      }
    } else if (!parts.some(p => directory(p).toLowerCase() === cmd.toLowerCase())) parts.push(windowsPathEntry(cmd));
    parts.splice(insert, 0, windowsPathEntry(bin));
    env[key] = parts.join(";");
    return path.join(bin, "bash.exe");
  }
}
