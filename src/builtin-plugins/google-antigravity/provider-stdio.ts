import { createConnection } from 'node:net';

// Spawned by agy (also works with Electron's embedded Node). No imports of
// application code, API token, settings, logs or filesystem access needed.
const port = Number(process.env.ALPHA_MCP_PORT);
const secret = process.env.ALPHA_MCP_KEY ?? '';
if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{64}$/.test(secret)) process.exit(1);
const socket = createConnection({ host: '127.0.0.1', port });
socket.once('connect', () => {
  socket.write(secret + '\n');
  process.stdin.pipe(socket).pipe(process.stdout);
});
socket.on('error', () => { process.exitCode = 1; });
socket.once('close', () => process.stdin.destroy());
process.stdin.on('error', () => socket.destroy());
process.stdout.on('error', () => socket.destroy());
