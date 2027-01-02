import { CombineWaitClients } from './lib/combine-mcp.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { recordDataDirPointer, resolveDataDir } from './lib/config.mjs';
import { DaemonClient } from './lib/daemon-client.mjs';
import { APP_URI, APP_MIME_TYPE, TOOLS, callTool } from './lib/mcp-tools.mjs';

const dataDir = resolveDataDir(process.argv.slice(2));
await recordDataDirPointer(dataDir);
const daemon = new DaemonClient({
  dataDir,
  daemonScriptPath: fileURLToPath(new URL('./daemon.mjs', import.meta.url)),
});

const waits = new CombineWaitClients();
const resource = {
  uri: APP_URI,
  name: 'AgentMux Dashboard',
  description: 'Monitor project sessions and Multiplexers (Swarm, Delegate, Review, Combine)',
  mimeType: APP_MIME_TYPE,
  _meta: { ui: { prefersBorder: false } },
};

function rpcError(code, message) {
  return { error: { code, message } };
}

async function dispatch(method, params, id) {
  switch (method) {
    case 'initialize':
      return { result: {
        protocolVersion: /^\d{4}-\d{2}-\d{2}$/.test(params.protocolVersion) ? params.protocolVersion : '2024-11-05',
        serverInfo: { name: 'agent-mux', version: '0.1.0' },
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
          experimental: { 'io.modelcontextprotocol/ui': {} },
        },
      } };
    case 'notifications/initialized':
    case 'ping':
      return { result: {} };
    case 'tools/list':
      return { result: { tools: TOOLS } };
    case 'tools/call':
      if (typeof params.name !== 'string') return rpcError(-32602, 'Tool name required');
      if (params.name === 'combine_wait') {
        return { result: await waits.run(id, daemon, client => callTool(client, params.name, params.arguments)) };
      }
      return { result: await callTool(daemon, params.name, params.arguments) };
    case 'resources/list':
      return { result: { resources: [resource] } };
    case 'resources/read': {
      if (params.uri !== APP_URI) return rpcError(-32002, 'Resource not found');
      const path = process.env.AGENT_MUX_APP_HTML || new URL('../ui/board.html', import.meta.url);
      const text = await readFile(path, 'utf8');
      const { uri, mimeType, _meta } = resource;
      return { result: { contents: [{ uri, mimeType, text, _meta }] } };
    }
    default:
      return rpcError(-32601, 'Method not found');
  }
}

function send(id, response, framed) {
  const body = JSON.stringify({ jsonrpc: '2.0', id, ...response });
  process.stdout.write(framed ? `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}` : body + '\n');
}

async function receive(bytes, framed) {
  let message;
  try {
    message = JSON.parse(bytes.toString('utf8'));
  } catch {
    return send(null, rpcError(-32700, 'Parse error'), framed);
  }
  if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return send(null, rpcError(-32600, 'Invalid request'), framed);
  }
  const { id, method, params = {} } = message;
  // All supported notifications (including notifications/initialized) are one-way.
  if (id === undefined) {
    if (method === 'notifications/cancelled') waits.cancel(params?.requestId);
    return;
  }
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return send(id, rpcError(-32602, 'Invalid params'), framed);
  }
  try {
    send(id, await dispatch(method, params, id), framed);
  } catch (error) {
    console.error('MCP request failed:', error);
    send(id, rpcError(-32603, error.message || 'Internal error'), framed);
  }
}

// Keep framing local to each request, including when replies complete out of order.
// Count bytes before decoding UTF-8 so split multibyte characters survive either transport.
let pending = Buffer.alloc(0);
let headers = [];
let bodyLength;
process.stdin.on('data', chunk => {
  pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
  while (pending.length) {
    if (bodyLength !== undefined) {
      if (pending.length < bodyLength) return;
      void receive(pending.subarray(0, bodyLength), true);
      pending = pending.subarray(bodyLength);
      bodyLength = undefined;
      continue;
    }
    const end = pending.indexOf(10);
    if (end < 0) return;
    const line = pending.subarray(0, end);
    pending = pending.subarray(end + 1);
    const value = line.toString('utf8').trim();
    if (value && (headers.length || /^content-(length|type):/i.test(value))) {
      headers.push(value);
    } else if (headers.length) {
      const length = headers.find(h => /^content-length:\s*\d+$/i.test(h));
      headers = [];
      const size = Number(length?.split(':')[1]);
      if (!Number.isSafeInteger(size) || size <= 0) send(null, rpcError(-32700, 'Invalid Content-Length'), true);
      else bodyLength = size;
    } else if (value) {
      void receive(line, false);
    }
  }
});
process.stdin.on('end', () => {
  waits.close();
  if (bodyLength !== undefined || headers.length) send(null, rpcError(-32700, 'Incomplete frame'), true);
  else if (pending.toString('utf8').trim()) void receive(pending, false);
});
