import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { validateTool } from './mcp-tools.mjs';

// Scope each local link to the sessions it can display. No state or token
// appears in external requests. Only the coordinator can post via this link.
export class Dashboard {
  constructor(controller) {
    this.controller = controller;
    this.links = new Map();
    this.lastActivity = 0;
    this.server = http.createServer((req, res) => this.handle(req, res).catch(error => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }));
  }

  async open({ hostConversationId, swarmId, threadId }) {
    if ([hostConversationId, swarmId, threadId].includes('')) throw new Error('Board IDs must not be empty.');
    if (threadId) {
      if (swarmId) throw new Error('Choose a team or a single session.');
      this.controller.session({ threadId, hostConversationId });
    }
    if (swarmId) {
      const swarm = this.controller.swarm(swarmId);
      if (hostConversationId && hostConversationId !== swarm.hostConversationId) throw new Error('Swarm belongs to another conversation.');
      hostConversationId = swarm.hostConversationId;
    }
    if (!this.ready) {
      this.ready = new Promise((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(0, '127.0.0.1', resolve);
      });
    }
    await this.ready;
    const key = randomBytes(24).toString('hex');
    this.links.set(key, { hostConversationId, threadId, swarmId: hostConversationId ? undefined : swarmId });
    if (this.links.size > 128) this.links.delete(this.links.keys().next().value);
    this.origin = 'http://127.0.0.1:' + this.server.address().port;
    return { url: this.origin + '/' + key + '/' + (swarmId ? '#swarm=' + encodeURIComponent(swarmId) : ''),
      note: 'Private local dashboard. Link holders can read visible sessions and post to their boards. Global links also grant plugin settings access.' };
  }

  // Both the embedded app and the loopback page use this capability check.
  // Derive scope from the issued link, never from arguments supplied by the UI.
  invoke({ token, action, args = {} }, write = false) {
    const scope = this.links.get(token);
    if (!scope) throw new Error('Invalid or expired board link. Open the board again.');
    if (write !== (action === 'board_post')) throw new Error('Unsupported dashboard operation.');
    // Only selection goes through to the snapshot. Its scope always comes from the link.
    if (action === 'snapshot') return this.controller.uiSnapshot(scope, args);
    const snapshot = this.controller.uiSnapshot(scope);
    const method = validateTool(action, args);
    if (['board_post', 'board_read', 'worker_result'].includes(action)) {
      if (!snapshot.swarms.some(s => s.swarmId === args.swarmId)) throw new Error('Unknown swarm.');
    } else if (['session_result', 'session_history'].includes(action)) {
      if (!snapshot.sessions.some(s => s.threadId === args.threadId)) throw new Error('Unknown session.');
    } else throw new Error('Unsupported dashboard operation.');
    return this.controller[method](args);
  }

  async settings(token, args, browser = false) {
    const scope = this.links.get(token);
    if (!scope) throw new Error('Invalid or expired board link. Open the board again.');
    // A shared conversation URL must not grant control of other projects.
    if (browser && Object.values(scope).some(Boolean)) {
      throw new Error('Open the global board without conversation or session filters to change plugin settings.');
    }
    if (args?.action === 'read') await this.controller.catalog.refreshAll({ force: args.refresh === true });
    return this.controller.settings.ui(args);
  }

  async handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const [, token, route] = req.url.match(/^\/([a-f0-9]{48})\/(.*)$/) || [];
    if (!this.links.has(token) || 'http://' + req.headers.host !== this.origin ||
        (req.headers.origin && req.headers.origin !== this.origin)) {
      res.writeHead(403).end();
      return;
    }
    if (route === '' && req.method === 'GET') {
      const html = await readFile(new URL('../../ui/board.html', import.meta.url));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
      return;
    }
    let result;
    if (route === 'api/snapshot' && req.method === 'GET') {
      result = this.invoke({ token, action: 'snapshot' });
    } else if (route === 'api/tool' && req.method === 'POST' && req.headers.origin === this.origin &&
        req.headers['content-type']?.split(';')[0] === 'application/json') {
      let body = '';
      req.setEncoding('utf8');
      for await (const part of req) {
        body += part;
        if (body.length > 65536) throw new Error('Request is too large.');
      }
      const { name: action, arguments: args } = JSON.parse(body);
      result = action === 'settings' ? await this.settings(token, args, true)
        : await this.invoke({ token, action, args }, action === 'board_post');
    } else {
      res.writeHead(404).end();
      return;
    }
    this.lastActivity = Date.now();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  }

  close() { this.server.close(); }
}
