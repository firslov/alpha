import { SharedConversations, type SharingInput } from './shared-conversations.js';
import { ConversationEntries, type EntryInput } from './conversation-entries.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readBodyWithSignal } from '../transport/body-reader.js';
import { ExtensionMessages, type MessageGrant, type WorkflowPolicyInput } from '../services/extension-messages.js';
import { PluginBackground, singleConversationBackgroundPreview, type BackgroundGrantInput, type BackgroundModelChange } from './background.js';
export interface ResourceRequestContext {
    readonly locale: 'zh' | 'en'; readonly projectId?: string;
    /** Optional display position, never part of resource scope or approval identity. */
    readonly viewKey?: string;
}
export interface ResourcePlan {
    preview?: {
        title: string;
        fields: Array<{
            label: string;
            value: string;
        }>;
    };
    sharingAuthorization?: SharingInput;
    authorization?: MessageGrant;
    /** Opt an ordinary local message grant into the user's per-plugin approval preference. */
    autoApproveMessage?: true;
    workflowPolicy?: WorkflowPolicyInput;
    backgroundAuthorization?: BackgroundGrantInput;
    backgroundModelChange?: BackgroundModelChange;
    entryAuthorization?: EntryInput;
    entryBackground?: {dailyCalls:number; includeHistory:boolean; followModel:boolean};
    validate?(): void;
    execute(grantId?: string, context?: ResourceRequestContext): unknown | Promise<unknown>;
}
type ProjectProgressPlacement = { kind: 'project-progress'; projectId: string };
export interface SessionResourceRequest {
    resource: string;
    action: string;
    values: Record<string, unknown>;
    signal?: AbortSignal;
}
export type SessionResourceResult = {created: true} | {updated: true} | {deleted: true} | {records: unknown[]};
export interface PluginResource {
    /** Opt-in session projection only; never expose the panel view. */
    sessionRecords?: {
        list(targetId: string, values: Record<string, unknown>): unknown[];
        prepare(targetId: string, action: 'update' | 'delete', values: Record<string, unknown>): ResourcePlan;
    };
    /** One create-only message action for the plugin's own native conversation tools. */
    sessionCreate?: string;
    remote?: { conversationId(): string | null; actions: string[]; placement?: ProjectProgressPlacement };
    projectScoped?: true;
    placement?: 'project-progress';
    view(context?: ResourceRequestContext): unknown | Promise<unknown>;
    onReveal?(): void;
    prepare(action: string, values: Record<string, unknown>, context?: ResourceRequestContext): ResourcePlan | Promise<ResourcePlan>;
}
const identifier = (v: unknown) => typeof v === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(v);
// New grant fields are manual by default, including workflow and recovery options.
const basicMessageFields = new Set(['targetId', 'template', 'variables', 'label', 'minIntervalMs', 'maxRuns', 'expiresAt']);
const clone = (value: unknown) => {
    const encoded = JSON.stringify(value);
    if (!encoded || encoded.length > 262144)
        throw Error('Plugin resource response too large');
    return JSON.parse(encoded);
};
/** Scoped dynamic views and host-confirmed actions; no plugin HTML, script or URL loading. */
export class PluginInteractions {
    private entries = new Map<string, {
        pluginId: string;
        signal: AbortSignal;
        resource: PluginResource;
    }>();
    private projects = new Map<string, Map<string, {id: string; placement?: 'project-progress'}>>();
    projectResources(pluginId: string) {
        return Array.from(this.projects.get(pluginId)?.values() ?? [], descriptor => ({ ...descriptor }));
    }
    private pending = new Map<string, {
        key: string;
        context: string;
        entry: object;
        expires: number;
        run: (requestContext: ResourceRequestContext) => Promise<unknown>;
        result?: Promise<unknown>;
        settled?: boolean;
    }>();
    constructor(private messages: ExtensionMessages, private requireActive: (pluginId: string) => void, private signal: AbortSignal, private run: <T>(pluginId: string, action: () => T | Promise<T>) => Promise<T> = async (_id, action) => action(), private background?: PluginBackground, private conversations?: ConversationEntries, private sharing?: SharedConversations, private projectResourcesChanged?: () => void, private canAutoApproveMessages?: (pluginId: string) => boolean) { }
    bind(pluginId: string, signal: AbortSignal) {
        return Object.freeze({ register: (id: string, resource: PluginResource) => {
                signal.throwIfAborted();
                if (!identifier(id) || !resource || typeof resource.view !== 'function' || typeof resource.prepare !== 'function')
                    throw Error('Invalid plugin resource');
                const key = pluginId + '/' + id;
                if (this.entries.has(key))
                    throw Error('Plugin resource already registered');
                if (resource.onReveal !== undefined && typeof resource.onReveal !== 'function') throw Error('Invalid reveal hook');
                const scoped = resource.projectScoped === true, placement = resource.placement;
                if (placement !== undefined && (!scoped || placement !== 'project-progress')) throw Error('Invalid project resource placement');
                if (scoped) {
                    let descriptors = this.projects.get(pluginId);
                    if (!descriptors) this.projects.set(pluginId, descriptors = new Map());
                    descriptors.set(id, placement ? {id, placement} : {id});
                }
                const entry = { pluginId, signal, resource };
                this.entries.set(key, entry);
                const dispose = () => {
                    signal.removeEventListener('abort', dispose);
                    if (this.entries.get(key) !== entry) return;
                    this.entries.delete(key);
                    for (const [id, p] of this.pending) if (p.entry === entry) this.pending.delete(id);
                    if (scoped) {
                        const descriptors = this.projects.get(pluginId)!;
                        descriptors.delete(id);
                        if (!descriptors.size) this.projects.delete(pluginId);
                        this.projectResourcesChanged?.();
                    }
                };
                signal.addEventListener('abort', dispose, { once: true });
                if (scoped) this.projectResourcesChanged?.();
                return dispose;
            } });
    }
    /** Bind the destination at the host. Existing records require a separate scoped adapter. */
    async invokeSession(pluginId: string, targetId: string, request: SessionResourceRequest,
        approve: import('../host-operations.js').Approve, validate: () => void): Promise<SessionResourceResult> {
        if (!request || Object.keys(request).some(k => !['resource', 'action', 'values', 'signal'].includes(k)) ||
            !identifier(request.resource) || !identifier(request.action)) throw Error('Invalid session resource request');
        const { resource, action } = request, key = pluginId + '/' + resource;
        const entry = this.entries.get(key);
        if (!entry || entry.pluginId !== pluginId) throw Error('Session create action unavailable');
        const signal = AbortSignal.any([this.signal, entry.signal, ...(request.signal ? [request.signal] : [])]);
        const guard = () => {
            signal.throwIfAborted();
            validate();
            this.requireActive(pluginId);
            if (this.entries.get(key) !== entry || (entry.resource.sessionCreate !== action &&
                !(entry.resource.sessionRecords && ['list', 'update', 'delete'].includes(action))) || entry.resource.projectScoped || entry.resource.remote)
                throw Error('Plugin resource changed');
        };
        guard();
        const values = clone(request.values);
        const records = action === entry.resource.sessionCreate ? undefined : entry.resource.sessionRecords;
        if (!values || typeof values !== 'object' || Array.isArray(values) ||
            (records ? ['targetId'] : ['id','revision','targetId']).some(k => Object.hasOwn(request.values, k) || Object.hasOwn(values, k)))
            throw Error('Only new records for this conversation are allowed');
        const context = Object.freeze({ locale: 'zh' as const });
        if (records && action === 'list') return this.run(pluginId, () => {
            guard();
            return {records: clone(records.list(targetId, values))};
        });
        const plan = records && (action === 'update' || action === 'delete')
            ? records.prepare(targetId, action, values)
            : await entry.resource.prepare(action, { ...values, targetId }, context);
        if (records && action === 'delete') {
            guard();
            if (!plan.preview || plan.authorization || typeof plan.execute !== 'function') throw Error('Invalid deletion plan');
            const preview = clone(plan.preview);
            if (await approve({manualOnly: true, requireInteraction: true, scope: 'once', title: preview.title,
                items: [{title: targetId, fields: preview.fields}]}, signal) !== true) throw Error('Deletion denied or cancelled');
            return this.run(pluginId, async () => {
                guard();
                plan.validate?.();
                await plan.execute(undefined, context);
                return {deleted: true as const};
            });
        }
        guard();
        if (!plan?.authorization || typeof plan.execute !== 'function' || plan.sharingAuthorization || plan.entryAuthorization ||
            plan.entryBackground || plan.backgroundAuthorization || plan.backgroundModelChange || plan.workflowPolicy)
            throw Error('Expected an ordinary message authorization');
        const authorization = this.messages.prepare(pluginId, plan.authorization);
        if (authorization.spec.targetId !== targetId || Object.keys(authorization.spec).some(k => !basicMessageFields.has(k)))
            throw Error('Only ordinary messages to this conversation are allowed');
        const preview = clone(plan.preview ?? {title:'授权消息投递 / Authorize messages', fields:[]});
        if (typeof preview.title !== 'string' || !Array.isArray(preview.fields) || preview.fields.length > 32 ||
            preview.fields.some((f: any) => typeof f?.label !== 'string' || typeof f?.value !== 'string')) throw Error('Invalid approval preview');
        const commit = async () => {
            guard();
            plan.validate?.();
            const grantId = this.messages.approve(pluginId, authorization);
            try {
                await plan.execute(grantId, context); // A resource view can contain other conversations' records.
                return records ? {updated: true as const} : {created: true as const};
            } catch (error) {
                this.messages.revoke(pluginId, grantId);
                throw error;
            }
        };
        // Read the preference inside admission, but do not keep the plugin busy while the user decides.
        const result = await this.run(pluginId, () => {
            guard();
            return plan.autoApproveMessage === true && this.canAutoApproveMessages?.(pluginId) === true ? commit() : null;
        });
        if (result) return result;
        guard();
        if (await approve({ manualOnly: true, requireInteraction: true, scope: 'once', title: preview.title,
            items: [{title: authorization.spec.label, fields: [...preview.fields, ...authorization.fields]}] }, signal) !== true)
            throw Error('Message authorization denied or cancelled');
        return this.run(pluginId, commit);
    }
    reveal(pluginId: string, resourceId: string) {
        this.signal.throwIfAborted();
        const entry = this.entries.get(pluginId + '/' + resourceId);
        if (!entry || entry.signal.aborted) return false;
        this.requireActive(pluginId);
        entry.resource.onReveal?.();
        return true;
    }
    catalog() {
        const catalog: {pluginId: string; resourceId: string; sessionId: string; placement?: ProjectProgressPlacement; summaryResourceId?: string}[] = [];
        // Resource callbacks may retire or replace registrations. A replacement
        // belongs to the next catalog read, not to this enumeration.
        for (const [key, e] of [...this.entries]) {
            if (e.signal.aborted || this.entries.get(key) !== e) continue;
            try {
                const remote = e.resource.remote;
                if (!remote) continue;
                const sessionId = remote.conversationId();
                let placement: ProjectProgressPlacement | undefined;
                if ('placement' in remote) {
                    const hint = remote.placement, projectId = hint?.projectId;
                    if (hint?.kind !== 'project-progress' || typeof projectId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(projectId)) continue;
                    placement = {kind: 'project-progress', projectId};
                }
                if (sessionId && !e.signal.aborted && this.entries.get(key) === e) {
                    const boards = placement ? this.projectResources(e.pluginId).filter(r => r.placement === 'project-progress') : [];
                    // Link a read-only projection to the same plugin's unambiguous desktop board, not by a vendor ID.
                    catalog.push({pluginId: e.pluginId, resourceId: key.slice(e.pluginId.length + 1), sessionId,
                        ...(placement ? {placement} : {}), ...(boards.length === 1 ? {summaryResourceId:boards[0].id} : {})});
                }
            } catch { /* An unavailable optional panel is not a failure of other panels. */ }
        }
        return catalog;
    }
    async handle(req: IncomingMessage, res: ServerResponse, read: (req: IncomingMessage) => Promise<string>) {
        const parts = (req.url ?? '').split('?')[0].split('/');
        if (parts[1] !== 'api' || parts[2] !== 'plugin-resources')
            return false;
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'application/json');
        try {
            if (parts.length !== 5)
                throw Error('Invalid plugin resource route');
            const key = decodeURIComponent(parts[3]) + '/' + decodeURIComponent(parts[4]);
            const entry = this.entries.get(key);
            if (!entry)
                throw Error('Plugin resource unavailable');
            const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
            const remoteSession = params.get('remoteSession');
            const projectId = entry.resource.projectScoped === true ? params.get('projectId') : null;
            if (projectId !== null && (remoteSession !== null || !/^[a-zA-Z0-9-]{1,100}$/.test(projectId)))
                throw Error('Invalid project resource scope');
            const context = remoteSession !== null ? 'remote:' + remoteSession : projectId !== null ? 'project:' + projectId : 'desktop';
            const viewKey = projectId !== null && params.get('view');
            if (typeof viewKey === 'string' && !/^[a-z][a-z0-9-]{0,39}$/.test(viewKey)) throw Error('Invalid resource view key');
            const requestContext: ResourceRequestContext = Object.freeze({ locale: req.headers['x-ashub-locale'] === 'en' ? 'en' : 'zh',
                ...(projectId !== null ? { projectId } : {}), ...(typeof viewKey === 'string' ? { viewKey } : {}) });
            const guard = () => { if(remoteSession !== null && (!remoteSession || entry.resource.remote?.conversationId() !== remoteSession)) throw Error('Remote resource outside authorized conversation'); this.signal.throwIfAborted(); entry.signal.throwIfAborted(); this.requireActive(entry.pluginId); if (this.entries.get(key) !== entry)
                throw Error('Plugin resource changed'); };
            guard();
            const adapt = (value: any) => {
              if(remoteSession === null || !value?.view)return value;
              const view=clone(value.view),allowed=entry.resource.remote!.actions;let omitted=false;
              const filter=(actions:any[])=>actions.filter(a=>{if(allowed.includes(a.id))return true;omitted=true;return false;});
              view.actions=filter(view.actions??[]);for(const row of view.rows??[])row.actions=filter(row.actions??[]);
              if(view.form && !allowed.includes(view.form.action)){delete view.form;omitted=true;}
              if(omitted)view.note=(view.note??'')+'\n授权与首次设置请在桌面端完成';
              return {...value,view};
            };
            let result: unknown;
            if (req.method === 'GET')
                result = { view: clone(await entry.resource.view(requestContext)) };
            else if (req.method === 'POST') {
                const raw = await readBodyWithSignal(req, read, this.signal);
                if (raw.length > 65536)
                    throw Error('Action too large');
                const input = JSON.parse(raw);
                guard();
                if (!input || typeof input !== 'object' || Array.isArray(input))
                    throw Error('Invalid action');
                for (const [id, p] of this.pending)
                    if (p.expires < Date.now())
                        this.pending.delete(id);
                if (input.confirm) {
                    const p = this.pending.get(input.confirm);
                    if (!p || p.key !== key || p.context !== context || p.entry !== entry || p.expires < Date.now())
                        throw Error('Confirmation expired; review again');
                    p.result ??= Promise.resolve().then(() => p.run(requestContext)).finally(() => { p.settled = true; });
                    result = await p.result;
                }
                else {
                    if (!identifier(input.action) || !input.values || typeof input.values !== 'object' || Array.isArray(input.values))
                        throw Error('Invalid action');
                    if (remoteSession !== null && !entry.resource.remote?.actions.includes(input.action)) throw Error('请在桌面端完成此操作');
                    const plan = await entry.resource.prepare(input.action, clone(input.values), requestContext);
                    guard();
                    if (!plan || typeof plan.execute !== 'function')
                        throw Error('Invalid action plan');
                    if (remoteSession !== null && (plan.authorization || plan.workflowPolicy || plan.backgroundAuthorization || plan.backgroundModelChange || plan.entryAuthorization || plan.sharingAuthorization)) throw Error('请在桌面端确认授权');
                    if (plan.workflowPolicy && (!projectId || plan.workflowPolicy.projectId!==projectId)) throw Error('Invalid workflow project scope');
                    if ([plan.authorization,plan.workflowPolicy,plan.backgroundAuthorization,plan.backgroundModelChange,plan.entryAuthorization,plan.sharingAuthorization].filter(Boolean).length > 1) throw Error('Conflicting authorizations');
                    if(plan.entryBackground !== undefined && (!plan.entryBackground || Object.keys(plan.entryBackground).some(k=>!['dailyCalls','includeHistory','followModel'].includes(k)) || !Number.isInteger(plan.entryBackground.dailyCalls) || plan.entryBackground.dailyCalls < 1 || plan.entryBackground.dailyCalls > 24 || typeof plan.entryBackground.includeHistory !== 'boolean' || plan.entryBackground.followModel !== true || !plan.entryAuthorization || !this.background)) throw Error('Invalid entry background authorization');
                    const entryBackground = plan.entryBackground ? {dailyCalls:plan.entryBackground.dailyCalls,includeHistory:plan.entryBackground.includeHistory,followModel:plan.entryBackground.followModel} : undefined;
                    const sharing = plan.sharingAuthorization ? this.sharing?.prepare(entry.pluginId, plan.sharingAuthorization) : undefined;
                    if (plan.sharingAuthorization && !sharing) throw Error('Sharing services unavailable');
                    const conversation = plan.entryAuthorization ? await this.conversations?.prepare(entry.pluginId,plan.entryAuthorization) : undefined;
                    if (plan.entryAuthorization && !conversation) throw Error('Conversation entries unavailable');
                    const authorization = plan.authorization ? this.messages.prepare(entry.pluginId, plan.authorization, projectId === null ? undefined : requestContext.locale) : undefined;
                    const workflowPolicy = plan.workflowPolicy ? this.messages.prepareWorkflowPolicy(entry.pluginId, plan.workflowPolicy, requestContext.locale) : undefined;
                    if (plan.backgroundAuthorization && !this.background) throw Error('Background services unavailable');
                    const background = plan.backgroundAuthorization ? this.background!.prepare(entry.pluginId, plan.backgroundAuthorization) : undefined;
                    if (plan.backgroundModelChange && !this.background) throw Error('Background services unavailable');
                    const modelChange=plan.backgroundModelChange ? await this.background!.prepareModelChange(entry.pluginId,plan.backgroundModelChange) : undefined;
                    guard();
                    const backgroundPreview: {fields:Array<{label:string;value:string}>;details?:Array<{label:string;value:string}>} | undefined = background ?? modelChange ?? (entryBackground && conversation ? singleConversationBackgroundPreview(entryBackground, {
                        title: conversation.entry.spec.label, model: conversation.input.model, provider: conversation.input.provider,
                    }, conversation.createsConversation, 'confirmation') : undefined);
                    const execute = async (actionContext: ResourceRequestContext) => {
                        guard();
                        let grantId = sharing ? this.sharing!.approve(entry.pluginId, sharing) : conversation ? await this.conversations!.approve(entry.pluginId,conversation) : authorization ? this.messages.approve(entry.pluginId, authorization) : workflowPolicy ? this.messages.approveWorkflowPolicy(entry.pluginId,workflowPolicy) : background ? this.background!.approve(entry.pluginId, background) : modelChange ? await this.background!.approveModelChange(entry.pluginId,modelChange,()=>{guard();plan.validate?.();}) : undefined;
                        let entryBackgroundGrant: string | undefined;
                        try {
                            if(entryBackground){guard(); const sid=grantId!; entryBackgroundGrant=this.background!.approve(entry.pluginId,this.background!.prepare(entry.pluginId,{...entryBackground,modelSessionId:sid,includedIds:[sid],excludedIds:[]}));grantId=entryBackgroundGrant;}
                            return { view: clone(await plan.execute(grantId, actionContext)) };
                        }
                        catch (error) {
                            if(entryBackgroundGrant)try{this.background!.bind(entry.pluginId,entry.signal).revoke(entryBackgroundGrant);}catch{}
                            if (grantId && !conversation && !modelChange)
                                try {
                                    if (sharing) this.sharing!.revoke(entry.pluginId, grantId);
                                    else if (background) this.background!.bind(entry.pluginId, entry.signal).revoke(grantId);
                                    else this.messages.revoke(entry.pluginId, grantId);
                                }
                                catch { }
                            throw error;
                        }
                    };
                    const run = (actionContext: ResourceRequestContext) => this.run(entry.pluginId, () => execute(actionContext));
                    const confirmation = () => {
                        const preview = clone(plan.preview ?? { title: sharing ? '允许访问本机 / Share conversations' : backgroundPreview ? '授权后台处理 / Authorize background processing' : conversation ? '新建专属对话 / Create conversation' : '授权消息投递 / Authorize messages', fields: [] });
                        if (typeof preview.title !== 'string' || !Array.isArray(preview.fields) || preview.fields.length > 32 || preview.fields.some((f: any) => typeof f?.label !== 'string' || typeof f?.value !== 'string'))
                            throw Error('Invalid approval preview');
                        preview.fields.push(...sharing?.fields ?? []);
                        preview.fields.push(...authorization?.fields ?? []);
                        preview.fields.push(...workflowPolicy?.fields ?? []);
                        preview.fields.push(...conversation?.fields ?? []);
                        preview.fields.push(...backgroundPreview?.fields ?? []);
                        // Only the host can collapse its authorization diagnostics.
                        delete preview.details;
                        if (backgroundPreview?.details) preview.details = backgroundPreview.details;
                        if (this.pending.size >= 100) {
                            // Retain duplicate-confirmation receipts until expiry or capacity
                            // pressure. Never evict a live preview or an in-flight commit.
                            const receipt = Array.from(this.pending).find(([, p]) => p.settled);
                            if (!receipt) throw Error('Too many pending confirmations');
                            this.pending.delete(receipt[0]);
                        }
                        const id = randomUUID();
                        this.pending.set(id, { key, context, entry, expires: Date.now() + 300000, run });
                        return { confirmation: { id, preview } };
                    };
                    if (authorization && plan.autoApproveMessage === true && remoteSession === null && entry.resource.projectScoped !== true &&
                        Object.keys(authorization.spec).every(field => basicMessageFields.has(field))) {
                        // Decide at commit admission, not while preparing the plan. Turning
                        // the setting off while this action waits restores the preview.
                        result = await this.run(entry.pluginId, async () => {
                            guard();
                            return this.canAutoApproveMessages?.(entry.pluginId) === true ? execute(requestContext) : confirmation();
                        });
                    }
                    else if (plan.preview || authorization || workflowPolicy || background || modelChange || conversation || sharing)
                        result = confirmation();
                    else
                        result = await run(requestContext);
                }
            }
            else {
                res.writeHead(405);
                res.end(JSON.stringify({ error: 'Method not allowed' }));
                return true;
            }
            guard();
            res.end(JSON.stringify(adapt(result)));
        }
        catch (e) {
            res.statusCode = 409;
            res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
        }
        return true;
    }
}
