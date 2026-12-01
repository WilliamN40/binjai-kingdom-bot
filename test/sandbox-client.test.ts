import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

// The bot's sandbox client against a fake runner that behaves like the real one: a single
// space when the command leaves the queue, then the JSON reply.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-client-test-'));
const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\sandbox-client-test-${process.pid}` : path.join(dataDir, 'runner.sock');
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SANDBOX_SOCKET = socketPath;

const requests: any[] = [];
const server = net.createServer((socket) => {
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk;
    const end = buffer.indexOf('\n');
    if (end < 0) return;
    const request = JSON.parse(buffer.slice(0, end));
    requests.push(request);
    socket.write(' '); // started
    setTimeout(() => socket.end(JSON.stringify({ ok: true, code: 0, stdout: `ran: ${request.command}`, stderr: '', usageBytes: 0 }) + '\n'), 30);
  });
});
await new Promise<void>((resolve) => server.listen(socketPath, resolve));
after(() => {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const sandbox = await import('../src/secretary/sandbox.js');

test('a command carries its class and run to the runner, and the reply after the start signal is read', async () => {
  const result = await sandbox.runInSandbox(-1001, 20001, 'echo hi', 10, undefined, { priority: 'background', flow: 'run-abc' });
  assert.equal(result.stdout, 'ran: echo hi');
  const sent = requests.at(-1);
  assert.equal(sent.priority, 'background');
  assert.equal(sent.flow, 'run-abc');
  assert.equal(sent.timeoutMs, 10_000);
});

test('without a schedule a command is interactive by default (no class sent)', async () => {
  await sandbox.runInSandbox(-1001, 20001, 'ls');
  const sent = requests.at(-1);
  assert.equal(sent.priority, undefined, 'the runner treats a missing class as interactive');
  assert.equal(sent.flow, undefined);
});

test('file writes and reads carry the schedule too', async () => {
  await sandbox.writeSandboxFile(-1001, 20001, 'notes.txt', 'x', { priority: 'background', flow: 'run-w' });
  assert.equal(requests.at(-1).flow, 'run-w');
  assert.equal(requests.at(-1).priority, 'background');
});
