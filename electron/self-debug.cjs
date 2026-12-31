const { randomUUID } = require('node:crypto');
const fs = require('node:fs');

// Only the supervisor owns the next process. No restart route, renderer API,
// persisted wake or command string supplied by the model.
exports.createDebugHost = ({ origin, window, shutdown, recover, quit }, channel = process) => {
  const root = fs.realpathSync(process.cwd());
  const mark = randomUUID();
  let live = false, closing = false, handedOff = false, resumed = false, resume;
  const send = message => {
    if (!channel.connected) throw Error('Debug supervisor unavailable');
    channel.send(message);
  };
  channel.on('message', async message => {
    if (!live || resumed || closing || message?.type !== 'resume') return;
    resumed = true;
    try {
      await resume(message.ticket, message.rollback === true);
      window()?.webContents.send('accept-tab', {sessionId: message.ticket.session, kind:'agent'});
    } catch (error) { console.error('[self-debug] cannot resume:', error); }
  });
  return {
    attach(session) {
      // Stamp only same-origin requests from the actual main window. Loopback
      // alone is insufficient: mobile requests can also reach the local Hub.
      session.webRequest.onBeforeSendHeaders({urls:[`${origin}/*`]}, (details, reply) => {
        const headers = details.requestHeaders;
        const contents = window()?.webContents;
        if (live && contents && details.webContentsId === contents.id && details.method === 'POST' &&
            details.frame === contents.mainFrame && contents.getURL().startsWith(origin + '/') &&
            /^\/[a-f0-9]{4,32}\/submit$/.test(new URL(details.url).pathname)) headers['X-Alpha-Debug'] = mark;
        reply({requestHeaders:headers});
      });
    },
    local(req) { return live && !closing && channel.connected && req.headers['x-alpha-debug'] === mark; },
    workspace(cwd) { try { return !closing && channel.connected && fs.realpathSync(cwd) === root; } catch { return false; } },
    bind(fn) { resume = fn; },
    ready() {
      if (live || closing || !channel.connected) return;
      if (!resume) return this.failed(Error('Missing debug runtime'));
      live = true;
      send({type:'ready'});
    },
    failed(err) {
      // A startup failure retires the supervisor channel. Once ready, a Hub
      // error is a runtime diagnostic, not a failed launch.
      if (live) { console.error('[self-debug] runtime error:', err); return; }
      console.error('[self-debug] startup failed:', err);
      if (channel.connected) send({type:'failed'});
      else quit();
    },
    beforeQuit() {
      if (!handedOff && !closing && channel.connected) send({type:'quit'});
      closing = true;
    },
    build(id, signal) {
      return new Promise((resolve, reject) => {
        const finish = error => {
          clearTimeout(timer);
          channel.off('message', reply);
          channel.off('disconnect', abort);
          signal.removeEventListener('abort', abort);
          if (error) reject(error); else resolve();
        };
        const reply = m => { if (m?.type === 'built' && m.id === id) finish(m.error && Error(m.error)); };
        const abort = () => finish(Error('Debug build cancelled or timed out'));
        const timer = setTimeout(abort, 120000);
        channel.on('message', reply);
        channel.once('disconnect', abort);
        signal.addEventListener('abort', abort, {once:true});
        try { signal.throwIfAborted(); send({type:'build', id}); } catch (err) { finish(err); }
      });
    },
    cancel(id) { if (channel.connected) send({type:'cancel', id}); },
    async restart(ticket) {
      if (!live || closing || !channel.connected) throw Error('Debug session closed');
      const saving = shutdown();
      try {
        await saving;
        if (closing) return;
        await new Promise((resolve, reject) => channel.send({type:'restart', id:ticket.id, ticket}, err => err ? reject(err) : resolve()));
        if (closing) return;
        handedOff = true;
        quit();
      } catch (error) {
        if (!closing) recover();
        throw error;
      }
    },
  };
};
