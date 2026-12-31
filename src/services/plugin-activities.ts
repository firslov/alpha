/** Bounded plugin status hints. No executable actions or conversation content. */
interface ResourceProgress {
  resourceId: string; running: number; confirmation: number;
  approvalSessions?: { sessionId: string; count: number }[];
  // Alternative visible owners of the same confirmation, never extra votes.
  approvalAlternatives?: string[][];
}
export interface PluginActivity { id: string; projectId: string; sessionId: string; label: string; state: string; progress?: ResourceProgress }
/** Internal host data from the validated project list of one synchronous GET. */
export interface ActivityProjectSnapshot { readonly id: string; readonly sessionIds: ReadonlySet<string> }
const count = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000;
function resourceProgress(p: ResourceProgress): ResourceProgress {
  if (!p || !/^[a-z][a-z0-9-]{0,79}$/.test(typeof p.resourceId === 'string' ? p.resourceId : '') || !count(p.running) || !count(p.confirmation)) throw Error('Invalid resource progress');
  const buckets = p.approvalSessions;
  if (buckets !== undefined && (!Array.isArray(buckets) || buckets.length > 100 || buckets.some(b => !b || typeof b.sessionId !== 'string' || !/^[-a-zA-Z0-9]{1,100}$/.test(b.sessionId) || !count(b.count) || b.count === 0) || new Set(buckets.map(b => b.sessionId)).size !== buckets.length || buckets.reduce((n,b) => n+b.count,0) !== p.confirmation)) throw Error('Invalid progress visibility');
  const alternatives = p.approvalAlternatives;
  if (alternatives !== undefined) {
    if (!Array.isArray(alternatives) || alternatives.length > 100) throw Error('Invalid progress alternatives');
    const available = new Map(buckets?.map(b => [b.sessionId,b.count]));
    for (const group of alternatives) {
      if (!Array.isArray(group) || group.length < 2 || group.length > 12 || group.some(id => typeof id !== 'string' || !/^[-a-zA-Z0-9]{1,100}$/.test(id)) || !available.get(group[0]!)) throw Error('Invalid progress alternatives');
      available.set(group[0]!, available.get(group[0]!)! - 1);
    }
  }
  return {resourceId:p.resourceId, running:p.running, confirmation:p.confirmation,
    ...(buckets ? {approvalSessions:buckets.map(({sessionId,count})=>({sessionId,count}))} : {}),
    ...(alternatives ? {approvalAlternatives:alternatives.map(group=>[...group])} : {})};
}
// Keep workflow decisions private to the shared conversations. Never forward the
// desktop label (it may mention totals) or full approval-session map to a device.
export function sharedActivities(input: (PluginActivity & {pluginId?:string})[], members: Set<string>) {
  return input.flatMap(a => {
    if (!members.has(a.sessionId)) return [];
    if (!a.progress) {
      const { id, projectId, sessionId, label, state } = a;
      return [{id, projectId, sessionId, label, state}];
    }
    const {resourceId,running,approvalSessions,approvalAlternatives} = a.progress;
    const counts = new Map((approvalSessions ?? []).filter(b=>members.has(b.sessionId)).map(b=>[b.sessionId,b.count]));
    for (const [primary,...others] of approvalAlternatives ?? []) {
      if (members.has(primary!)) continue;
      const fallback = others.find(id=>members.has(id));
      if (fallback) counts.set(fallback,(counts.get(fallback) ?? 0)+1);
    }
    const visible = Array.from(counts,([sessionId,count])=>({sessionId,count}));
    const confirmation = visible.reduce((n,b)=>n+b.count,0);
    return running || confirmation ? [{id:a.id, sessionId:a.sessionId, projectId:a.projectId, pluginId:a.pluginId, label:'工作流', state:'progress', progress:{resourceId,running,confirmation,approvalSessions:visible}}] : [];
  });
}
export class PluginActivities {
  private entries = new Map<string, Map<string, PluginActivity>>();
  constructor(private valid: (project: string, session: string, snapshot?: ActivityProjectSnapshot) => boolean, private changed: () => void) {}
  bind(plugin: string, signal: AbortSignal) {
    const records = new Map<string, PluginActivity>(); this.entries.set(plugin, records);
    signal.addEventListener('abort', () => { if (this.entries.get(plugin) === records) { this.entries.delete(plugin); this.changed(); } }, { once: true });
    return { replace: (input: PluginActivity[]) => {
      signal.throwIfAborted();
      if (!Array.isArray(input) || input.length > 100 || input.some(v => !v ||
        ['id','projectId','sessionId','label','state'].some(k => typeof (v as any)[k] !== 'string' || !(v as any)[k].trim() || (v as any)[k].length > (k === 'label' ? 200 : 100)))) throw Error('Invalid activity hints');
      const next = input.filter(v => this.valid(v.projectId, v.sessionId)).map(v => ({id:v.id,projectId:v.projectId,sessionId:v.sessionId,label:v.label,state:v.state,
        pluginId:plugin, ...(v.progress === undefined ? {} : {progress:resourceProgress(v.progress)})}));
      const scoped = new Map(next.map(v => [JSON.stringify([v.projectId, v.id]), v]));
      if (JSON.stringify([...records.values()]) === JSON.stringify([...scoped.values()])) return;
      records.clear(); for (const [key, v] of scoped) records.set(key, v); this.changed();
    } };
  }
  list(project: string, snapshot?: ActivityProjectSnapshot) {
    return [...this.entries.values()].flatMap(m => [...m.values()]).filter(v => v.projectId === project && this.valid(project, v.sessionId, snapshot)).map(v => ({ ...v, ...(v.progress ? {progress:resourceProgress(v.progress)} : {}) }));
  }
}
