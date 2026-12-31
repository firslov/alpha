const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn: spawnProcess } = require('node:child_process');

const windows = process.platform === 'win32';
const maxRestarts = 5;
function remove(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
  catch (error) { console.warn('[self-debug] Could not remove snapshot:', error.code); }
}

// Keep the running app independent of build.cjs removing dist. Never follow
// links into a checkout or copy an extension's private dependency tree.
function snapshot(root, temp) {
  const dir = fs.mkdtempSync(path.join(temp, 'runtime-'));
  try {
    if (!fs.lstatSync(path.join(root, 'examples')).isDirectory()) throw Error('Expected examples directory');
    for (const entry of ['dist', 'web', 'electron', 'package.json', 'examples/extensions']) {
      const src = path.join(root, entry);
      if (fs.lstatSync(src).isSymbolicLink()) throw Error(`Unexpected link: ${entry}`);
      fs.cpSync(src, path.join(dir, entry), {
        recursive: true,
        filter(file) {
          const name = path.basename(file);
          return !name.startsWith('.') && !/^(node_modules|__pycache__|coverage)$/i.test(name)
            && !fs.lstatSync(file).isSymbolicLink();
        },
      });
    }
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), windows ? 'junction' : 'dir');
    return dir;
  } catch (error) {
    remove(dir);
    throw error;
  }
}

function debugEnv(env) {
  // Desktop session, executable lookup and build selection only. In particular
  // don't forward provider credentials, npm tokens, or Node/Electron overrides.
  const keys = `PATH HOME USER LOGNAME SHELL TMPDIR TMP TEMP LANG LC_ALL LC_CTYPE TZ
    DISPLAY WAYLAND_DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR
    XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_SESSION_TYPE
    SYSTEMROOT WINDIR COMSPEC PATHEXT USERPROFILE APPDATA LOCALAPPDATA PROGRAMDATA
    PROGRAMFILES PROGRAMFILES(X86) HOMEDRIVE HOMEPATH USERNAME ASHUB_EXCLUDE_INTEGRATIONS`.split(/\s+/);
  return Object.fromEntries(Object.entries(env).filter(([key]) => keys.includes(key.toUpperCase())));
}

