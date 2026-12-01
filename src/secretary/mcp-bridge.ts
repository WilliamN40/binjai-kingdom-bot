/**
 * stdio MCP bridge: Claude starts this as an MCP server; it relays bytes to a
 * server running inside the group's sandbox, through the runner's stream mode.
 *
 * Deliberately tiny and standalone: it imports nothing from the bot (no config,
 * no secrets), gets everything it needs from its environment, and only copies
 * stdin to the socket and the socket to stdout.
 *
 * Environment: SANDBOX_SOCKET, MCP_BRIDGE_GROUP, MCP_BRIDGE_UID, MCP_BRIDGE_COMMAND,
 * MCP_BRIDGE_SECRETS (path of the bot's secrets file) and MCP_BRIDGE_CHAT (the group's chat id).
 *
 * The group's secrets are read from the file here rather than handed over in the environment:
 * the environment comes from the MCP config, which Claude receives on its command line, and a
 * command line is visible to every user on the host.
 */

import * as fs from 'fs';
import * as net from 'net';

const socketPath = process.env.SANDBOX_SOCKET ?? '';
const group = process.env.MCP_BRIDGE_GROUP ?? '';
const uid = Number(process.env.MCP_BRIDGE_UID);
const command = process.env.MCP_BRIDGE_COMMAND ?? '';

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

const env = groupSecrets(process.env.MCP_BRIDGE_SECRETS ?? '', process.env.MCP_BRIDGE_CHAT ?? '');

if (!socketPath || !group || !Number.isInteger(uid) || !command) {
  process.stderr.write('mcp-bridge: missing configuration\n');
  process.exit(1);
}

const socket = net.createConnection(socketPath);
socket.on('connect', () => {
  socket.write(JSON.stringify({ group, uid, command, env, stream: true }) + '\n');
  process.stdin.pipe(socket);
});
socket.pipe(process.stdout);
socket.on('error', (error) => {
  process.stderr.write(`mcp-bridge: ${error.message}\n`);
  process.exit(1);
});
socket.on('close', () => process.exit(0));
process.stdin.on('end', () => socket.end());
