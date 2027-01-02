import { startDashboard, type Host, type Snapshot } from './app';
import type { Session } from './session-panel';
import type { Swarm, Combine } from './run-view';

// The same HTML runs at a private loopback URL or in a sandboxed MCP App.
// A frame uses only the host bridge. The private URL never becomes a browser location.
const app = window.parent && window.parent !== window ? appConnection(window.parent) : null;
let events: Parameters<Host['connect']>[0];
function route(hash: string) {
  const params = new URLSearchParams(hash);
  const id = params.get('combine') ? 'combine:' + params.get('combine') : params.get('swarm') || '';
  events.route(id || hash === 'multiplexers' || hash === 'runs' || hash === 'swarms' ? 'multiplexers' : 'projects', id);
}

function beginPolling() {
  route(app ? appRoute : location.hash.slice(1));
  events.ready();
}
let appRoute = '';

function appConnection(host: Window) {
  const pendingCalls = new Map();
  let sequence = 0, initialized = false, closed = false;
  let origin: string | undefined, token: string | undefined, linkTimer: number;

  function send(message: object) {
    const target = /^https?:\/\//.test(origin || '') ? origin! : '*';
    host.postMessage({ jsonrpc: '2.0', ...message }, target);
  }

  function rpc(method: string, params: object): Promise<any> {
    return new Promise((resolve, reject) => {
      if (closed) throw new Error('Dashboard closed.');
      const id = ++sequence;
      const timer = setTimeout(() => {
        pendingCalls.delete(id);
        reject(new Error('The dashboard host timed out. Try Refresh.'));
      }, 20000);
      pendingCalls.set(id, { resolve, reject, timer });
      try { send({ id, method, params }); }
      catch (error) { clearTimeout(timer); pendingCalls.delete(id); reject(error); }
    });
  }

  function unpack(result: any) {
    const text = result?.content?.[0]?.text;
    if (result?.isError) throw new Error(result.structuredContent?.error || text || 'Dashboard request failed.');
    if (result?.structuredContent) return result.structuredContent;
    try { return JSON.parse(text); }
    catch { throw new Error('The host returned an invalid dashboard result.'); }
  }

  function theme(context?: { theme?: string }) {
    if (context?.theme === 'light' || context?.theme === 'dark') document.documentElement.style.colorScheme = context.theme;
  }

  function acceptLink(params: any) {
    // Bind this frame once. Other tool notifications must not change its scope.
    if (token) return;
    let data;
    try { data = unpack(params); } catch (error) {
      if (params?.isError) events.error(error);
      return;
    }
    const match = /^http:\/\/127\.0\.0\.1:\d{1,5}\/([a-f0-9]{48})\/(?:#(swarm=[^#]*|combine=[^#]*))?$/.exec(data?.url);
    if (!match) return;
    token = match[1];
    appRoute = match[2] || '';
    clearTimeout(linkTimer);
    if (initialized) beginPolling();
  }

  function receive(event: MessageEvent) {
    const msg = event.data;
    if (closed || event.source !== host || (origin !== undefined && event.origin !== origin) || msg?.jsonrpc !== '2.0') return;
    if (msg.method === 'ui/notifications/tool-result') return acceptLink(msg.params);
    if (msg.method === 'ui/notifications/host-context-changed') return theme(msg.params);
    if (msg.method === 'ui/resource-teardown' && msg.id != null) {
      send({ id: msg.id, result: {} });
      closed = true;
      token = undefined;
      clearTimeout(linkTimer);
      events.close();
      window.removeEventListener('message', receive);
      for (const call of pendingCalls.values()) {
        clearTimeout(call.timer);
        call.reject(new Error('Dashboard closed.'));
      }
      pendingCalls.clear();
      return;
    }
    if (msg.method === 'ping' && msg.id != null) return send({ id: msg.id, result: {} });
    if (msg.method || !pendingCalls.has(msg.id) || (!msg.error && !Object.hasOwn(msg, 'result'))) return;
    origin ??= event.origin;
    const call = pendingCalls.get(msg.id);
    pendingCalls.delete(msg.id);
    clearTimeout(call.timer);
    if (msg.error) call.reject(new Error(msg.error.message || 'Dashboard request failed.'));
    else call.resolve(msg.result);
  }

  window.addEventListener('message', receive);
  return {
    get ready() { return initialized && Boolean(token) && !closed; },
    async connect() {
      if (closed) return;
      try {
        const info = await rpc('ui/initialize', {
          appInfo: { name: 'agent-mux', version: '0.2.0' },
          appCapabilities: { availableDisplayModes: ['fullscreen'] },
          protocolVersion: '2026-01-26',
        });
        if (closed) return;
        theme(info?.hostContext);
        send({ method: 'ui/notifications/initialized', params: {} });
        initialized = true;
        if (token) beginPolling();
        else linkTimer = window.setTimeout(() => events.error(new Error('No dashboard link received. Try Refresh.')), 20000);
      } catch (error) { if (!closed) events.error(error); }
    },
    async call(action: string, args?: object) {
      if (!this.ready) throw new Error('Dashboard is disconnected.');
      if (action === 'settings') return unpack(await rpc('tools/call', { name: 'ui_settings', arguments: { token, args } }));
      return unpack(await rpc('tools/call', { name: 'ui_board', arguments: { token, action, ...(args && { args }) } }));
    },
  };
}

async function request(path: string, body?: { name: string; arguments: object }) {
  if (app) return app.call(body?.name || 'snapshot', body?.arguments);
  const response = await fetch('api/' + path, {
    cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20000),
    // Keep the POST Origin header for the server's check, without sending the private link.
    mode: 'same-origin', referrerPolicy: 'origin',
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (response.status === 403) throw new Error('This private link has expired. Open a new dashboard from Codex.');
  const data = await response.json();
  // A failed turn can still have a usable diff, logs or a partial reply.
  if (!response.ok || (data.error && !data.threadId)) throw new Error(data.error || 'Request failed (' + response.status + ')');
  return data;
}
const tool = (name: string, args: object) => request('tool', { name, arguments: args });

// The scoped Codex URL already determines which sessions can be read. Never
// pass browser-supplied routing information as a conversation or capability.
type Row = Session & {
  startedAt?: string; endedAt?: string; updatedAt?: string; error?: string; watchError?: string;
};
function session(row: Row): Session {
  return { ...row, workspace: row.workspace || row.projectWorkspace || 'Other sessions',
    source: 'worker', readOnly: true, control: undefined, usage: undefined,
    runStartedAt: row.startedAt, runEndedAt: row.endedAt, lastActivity: row.updatedAt,
    issue: row.error || row.watchError };
}

async function snapshot(args: Record<string, unknown>): Promise<Snapshot> {
  const projects = args.dashboardView === 'projects';
  const selection = args.combineId ? { combineId: args.combineId }
    : args.swarmId ? { selectedSwarmId: args.swarmId } : undefined;
  const data: { sessions: Row[]; swarms: Swarm[]; combines?: Combine[]; combine?: Combine } =
    await (selection ? tool('snapshot', selection) : request('snapshot'));
  const { swarms, combines, combine } = data;
  const swarm = projects || !args.swarmId ? undefined : swarms.find(s => s.swarmId === args.swarmId);
  return { dashboardView: projects ? 'projects' : 'swarms', swarms, combines, combine, swarm,
    workers: swarm?.workers, managedSessions: data.sessions
      .filter(s => projects || (swarm && s.swarmId === swarm.swarmId)).map(session) };
}

startDashboard({
  hostKind: 'codex',
  async connect(handlers) {
    events = handlers;
    if (app) await app.connect();
    else {
      window.onhashchange = () => route(location.hash.slice(1));
      beginPolling();
    }
  },
  navigate(panel, id) {
    const hash = panel === 'projects' ? 'projects' : id.startsWith('combine:') ? 'combine=' + encodeURIComponent(id.slice(8))
      : id ? 'swarm=' + encodeURIComponent(id) : 'multiplexers';
    if (app) route(hash);
    else location.hash = hash;
  },
  async call(name, args) {
    if (name === 'ui_snapshot') return snapshot(args);
    if (name === 'ui_settings') return tool('settings', args);
    if (name === 'ui_session' && args.action === 'history') {
      const { threadId, cursor } = args;
      return tool('session_history', { threadId, ...(typeof cursor === 'string' && { cursor }) });
    }
    if (name === 'ui_worker_detail') {
      return tool('worker_result', { swarmId: args.swarmId, name: args.name, includeDiff: true, logTailLines: args.tailLines });
    }
    throw new Error('Unsupported dashboard operation.');
  },
});