// 'close' also covers spawn errors and lets the IPC channel drain before
// deciding whether a clean exit was an explicit handoff or an ordinary quit.
function closed(child) {
  return new Promise(resolve => {
    child.on('error', () => { if (!child.pid) resolve({ code: 1 }); });
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

function killBuild(child, spawn, env) {
  // npm starts a shell and compiler; only signal groups we spawned ourselves.
  if (spawn !== spawnProcess || !child.pid) return child.kill();
  if (windows) {
    spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { env, windowsHide: true, stdio: 'ignore' })
      .on('error', () => child.kill());
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
  }
}

async function launch(args, {
  root = path.resolve(__dirname, '..'), spawn = spawnProcess, signals = process,
  env = process.env, startupMs = 60_000,
} = {}) {
  const debug = args.includes('--self-debug');
  const electron = require(path.join(root, 'node_modules/electron'));
  const options = { cwd: root, env: debug ? debugEnv(env) : env };
  // Preserve the user's local Hub access policy, without passing it to the builder.
  const appEnv = debug && env.ASHUB_TOKEN ? { ...options.env, ASHUB_TOKEN: env.ASHUB_TOKEN } : options.env;
  const temp = debug && fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-debug-'));
  let stopped, terminate, restarts = 0;
  function stop(signal) {
    stopped = signal;
    terminate?.(signal);
  }

  // A handoff lives only until ready, including across one startup rollback.
  let fallback, ticket, rollback = false;
  async function run(dir) {
    let app;
    try {
      app = spawn(electron, debug ? [dir, '--self-debug'] : ['.', ...args], {
        ...options, env: appEnv, stdio: debug ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit',
      });
    } catch {
      return { code: 1, startupFailed: true };
    }
    let ready = false, failed = false, quit = false, ended = false;
    let timer, force, pending, builder;
    terminate = signal => {
      clearTimeout(timer);
      if (force) return;
      if (builder) killBuild(builder, spawn, options.env);
      app.kill(signal);
      force = setTimeout(() => app.kill('SIGKILL'), 5000);
    };
    function fail() {
      failed = true;
      if (!ready) terminate('SIGTERM');
    }
    function send(message) {
      if (app.connected) app.send(message, () => {}); // A concurrent disconnect is terminal, never retry a ticket.
    }
    async function build(id) {
      if (pending?.id === id) return;
      if (pending || builder || restarts >= maxRestarts) {
        send({ type: 'built', id, error: restarts >= maxRestarts ? 'Restart limit reached' : 'Build already pending' });
        return;
      }
      const request = pending = { id };
      try {
        builder = spawn(windows ? 'cmd.exe' : 'npm', windows ? ['/d', '/s', '/c', 'npm run build:dev'] : ['run', 'build:dev'], {
          ...options, stdio: 'inherit', detached: !windows, windowsHide: true,
        });
        const { code, signal } = await closed(builder);
        if (code !== 0 || signal) throw Error('Build failed');
        if (pending !== request || ended || stopped || quit || failed) return;
        request.dir = snapshot(root, temp);
        send({ type: 'built', id });
      } catch {
        if (pending !== request || ended || stopped || quit || failed) return;
        pending = undefined;
        send({ type: 'built', id, error: 'Build or runtime snapshot failed' });
      } finally {
        builder = undefined;
      }
    }
    function message(msg) {
      if (!msg || ended || stopped || quit) return;
      if (msg.type === 'quit') {
        quit = true;
        clearTimeout(timer);
        return;
      }
      if (failed) return;
      if (msg.type === 'failed') return fail();
      if (msg.type === 'ready' && !ready) {
        ready = true;
        clearTimeout(timer);
        if (ticket != null) send({ type: 'resume', ticket, rollback });
        ticket = undefined;
        if (fallback) remove(fallback);
        fallback = undefined;
      }
      if (!ready || typeof msg.id !== 'string' || !msg.id) return;
      if (msg.type === 'build') return void build(msg.id);
      if (pending?.id !== msg.id) return;
      if (msg.type === 'cancel') {
        if (pending.dir) remove(pending.dir);
        pending = undefined;
        if (builder) killBuild(builder, spawn, options.env);
      } else if (msg.type === 'restart' && pending.dir && msg.ticket != null) {
        pending.ticket ??= msg.ticket;
      }
    }
    if (debug) {
      app.on('message', message);
      timer = setTimeout(fail, startupMs);
    }
    const { code, signal } = await closed(app);
    ended = true;
    terminate = undefined;
    clearTimeout(timer);
    clearTimeout(force);
    app.off('message', message);
    if (builder && !stopped) killBuild(builder, spawn, options.env);
    const clean = code === 0 && !signal;
    if (!quit && !failed && clean && pending?.ticket != null) return { next: pending };
    return {
      code: failed || signal ? 1 : code ?? 1,
      startupFailed: !ready && !quit && (failed || (signal ? ['SIGSEGV','SIGABRT','SIGBUS','SIGILL','SIGTRAP','SIGFPE'].includes(signal) : code !== 0)),
    };
  }

  const interrupts = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of interrupts) signals.on(signal, stop);
  try {
    let dir = debug ? snapshot(root, temp) : '.';
    for (;;) {
      const result = await run(dir);
      if (stopped) return 128 + os.constants.signals[stopped];
      if (result.next) {
        fallback = dir;
        ({ dir, ticket } = result.next);
        rollback = false;
        restarts++;
      } else if (result.startupFailed && fallback) {
        remove(dir);
        dir = fallback;
        fallback = undefined;
        rollback = true;
      } else {
        return result.code;
      }
    }
  } finally {
    for (const signal of interrupts) signals.off(signal, stop);
    if (temp) remove(temp);
  }
}

module.exports = { launch };
if (require.main === module) {
  launch(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    console.error('[self-debug]', error.message);
    process.exitCode = 1;
  });
}
