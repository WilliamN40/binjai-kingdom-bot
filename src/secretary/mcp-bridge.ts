/**
 * stdio MCP bridge: Claude starts this as an MCP server; it relays JSON-RPC to a server running
 * inside the group's sandbox, through the runner's stream mode.
 *
 * Lazy start. Every answer and background job starts one bridge per group MCP server, but most
 * runs use none or one of them, and each real server is a process (often a Node runtime) in the
 * group's machine. So the bridge keeps a copy of each server's handshake and lists (initialize,
 * tools/list, and prompts/resources lists when it has them) and answers those itself; the real
 * server starts only when the run sends something the copy cannot answer, such as a tool call.
 * The first run of a server, a changed command or a copy older than a day starts it at once and
 * refreshes the copy. Each run still gets its own server, so runs never share server state.
 *
 * Deliberately small and standalone: it imports nothing from the bot (no config, no secrets) and
 * gets everything from its environment: SANDBOX_SOCKET, MCP_BRIDGE_GROUP, MCP_BRIDGE_UID,
 * MCP_BRIDGE_COMMAND, MCP_BRIDGE_SECRETS (path of the bot's secrets file), MCP_BRIDGE_CHAT (the
 * group's chat id) and MCP_BRIDGE_CACHE (folder for the copies; without it the server always
 * starts at once).
 *
 * The group's secrets are read from the file here rather than handed over in the environment:
 * the environment comes from the MCP config, which Claude receives on its command line, and a
 * command line is visible to every user on the host.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as readline from 'readline';

const socketPath = process.env.SANDBOX_SOCKET ?? '';
const group = process.env.MCP_BRIDGE_GROUP ?? '';
const uid = Number(process.env.MCP_BRIDGE_UID);
const command = process.env.MCP_BRIDGE_COMMAND ?? '';
const cacheDir = process.env.MCP_BRIDGE_CACHE ?? '';

/** How long a copy of a server's lists is trusted before the server is started to refresh it. */
const CACHE_MAX_AGE_MS = 24 * 3600_000;
/** Ids of the bridge's own requests to the server; Claude's ids are numbers. */
const ID = { init: '__bridge_initialize__', tools: '__bridge_tools__', prompts: '__bridge_prompts__', resources: '__bridge_resources__', templates: '__bridge_templates__' };

type Id = string | number | null;
interface Message {
  jsonrpc?: '2.0';
  id?: Id;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}
interface Copy {
  savedAt: string;
  protocolVersion: unknown;
  initialize: Record<string, unknown>;
  lists: Record<string, Record<string, unknown>>;
}

/** The group's secrets as NAME -> value; nothing if the file or the group's entry is missing. */
function groupSecrets(file: string, chat: string): Record<string, string> {
  if (!file || !chat) return {};
  try {
    const all = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Record<string, { value?: unknown }>>;
    const env: Record<string, string> = {};
    for (const [name, secret] of Object.entries(all[chat] ?? {})) {
      if (typeof secret?.value === 'string') env[name] = secret.value;
    }
    return env;
  } catch {
    return {};
  }
}

if (!socketPath || !group || !Number.isInteger(uid) || !command) {
  process.stderr.write('mcp-bridge: missing configuration\n');
  process.exit(1);
}

const out = (message: Message): void => {
  process.stdout.write(JSON.stringify(message) + '\n');
};
const fail = (id: Id | undefined, text: string) => {
  if (id !== undefined) out({ jsonrpc: '2.0', id, error: { code: -32000, message: text } });
};

// ── The copy of the server's handshake and lists ────────────────────────────────────────────

const copyFile = cacheDir ? path.join(cacheDir, `${crypto.createHash('sha256').update(command).digest('hex').slice(0, 24)}.json`) : '';

function readCopy(protocolVersion: unknown): Copy | undefined {
  if (!copyFile) return undefined;
  try {
    const copy = JSON.parse(fs.readFileSync(copyFile, 'utf8')) as Copy;
    if (copy.protocolVersion !== protocolVersion) return undefined;
    if (!(Date.now() - Date.parse(copy.savedAt) < CACHE_MAX_AGE_MS)) return undefined;
    if (!copy.initialize || !copy.lists?.['tools/list']) return undefined;
    return copy;
  } catch {
    return undefined;
  }
}

function writeCopy(copy: Copy): void {
  if (!copyFile) return;
  try {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const tmp = `${copyFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(copy), { mode: 0o600 });
    fs.renameSync(tmp, copyFile);
  } catch (error) {
    process.stderr.write(`mcp-bridge: could not save the server's lists: ${(error as Error).message}\n`);
  }
}

// ── The real server, through the runner ────────────────────────────────────────────────────

let socket: net.Socket | null = null;
let serverReady: Promise<Record<string, unknown>> | null = null;
let live = false;

/**
 * Start the real server, do the handshake with Claude's own initialize parameters, fetch its
 * lists for the copy, and resolve with its initialize result. After that, messages go straight
 * through in both directions.
 */
