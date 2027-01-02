import { CombineWaitClients } from './lib/combine-mcp.mjs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { DaemonClient } from './lib/daemon-client.mjs';
import { BOARD_MIME, BOARD_URI, TOOLS, WORKER_TOOLS, callTool } from './lib/mcp-tools.mjs';

const scoped = process.argv.includes('--worker');
const token = scoped && process.env.AGENT_MUX_WORKER_TOKEN;
if (scoped && !token) throw new Error('Missing worker token.');
const daemon = new DaemonClient();
const waits = new CombineWaitClients();
const board = { uri: BOARD_URI, name: 'AgentMux Dashboard', mimeType: BOARD_MIME };
let supportsApps = false;

async function dispatch({ id, method, params = {} }) {
  switch (method) {
    case 'initialize': {
      const caps = params.capabilities;
      const ui = caps?.extensions?.['io.modelcontextprotocol/ui'] ?? caps?.experimental?.['io.modelcontextprotocol/ui'];
      supportsApps = Boolean(ui?.mimeTypes?.includes(BOARD_MIME));
      return { protocolVersion: params.protocolVersion ?? '2025-06-18',
        serverInfo: { name: scoped ? 'agent_mux_board' : 'agent-mux', version: '0.2.0' },
        capabilities: scoped ? { tools: {} } : { tools: {}, resources: {} } };
    }
    case 'ping': return {};
    case 'tools/list': return { tools: scoped ? WORKER_TOOLS : TOOLS };
    case 'tools/call': {
      const call = client => callTool(client, params.name, params.arguments, token, supportsApps);
      return !scoped && params.name === 'combine_wait' ? waits.run(id, daemon, call) : call(daemon);
    }
    case 'resources/list':
      if (scoped) break;
      return { resources: [board] };
    case 'resources/templates/list':
      if (scoped) break;
      return { resourceTemplates: [] };
    case 'resources/read':
      if (scoped) break;
      if (params.uri !== BOARD_URI) throw Object.assign(new Error('Resource not found'), { code: -32002 });
      return { contents: [{
        uri: board.uri, mimeType: board.mimeType,
        text: await readFile(new URL('../ui/board.html', import.meta.url), 'utf8'),
        _meta: {
          ui: { prefersBorder: false },
          'openai/ui': { availableDisplayModes: ['fullscreen'], preferredDisplayMode: 'fullscreen' },
        },
      }] };
  }
  throw Object.assign(new Error('Unknown method'), { code: -32601 });
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('close', () => waits.close());
input.on('line', async line => {
  const reply = { jsonrpc: '2.0', id: null };
  try {
    const request = JSON.parse(line);
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      throw Object.assign(new Error('Invalid request'), { code: -32600 });
    }
    if (request.id === undefined) {
      if (request.method === 'notifications/cancelled') waits.cancel(request.params?.requestId);
      return;
    }
    reply.id = request.id;
    reply.result = await dispatch(request);
  } catch (error) {
    reply.error = { code: error.code ?? (error instanceof SyntaxError ? -32700 : -32603), message: error.message };
  }
  process.stdout.write(JSON.stringify(reply) + '\n');
});
