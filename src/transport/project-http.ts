import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import { reasoningProfile } from "../providers/reasoning.js";
import { workspaceInfo, createIsolatedWorkspace } from "../worktrees.js";
import { writeNetworkPolicy } from "../network-policy.js";
import { unicodeSlice } from "../unicode.js";
import { selectSessionModel, selectSessionThinking } from "../services/session-configuration.js";
import type { Session } from "../services/session-types.js";
import type { ProjectService } from "../services/project-service.js";
import { projectUsage } from "../services/project-usage.js";

import { projectGraph } from '../services/project-graph.js';
let usageReads = 0;
import type { SessionKind } from "../bridges/types.js";
import type { CollaborationTask, CollaborationTasks } from "../collaboration.js";
import type { ProjectWorkerBackend } from "../integrations.js";
import { bindProjectWorkerBackend } from "../services/project-worker-policy.js";
import type { ActivityProjectSnapshot, PluginActivity } from "../services/plugin-activities.js";

export interface ProjectHttpRuntime {
  sessions: Map<string, Session>;
  projects: ProjectService;
  collaboration: CollaborationTasks;
  workLedger?(): string | undefined;
  activities?(projectId: string, snapshot?: ActivityProjectSnapshot): PluginActivity[];
  worktreesDirectory: string;
  readBody(req: http.IncomingMessage): Promise<string>;
  create(cwd: string, workerKind?: SessionKind): Promise<Session>;
  sessionBackends?: readonly ProjectWorkerBackend[];
  saveSessionMetaDebounced(session: Session): void;
  setSessionTitle(session: Session, title: string, user?: boolean): Promise<void>;
}