function startServer(initParams: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (serverReady) return serverReady;
  serverReady = new Promise((resolve, reject) => {
    const s = net.createConnection(socketPath);
    socket = s;
    let buffer = '';
    let warmingUp = true;
    let initResult: Record<string, unknown> = {};
    const lists: Record<string, Record<string, unknown>> = {};
    const waitingFor = new Map<string, string>(); // bridge request id -> list method

    const send = (message: Message) => s.write(JSON.stringify(message) + '\n');
    const finishWarmUp = () => {
      if (waitingFor.size) return;
      warmingUp = false;
      live = true;
      // A copy is matched on the protocol version Claude asked for, so only keep one when that is known.
      if (typeof initParams.protocolVersion === 'string') {
        writeCopy({ savedAt: new Date().toISOString(), protocolVersion: initParams.protocolVersion, initialize: initResult, lists });
      }
      resolve(initResult);
    };

    s.on('connect', () => {
      const env = groupSecrets(process.env.MCP_BRIDGE_SECRETS ?? '', process.env.MCP_BRIDGE_CHAT ?? '');
      s.write(JSON.stringify({ group, uid, command, env, stream: true }) + '\n');
      send({ jsonrpc: '2.0', id: ID.init, method: 'initialize', params: initParams });
    });

    s.on('data', (chunk) => {
      if (!warmingUp) return process.stdout.write(chunk);
      buffer += chunk.toString('utf8');
      let newline: number;
      while (warmingUp && (newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let message: Message & { ok?: boolean };
        try {
          message = JSON.parse(line);
        } catch {
          continue; // not JSON-RPC: nothing to relay during the handshake
        }
        if (message.ok === false) return reject(new Error(String((message as { error?: unknown }).error ?? 'the sandbox refused to start it')));
        if (message.id === ID.init) {
          if (message.error || !message.result) return reject(new Error(message.error?.message ?? 'no answer to initialize'));
          initResult = message.result;
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          const capabilities = (initResult.capabilities ?? {}) as Record<string, unknown>;
          const ask = (id: string, method: string) => {
            waitingFor.set(id, method);
            send({ jsonrpc: '2.0', id, method, params: {} });
          };
          ask(ID.tools, 'tools/list');
          if (capabilities.prompts) ask(ID.prompts, 'prompts/list');
          if (capabilities.resources) {
            ask(ID.resources, 'resources/list');
            ask(ID.templates, 'resources/templates/list');
          }
          continue;
        }
        const method = typeof message.id === 'string' ? waitingFor.get(message.id) : undefined;
        if (method) {
          waitingFor.delete(message.id as string);
          // A paged list is not copied: the next run then simply starts the server at once.
          if (message.result && !message.result.nextCursor) lists[method] = message.result;
          if (!waitingFor.size) finishWarmUp();
          continue;
        }
        out(message); // anything else the server says early (a log notification)
      }
      if (!warmingUp && buffer) {
        process.stdout.write(buffer);
        buffer = '';
      }
    });

    s.on('error', (error) => {
      if (warmingUp) return reject(error);
      process.stderr.write(`mcp-bridge: ${error.message}\n`);
      process.exit(1);
    });
    s.on('close', () => {
      if (warmingUp) return reject(new Error('the server stopped during its handshake'));
      process.exit(0);
    });
  });
  serverReady.catch(() => {
    serverReady = null; // a later call may try again
    socket?.destroy();
    socket = null;
  });
  return serverReady;
}

// ── Claude's side ──────────────────────────────────────────────────────────────────────────

let initParams: Record<string, unknown> | null = null;
let copy: Copy | undefined;
let chain = Promise.resolve();

/** Methods answered from the copy while the server is not running. */
const FROM_COPY = new Set(['tools/list', 'prompts/list', 'resources/list', 'resources/templates/list']);

/** True when the server's own handshake says it does not offer what this method needs. */
function notOffered(copy: Copy, method: string): boolean {
  const capabilities = (copy.initialize.capabilities ?? {}) as Record<string, unknown>;
  if (method.startsWith('prompts/')) return !capabilities.prompts;
  if (method.startsWith('resources/')) return !capabilities.resources;
  if (method === 'completion/complete') return !capabilities.completions;
  return false;
}

async function handle(line: string): Promise<void> {
  if (live) {
    socket!.write(line + '\n');
    return;
  }
  let message: Message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method } = message;

  if (method === 'initialize') {
    initParams = message.params ?? {};
    copy = readCopy(initParams.protocolVersion);
    if (copy) return out({ jsonrpc: '2.0', id, result: copy.initialize });
    try {
      return out({ jsonrpc: '2.0', id, result: await startServer(initParams) });
    } catch (error) {
      return fail(id, `The MCP server did not start: ${(error as Error).message}`);
    }
  }
  // Before initialize there is no session yet: newer clients probe first (Claude sends
  // server/discover). Answer as a server without that feature would, instead of starting one.
  if (!initParams) {
    if (id !== undefined) out({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    return;
  }
  if (method === 'notifications/initialized') return; // the bridge does its own when it starts the server
  if (method === 'ping') return out({ jsonrpc: '2.0', id, result: {} });
  if (method === 'logging/setLevel') return out({ jsonrpc: '2.0', id, result: {} });
  if (method && FROM_COPY.has(method) && copy?.lists[method] && !message.params?.cursor) {
    return out({ jsonrpc: '2.0', id, result: copy.lists[method] });
  }
  // Claude asks every server for its prompts and resources at startup, offered or not. When the
  // copy shows the server does not offer them, answer as a server would rather than start it.
  if (method && copy && notOffered(copy, method)) {
    return out({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
  if (id === undefined && method?.startsWith('notifications/')) return; // e.g. a cancellation of nothing

  // Anything else needs the real server: start it, then pass this message on.
  try {
    await startServer(initParams ?? { protocolVersion: copy?.protocolVersion, capabilities: {}, clientInfo: { name: 'mcp-bridge', version: '1' } });
    socket!.write(line + '\n');
  } catch (error) {
    fail(id, `The MCP server did not start: ${(error as Error).message}`);
  }
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  if (!line.trim()) return;
  // In order: a tool call that starts the server must not overtake the messages before it.
  chain = chain.then(() => handle(line));
});
input.on('close', () => {
  chain.then(() => {
    if (socket) socket.end();
    else process.exit(0);
  });
});
