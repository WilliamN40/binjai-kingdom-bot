import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

// The bridge against a fake runner whose "server" is a tiny MCP server in this process.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-bridge-test-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const BRIDGE = path.join(import.meta.dirname, '..', 'src', 'secretary', 'mcp-bridge.ts');

interface Runner {
  socketPath: string;
  connections: Array<{ header: Record<string, unknown>; methods: string[]; initParams?: Record<string, any> }>;
  close: () => void;
}

/** A fake sandbox runner. In "fail" mode it refuses the stream like the runner does on an error. */
async function fakeRunner(mode: 'ok' | 'fail' = 'ok'): Promise<Runner> {
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\mcp-bridge-test-${process.pid}-${Math.random().toString(36).slice(2)}`
    : path.join(dir, `runner-${Math.random().toString(36).slice(2)}.sock`);
  const connections: Runner['connections'] = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    let conn: Runner['connections'][number] | undefined;
    const send = (m: unknown) => socket.write(JSON.stringify(m) + '\n');
    let refused = false;
    socket.on('data', (chunk) => {
      if (refused) return;
      buffer += chunk;
      let i: number;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        const m = JSON.parse(line);
        if (!conn) {
          conn = { header: m, methods: [] };
          connections.push(conn);
          if (mode === 'fail') {
            refused = true;
            return socket.end(JSON.stringify({ ok: false, error: 'boom: no such command' }) + '\n');
          }
          continue;
        }
        conn.methods.push(m.method ?? 'response');
        if (m.method === 'initialize') {
          conn.initParams = m.params;
          send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake' }, instructions: 'house rules' } });
        } else if (m.method === 'tools/list') {
          send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] } });
        } else if (m.method === 'tools/call') {
          send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'calling' } });
          send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `echo:${m.params.arguments.text}` }] } });
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return { socketPath, connections, close: () => server.close() };
}

/** Start a bridge and talk to it like Claude does. */
function bridge(runner: Runner, command: string, cache = path.join(dir, 'cache')) {
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', BRIDGE], {
    env: { ...process.env, SANDBOX_SOCKET: runner.socketPath, MCP_BRIDGE_GROUP: 'group_1', MCP_BRIDGE_UID: '20001', MCP_BRIDGE_COMMAND: command, MCP_BRIDGE_CACHE: cache },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  const received: any[] = [];
  const waiters: Array<() => void> = [];
  child.stdout!.on('data', (chunk) => {
    buffer += chunk;
    let i: number;
    while ((i = buffer.indexOf('\n')) >= 0) {
      received.push(JSON.parse(buffer.slice(0, i)));
      buffer = buffer.slice(i + 1);
      waiters.splice(0).forEach((w) => w());
    }
  });
  const send = (m: unknown) => child.stdin!.write(JSON.stringify(m) + '\n');
  const reply = async (id: number) => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const found = received.find((m) => m.id === id);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`no reply to ${id}; got ${JSON.stringify(received)}`);
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 200);
      });
    }
  };
  const handshake = async () => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '9' } } });
    const init = await reply(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    return { init, tools: await reply(2) };
  };
  const stop = () => new Promise<void>((resolve) => {
    child.on('exit', () => resolve());
    child.stdin!.end();
    setTimeout(() => child.kill(), 3000).unref();
  });
  return { send, reply, handshake, received, stop };
}

test('the first run starts the server at once and saves its handshake and tool list', async () => {
  const runner = await fakeRunner();
  const b = bridge(runner, 'fake-server --one');
  const { init, tools } = await b.handshake();
  assert.equal(init.result.serverInfo.name, 'fake');
  assert.equal(init.result.instructions, 'house rules', 'injected rules come through');
  assert.deepEqual(tools.result.tools.map((t: any) => t.name), ['echo']);
  assert.equal(runner.connections.length, 1, 'no copy yet: started right away');
  assert.equal(runner.connections[0].initParams?.clientInfo.name, 'claude-code', "Claude's own initialize goes to the server");
  await b.stop();
  runner.close();
  const copies = fs.readdirSync(path.join(dir, 'cache'));
  assert.equal(copies.length, 1);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'cache', copies[0]), 'utf8'), /fake-server/, 'the copy is named by a hash, without the command');
});

test('later runs answer the handshake from the copy and start the server only on the first tool call', async () => {
  const runner = await fakeRunner();
  const b = bridge(runner, 'fake-server --one');
  const { init, tools } = await b.handshake();
  assert.equal(init.result.instructions, 'house rules');
  assert.deepEqual(tools.result.tools.map((t: any) => t.name), ['echo']);
  b.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
  assert.deepEqual((await b.reply(3)).result, {});
  assert.equal(runner.connections.length, 0, 'handshake, tool list and ping: no server started');

  b.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } });
  const call = await b.reply(4);
  assert.equal(call.result.content[0].text, 'echo:hi');
  assert.equal(runner.connections.length, 1, 'started once, for the call');
  assert.equal(runner.connections[0].initParams?.clientInfo.name, 'claude-code');
  assert.deepEqual(runner.connections[0].methods.slice(0, 4), ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
  assert.ok(b.received.some((m) => m.method === 'notifications/message'), "the server's own notifications reach Claude");

  b.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'echo', arguments: { text: 'again' } } });
  assert.equal((await b.reply(5)).result.content[0].text, 'echo:again');
  assert.equal(runner.connections.length, 1, 'later calls reuse the running server');
  await b.stop();
  runner.close();
});

test("Claude's startup questions about prompts and resources a server does not offer never start it", async () => {
  const runner = await fakeRunner();
  const b = bridge(runner, 'fake-server --one');
  // Claude (Claude Code 2.1.332) asks server/discover before initialize.
  b.send({ jsonrpc: '2.0', id: 0, method: 'server/discover', params: {} });
  assert.equal((await b.reply(0)).error.code, -32601, 'answered like a server without discovery');
  await b.handshake();
  b.send({ jsonrpc: '2.0', id: 11, method: 'prompts/list', params: {} });
  b.send({ jsonrpc: '2.0', id: 12, method: 'resources/list', params: {} });
  b.send({ jsonrpc: '2.0', id: 13, method: 'resources/templates/list', params: {} });
  for (const id of [11, 12, 13]) assert.equal((await b.reply(id)).error.code, -32601, 'answered as a server without them would');
  assert.equal(runner.connections.length, 0, 'still no server started');
  await b.stop();
  runner.close();
});

test('a different command, or a copy older than a day, starts the server at once again', async () => {
  const runner = await fakeRunner();
  const changed = bridge(runner, 'fake-server --two');
  await changed.handshake();
  assert.equal(runner.connections.length, 1, 'another command has no copy');
  await changed.stop();

  const file = path.join(dir, 'cache', fs.readdirSync(path.join(dir, 'cache')).find((f) => {
    const copy = JSON.parse(fs.readFileSync(path.join(dir, 'cache', f), 'utf8'));
    return copy.savedAt && copy.lists;
  })!);
  for (const f of fs.readdirSync(path.join(dir, 'cache'))) {
    const p = path.join(dir, 'cache', f);
    const copy = JSON.parse(fs.readFileSync(p, 'utf8'));
    copy.savedAt = new Date(Date.now() - 25 * 3600_000).toISOString();
    fs.writeFileSync(p, JSON.stringify(copy));
  }
  assert.ok(file);
  const stale = bridge(runner, 'fake-server --one');
  await stale.handshake();
  assert.equal(runner.connections.length, 2, 'a stale copy is refreshed by starting the server');
  await stale.stop();
  runner.close();
});

test('a server that cannot start turns the tool call into a clear error', async () => {
  const good = await fakeRunner();
  const first = bridge(good, 'fake-server --three');
  await first.handshake();
  await first.stop();
  good.close();

  const failing = await fakeRunner('fail');
  const b = bridge(failing, 'fake-server --three');
  await b.handshake(); // from the copy: works without the server
  b.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'echo', arguments: { text: 'x' } } });
  const reply = await b.reply(7);
  assert.match(reply.error.message, /did not start: boom: no such command/);
  await b.stop();
  failing.close();
});

test('without a cache folder the bridge behaves as before: the server starts at once', async () => {
  const runner = await fakeRunner();
  const b = bridge(runner, 'fake-server --four', '');
  await b.handshake();
  assert.equal(runner.connections.length, 1);
  await b.stop();
  runner.close();
});