/** Compatibility adapters; mutations and membership are owned by core services. */
export async function handleProjectRequest(req: http.IncomingMessage, res: http.ServerResponse, runtime: ProjectHttpRuntime): Promise<boolean> {
  const { sessions, projects, readBody, saveSessionMetaDebounced, setSessionTitle } = runtime;
  const url = req.url ?? "/";
    const usage = /^\/api\/projects\/([^/?]+)\/(usage|graph)(?:\?.*)?$/.exec(url);
    if (usage && req.method === 'GET') {
      const graph = usage[2] === 'graph';
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      const fail = (status: number) => {
        res.writeHead(status);
        res.end(JSON.stringify({ error: graph ? 'Project graph unavailable' : 'Project usage unavailable' }));
        return true;
      };
      if (graph && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) return fail(403);
      let projectId: string;
      try { projectId = decodeURIComponent(usage[1]!); } catch { return fail(400); }
      if (usageReads >= 2) return fail(429);
      usageReads++;
      try {
        const project = projects.list().find(p => p.id === projectId);
        if (!project) return fail(404);
        const ids = [...project.sessionIds];
        const data = graph ? projectGraph(projectId, ids, runtime.collaboration, runtime.workLedger)
          : { projectId, ...await projectUsage(ids, sessions, path.dirname(runtime.worktreesDirectory), {
              projectId, collaboration: runtime.collaboration, workLedger: runtime.workLedger,
            }) };
        const current = projects.list().find(p => p.id === projectId);
        if (!current) return fail(404);
        if (current.sessionIds.length !== ids.length || ids.some((id, i) => current.sessionIds[i] !== id)) return fail(409);
        res.writeHead(200);
        res.end(JSON.stringify(data));
        return true;
      } catch { return fail(500); }
      finally { usageReads--; }
    }
    if (req.method === "GET" && url === "/api/projects/session-backends") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ backends: (runtime.sessionBackends ?? []).map(({ id, label, taskProfile }) => ({ id, label, taskProfile })) }));
      return true;
    }
    if (req.method === "POST" && (url === "/api/projects/worktree" || url === "/api/projects/session")) {
      let workspace: Awaited<ReturnType<typeof createIsolatedWorkspace>> | undefined;
      let created: Session | undefined;
      try {
        const input = JSON.parse(await readBody(req));
        if (!input || typeof input.projectId !== 'string' || (input.isolated !== undefined && typeof input.isolated !== 'boolean')) throw new Error("Invalid project conversation request");
        if (input.title !== undefined && (typeof input.title !== "string" || input.title.trim().length > 100)) throw new Error("Invalid conversation title");
        if (input.proxyEnabled !== undefined && input.proxyEnabled !== null && typeof input.proxyEnabled !== "boolean") throw new Error("Invalid VPN setting");
        if (input.model !== undefined && (typeof input.model !== "string" || !input.model.trim() || /[\s@]/.test(input.model)
          || typeof input.provider !== "string" || !input.provider || /[\s@]/.test(input.provider))) throw new Error("Invalid model");
        if (input.thinking !== undefined && (typeof input.thinking !== "string" || (!input.model && input.thinking !== "default")
          || (input.thinking !== "default" && !reasoningProfile({ id: input.model, provider: input.provider })?.levels.includes(input.thinking)))) throw new Error("Unsupported thinking level for this model");
        const legacy = url === "/api/projects/worktree";
        const backend = input.backend === undefined ? undefined : runtime.sessionBackends?.find(b => b.id === input.backend);
        if (input.backend !== undefined && (!backend || legacy)) throw new Error("Project worker backend unavailable");
        if (backend && (input.isolated || input.model !== undefined || input.provider !== undefined || input.thinking !== undefined || input.proxyEnabled !== undefined)) {
          throw new Error("Project worker does not accept checkout, model, thinking or VPN options");
        }
        const projectRoot = projects.list().find(p => p.id === input.projectId)?.cwd;
        const validateBackend = backend ? bindProjectWorkerBackend(runtime.sessionBackends!, backend) : undefined;
        const check = () => {
          validateBackend?.();
          if (projects.isDeleting()) throw new Error("Project deletion in progress; retry shortly");
          const project = projects.list().find(p => p.id === input.projectId);
          if (!project) throw new Error("Project no longer exists");
          if (!legacy && project.cwd !== projectRoot) throw new Error("Project directory changed; retry with the updated project");
          const source = legacy ? sessions.get(input.sourceId) : undefined;
          if (legacy && (!project.sessionIds.includes(input.sourceId) || !source || source.kind !== "agent" || source._closed || source._closing)) throw new Error("Source conversation unavailable");
          return source;
        };
        const source = check();
        const directory = source?.cwd ?? projectRoot ?? '';
        if (!legacy) projects.directory(input.projectId, input.cwd);
        if (!directory || !path.isAbsolute(directory) || !(await fs.promises.stat(directory)).isDirectory()) throw new Error("Choose an existing absolute working directory");
        check();
        if (input.candidatePaths !== undefined && (legacy || !input.isolated || !input.cwd || backend))
          throw Error('Candidate paths require an isolated session and the displayed project root');
        if (legacy || input.isolated) workspace = await createIsolatedWorkspace(directory, runtime.worktreesDirectory, input.candidatePaths);
        check();
        created = await runtime.create(workspace?.cwd ?? directory, backend?.kind);
        check();
        if (typeof input.proxyEnabled === "boolean") writeNetworkPolicy(input.proxyEnabled, created.id);
        if (input.model) {
          await selectSessionModel(created, input.model, input.provider, () => { check(); });
        }
        if (input.thinking) {
          selectSessionThinking(created, input.thinking, () => { check(); });
        }
        saveSessionMetaDebounced(created);
        check();
        projects.update({ action: "members", id: input.projectId, add: [created.id] }, id => sessions.has(id));
        if (input.title?.trim()) await setSessionTitle(created, input.title.trim(), true);
        else if (workspace) await setSessionTitle(created, `${source?.title || path.basename(directory)} · ${workspace.branch}`, true);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ instanceId: created.id, cwd: created.cwd, kind: created.kind, ...workspace }));
      } catch (e) {
        // Preserve any checkout/session created before a later failure; never
        // delete files that extensions or the user may already have touched.
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(e), ...(workspace ? { workspace } : {}), ...(created ? { instanceId: created.id, cwd: created.cwd, kind: created.kind } : {}) }));
      }
      return true;
    }
    if (req.method === "GET" && url === "/api/projects/workspaces") {
      const dirs = [...new Set([...sessions.values()].filter(s => s.kind === "agent").map(s => s.cwd))];
      const values: Array<[string, Awaited<ReturnType<typeof workspaceInfo>>]> = [];
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, dirs.length) }, async () => {
        while (next < dirs.length) { const cwd = dirs[next++]!; values.push([cwd, await workspaceInfo(cwd)]); }
      }));
      res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(Object.fromEntries(values))); return true;
    }
    if (req.method === "GET" && url.startsWith("/api/projects/tasks?")) {
      try {
        const params = new URLSearchParams(url.split("?")[1]);
        const project = projects.list().find(p => p.id === params.get("projectId"));
        if (!project) throw new Error("Project unavailable");
        const permitted = (t: CollaborationTask) => project.sessionIds.includes(t.sourceId) && project.sessionIds.includes(t.recipientId);
        const id = params.get("taskId");
        if (id) {
          let task: CollaborationTask;
          try { task = runtime.collaboration.get(id); }
          catch { throw new Error("Task unavailable"); }
          if (!permitted(task)) throw new Error("Task unavailable");
          if (params.get("download") === "1") {
            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": `attachment; filename="task-${id}.txt"` });
            res.end(task.text); return true;
          }
          const body = JSON.stringify({ ...runtime.collaboration.page(id, Number(params.get("offset") ?? 0)), delivery: task.delivery ?? null });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(body);
        } else {
          const rows = runtime.collaboration.list().filter(permitted).slice(0, 100);
          const body = JSON.stringify(rows.map(({ query, text, ...t }) => ({ ...t, message: unicodeSlice(t.message, 0, 160), totalChars: text.length })));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(body);
        }
      } catch (e) { res.writeHead(400); res.end(String(e)); }
      return true;
    }
    if (url === "/api/projects") {
      try {
        if (req.method !== "GET" && req.method !== "POST") { res.writeHead(405); res.end(); return true; }
        let result;
        if (req.method === "GET") result = projects.list();
        else {
          const input = JSON.parse(await readBody(req));
          result = await projects.change(input);
        }
        const version = projects.versionOf(Array.isArray(result) ? result : result.projects);
        if (version) res.setHeader("X-asHub-Project-Version", `${version.epoch}:${version.revision}`);
        const groups = Array.isArray(result) ? result : result.projects;
        if (runtime.activities) for (const p of groups) {
          // Only the synchronous GET owns a validated snapshot for this read.
          // POST and plugin writes continue to check current membership.
          const snapshot = req.method === "GET" ? { id: p.id, sessionIds: new Set<string>(p.sessionIds) } : undefined;
          const hints = runtime.activities(p.id, snapshot);
          if (hints.length) Object.assign(p, { activities: hints });
        }
        res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(result));
      } catch (e) { res.writeHead(req.method === "GET" ? 500 : 400); res.end(String(e)); }
      return true;
    }
  return false;
}
