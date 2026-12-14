import { existsSync } from "node:fs";
import { win32 as path } from "node:path";

/** Git's default Windows installer exposes git.exe, but not bash.exe, on PATH. */
export function configureWindowsEnvironment(env = process.env, platform = process.platform): void {
  if (platform !== "win32") return;
  const key = Object.keys(env).find(k => k.toLowerCase() === "path") || "Path";
  const original = env[key] || "";
  const roots: string[] = [];
  // Use Unicode PATH entries directly; where.exe output depends on the console code page.
  for (const entry of original.split(';')) {
    const dir = path.normalize(entry.trim().replace(/^"|"$/g, ''));
    if (path.isAbsolute(dir) && /^(cmd|bin)$/i.test(path.basename(dir))) roots.push(path.dirname(dir));
  }
  for (const base of [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]]) {
    if (base) roots.push(path.join(base, "Git"));
  }
  if (env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA, "Programs", "Git"));
  for (const root of roots) {
    const bin = path.join(root, "bin");
    if (!existsSync(path.join(bin, "bash.exe")) || !existsSync(path.join(root, "cmd", "git.exe"))) continue;
    // Prefer native Git Bash over Windows' optional WSL bash.exe shim.
    const parts = original.split(";").filter(p => p.replace(/^"|"$/g, "").toLowerCase() !== bin.toLowerCase());
    env[key] = [bin, ...parts].join(";");
    return;
  }
}
