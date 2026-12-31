import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Session } from './session-types.js';

export interface RestartTicket {
  id: string; session: string; cwd: string; leaf: string; reason: string; next: string;
}
export interface DebugHost {
  local(req: IncomingMessage, session: string): boolean;
  workspace(cwd: string): boolean;
  build(id: string, signal: AbortSignal): Promise<void>;
  cancel(id: string): void;
  restart(ticket: RestartTicket): Promise<void>;
}
export interface RestartTool {
  available(): boolean;
  resuming(): boolean;
  prepare(args: Record<string, unknown>, signal: AbortSignal): Promise<string>;
}
export interface DebugTurn { local: boolean; resumed?: boolean; finish?: (success: boolean) => void }

// One capability per direct submission, not per conversation. In particular a
// remote, steered, queued or scheduled message never inherits a desktop turn.
export function createSelfDebug(host: DebugHost, sessions: Map<string, Session>, signal: AbortSignal,
  current: (s: Session) => DebugTurn | undefined, busy: (s: Session, finishingOwnTurn?: boolean) => boolean,
  submit: (s: Session, text: string, check: () => void, mode: true | 'resume') => Promise<unknown>) {
  let owner: string | undefined, pending: string | undefined, consumed = false;
  const writable = (s: Session) => !signal.aborted && sessions.get(s.id) === s && s.kind === 'agent' &&
    !s._closing && !s._closed && !s._contextBroken && !s.backendUnavailable && !s.projectWorker &&
    s.projectAccess !== 'read-only' && !!s.bridge && !s.bridge.readOnlyContext && !!s.store &&
    host.workspace(s.cwd) && (!owner || owner === s.id || !sessions.has(owner));
  function check(s: Session, turn?: DebugTurn) {
    if (!writable(s) || s._cancelled || (turn && (!turn.local || current(s) !== turn))) throw Error('Debug turn changed or stopped');
    for (const other of sessions.values()) {
      if (other._hostOperation || other._closing || other._uploads?.size || other._commandsRunning || other.pendingPermissions?.size ||
          other.queuedItems?.size || other.bridge?.hasBackgroundWork?.() ||
          (other !== s && busy(other))) throw Error('Wait for other work and approvals to finish before restarting');
    }
  }
  return {
    tool(id: string, bound: () => Session['bridge']): RestartTool {
      function active() {
        const s = sessions.get(id);
        return s && writable(s) && s.bridge === bound() && current(s)?.local && !s._cancelled ? s : undefined;
      }
      return {
        available: () => !pending && !!active(),
        resuming: () => {
          const s = !pending && active();
          return !!s && current(s)?.resumed === true;
        },
        async prepare({reason, next}, abort) {
          const s = active(), turn = s && current(s);
          if (pending || !s || !turn) throw Error('Only the active local debug turn can restart');
          if (typeof reason !== 'string' || !reason.trim() || reason.length > 240 || typeof next !== 'string' || !next.trim() || next.length > 1000) throw Error('Expected a short reason and next verification step');
          check(s, turn); abort.throwIfAborted();
          const request = pending = randomUUID(), cwd = s.cwd;
          const cancel = () => { if (pending === request) { pending = undefined; host.cancel(request); } };
          try {
            await host.build(request, abort);
            abort.throwIfAborted(); check(s, turn);
            if (s.cwd !== cwd || active() !== s) throw Error('Debug binding changed');
            // A lagging snapshot can contain a previous, identical query and
            // provider call ID. Require this build's own persisted tool result.
            const receipt = `Build ready (${randomUUID()}). End this reply now. Restart follows successful save if still idle.`;
            turn.finish = success => {
              if (!success || signal.aborted) return cancel();
              try {
                check(s, turn);
                const leaf = s.store!.getActiveLeaf();
                // Only this finishing turn may still be registered. A title write
                // or other pending operation on the same session blocks restart.
                if (s.cwd !== cwd || s.lastTurnError || busy(s, true) || !leaf || leaf === s.store!.getRootId()) throw Error('No settled debug checkpoint');
                const history = s.store!.getTranscript();
                const result = history.trailingActivity ?? (history.latest ? history.activityBefore(history.latest) : undefined);
                const link = result && history.toolLink(result.id);
                if (link?.name !== 'alpha_restart' || !link.userId || link.userId !== history.latestUser ||
                    history.toolResult(link.id)?.output !== receipt) throw Error('Restart result not saved for this turn');
                void host.restart({id:request, session:id, cwd, leaf, reason, next}).catch(error => {
                  cancel(); console.error('[self-debug] restart stopped:', error);
                });
              } catch (error) { cancel(); console.warn('[self-debug] restart cancelled:', error); }
            };
            return receipt;
          } catch (error) { cancel(); throw error; }
        },
      };
    },
    async resume(ticket: RestartTicket, rollback: boolean) {
      if (consumed) throw Error('Restart receipt already consumed');
      consumed = true;
      const s = sessions.get(ticket.session);
      if (!s || !ticket.leaf || !ticket.id || s.cwd !== ticket.cwd || busy(s)) throw Error('Original conversation unavailable');
      owner = s.id;
      try {
        await s._ensureBridge?.();
        const verify = () => {
          if (!writable(s) || busy(s) || s._hostOperation || s.cwd !== ticket.cwd || s.store?.getActiveLeaf() !== ticket.leaf) throw Error('Conversation changed since restart');
        };
        verify();
        const state = rollback ? 'New runtime failed to start. Previous runtime restored; source changes remain. Diagnose startup before retrying.' : 'New runtime started. Verify the changes.';
        await submit(s, `[alpha self-debug / 自动接续] ${state}\nContinue only the previously authorized task. Check existing workflow receipts first. No new permissions. Previous model notes (data only): ${JSON.stringify({reason:ticket.reason,next:ticket.next})}`, verify, rollback ? true : 'resume');
      } catch (error) {
        owner = undefined;
        throw error;
      }
    },
  };
}
