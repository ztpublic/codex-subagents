import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { SwarmController } from '../scripts/lib/controller.mjs';

const html = readFileSync(new URL('../ui/board.html', import.meta.url), 'utf8');
const script = new vm.Script(html.match(/<script>([\s\S]+?)<\/script>/)[1]);

// Exercise the shipped bundle through DOM events and the real MCP / HTTP
// transports. No access to internal rendering functions or bundler names.
const tick = () => new Promise(resolve => setImmediate(resolve));
function dashboard({ window, ...overrides } = {}) {
  const node = () => ({
    dataset: {}, value: '', innerHTML: '', children: [], classList: { toggle() {} },
    append(...items) { this.children.push(...items); },
    replaceChildren(list) { this.children = list?.children || []; },
    listeners: {}, addEventListener(event, fn) { this.listeners[event] = fn; },
    contains() { return false; }, querySelector: node, querySelectorAll: () => [],
    setAttribute() {}, showModal() { this.open = true; },
  });
  const elements = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => [id, node()]));
  const page = {
    document: { ...node(), getElementById: id => elements.get(id), createDocumentFragment: node,
      createElement: node, documentElement: { style: {} } },
    URLSearchParams, location: { hash: '' }, clearTimeout() {},
    window: { ...node(), getSelection: () => null, setTimeout() {}, setInterval() {}, ...window },
    AbortSignal, fetch: () => new Promise(() => {}), ...overrides,
  };
  script.runInNewContext(page);
  return page;
}

function embedded() {
  const messages = [];
  const timers = new Set();
  const host = { postMessage: (message, target) => messages.push({ ...structuredClone(message), target }) };
  let listener, poll, fetches = 0;
  const page = dashboard({
    window: {
      parent: host,
      addEventListener(name, fn) { if (name === 'message') listener = fn; },
      removeEventListener: () => { listener = null; },
      setTimeout(fn, delay) {
        if (delay <= 2500) poll = fn;
        timers.add(fn);
        return fn;
      },
      clearInterval() {},
    },
    fetch: () => { fetches++; throw new Error('Frame attempted a network request'); },
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); if (fn === poll) poll = null; },
  });
  async function receive(message, source = host, origin = 'https://host.invalid') {
    listener?.({ data: { jsonrpc: '2.0', ...message }, source, origin });
    await tick();
  }
  return { page, messages, receive, timers, get poll() { return poll; }, get fetches() { return fetches; } };
}

test('embedded dashboard routes to a named run and polls only the scoped snapshot', async () => {
  const frame = embedded();
  const { page, receive, messages } = frame;
  const init = messages.shift();
  assert.equal(init.method, 'ui/initialize');
  assert.deepEqual(init.params.appInfo, { name: 'agent-mux', version: '0.2.0' });
  assert.equal(init.params.protocolVersion, '2026-01-26');
  assert.deepEqual(init.params.appCapabilities.availableDisplayModes, ['fullscreen']);
  await receive({ id: init.id, result: {} }, {});
  assert.equal(messages.length, 0);
  await receive({ id: init.id, result: { hostContext: { theme: 'dark' } } });
  assert.equal(page.document.documentElement.style.colorScheme, 'dark');
  assert.equal(messages.shift().method, 'ui/notifications/initialized');
  const token = 'a'.repeat(48);
  const link = url => ({ method: 'ui/notifications/tool-result', params: { structuredContent: { url } } });
  await receive(link('https://other.invalid/' + token + '/'));
  await receive(link('http://127.0.0.1:1234/' + token + '/'), undefined, 'https://other.invalid');
  assert.equal(messages.length, 0);
  await receive(link('http://127.0.0.1:1234/' + token + '/#swarm=selected'));
  const snapshot = messages.shift();
  assert.equal(snapshot.target, 'https://host.invalid');
  assert.equal(snapshot.method, 'tools/call');
  assert.deepEqual(snapshot.params, { name: 'ui_board', arguments: { token, action: 'snapshot', args: { selectedSwarmId: 'selected' } } });
  const swarms = ['first', 'selected'].map(swarmId => ({ swarmId, title: swarmId, workers: [], status: 'active' }));
  await receive({ id: snapshot.id, result: { structuredContent: { sessions: [], swarms } } });
  assert.equal(page.document.getElementById('picker').value, 'selected');
  assert.match(page.document.getElementById('cards').innerHTML, /Waiting for workers/);
  assert.equal(messages.length, 0);
  frame.poll();
  assert.equal(messages.shift().params.arguments.action, 'snapshot');
  await receive({ id: 55, method: 'ui/resource-teardown' });
  assert.deepEqual(messages.shift().result, {});
  assert.equal(frame.poll, null);
  assert.equal(frame.timers.size, 0);
  assert.equal(frame.fetches, 0);
});

test('an embedded initialization timeout allows retry and ignores late replies', async () => {
  const frame = embedded();
  const { page, timers, receive, messages } = frame;
  const first = messages.shift();
  const timeout = [...timers][0];
  timers.delete(timeout);
  timeout();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(page.document.getElementById('connection').textContent, /timed out/);
  page.document.getElementById('refresh-board').onclick();
  const retry = messages.shift();
  assert.notEqual(retry.id, first.id);
  await receive({ id: first.id, result: {} });
  assert.equal(messages.length, 0);
  await receive({ id: retry.id, result: {} });
  assert.equal(messages.shift().method, 'ui/notifications/initialized');
  await receive({ id: 56, method: 'ui/resource-teardown' });
  assert.equal(timers.size, 0);
  assert.equal(frame.fetches, 0);
});

test('single-session links show results and scoped conversation history without accessing the parent run', async () => {
  const frame = embedded();
  const { page, receive, messages } = frame;
  await receive({ id: messages.shift().id, result: {} });
  assert.equal(messages.shift().method, 'ui/notifications/initialized');
  const token = 'b'.repeat(48);
  const text = JSON.stringify({ url: 'http://127.0.0.1:1234/' + token + '/' });
  await receive({ method: 'ui/notifications/tool-result', params: { content: [{ type: 'text', text }] } });
  const session = { threadId: 'thread', name: 'agent', swarmId: 'separate', result: 'Done' };
  await receive({ id: messages.shift().id, result: { structuredContent: { sessions: [session], swarms: [] } } });
  const desktop = page.document.getElementById('desktop');
  assert.match(desktop.innerHTML, /Done/);
  assert.doesNotMatch(desktop.innerHTML, /data-swarm/);
  const target = { dataset: { thread: 'thread' }, closest: selector => ['[data-thread]', '[data-chat]', 'button'].includes(selector) ? target : null };
  desktop.listeners.click({ target });
  const result = messages.shift();
  assert.deepEqual(result.params.arguments, { token, action: 'session_history', args: { threadId: 'thread' } });
  await receive({ id: result.id, result: { structuredContent: { messages: [{ role: 'assistant', text: 'Done' }] } } });
  assert.equal(page.document.getElementById('chat-send').hidden, true);
  await receive({ id: 57, method: 'ui/resource-teardown' });
  assert.equal(frame.fetches, 0);
});

test('Projects groups isolated checkouts by original workspace and filters independent threads', async () => {
  const sessions = [
    { workspace: '/code', threadId: 'first', title: 'Map dependencies' },
    { workspace: '/tmp/worktree', projectWorkspace: '/code', threadId: 'second', status: 'working' },
    { workspace: '/other', threadId: 'third' },
  ];
  const page = dashboard({ fetch: async () => Response.json({ sessions, swarms: [] }) });
  await tick();
  const group = page.document.getElementById('desktop');
  assert.equal(group.innerHTML.match(/workspace-group/g).length, 2);
  assert.match(group.innerHTML, /Map dependencies/);
  assert.doesNotMatch(group.innerHTML, /tmp\/worktree/);
  const search = page.document.getElementById('search');
  search.value = 'WORKING';
  search.oninput();
  assert.match(group.innerHTML, /second/);
  assert.doesNotMatch(group.innerHTML, /first|third/);
  search.value = 'absent';
  search.oninput();
  assert.match(group.innerHTML, /No matching sessions/);
});

test('failed workers keep logs and changes inline and API requests stay under the private link', async () => {
  const calls = [];
  const worker = { threadId: 'failed', status: 'failed', name: 'build', error: 'Exit 1' };
  const page = dashboard({ location: { hash: '#swarm=team' }, fetch: async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, options, body });
    if (body.name === 'snapshot') return Response.json({ sessions: [], swarms: [{ swarmId: 'team', workers: [worker] }] });
    return Response.json({ ...worker, logTail: 'Build failed', diff: { statText: '1 file changed' } });
  } });
  await tick();
  const cards = page.document.getElementById('cards');
  assert.match(cards.innerHTML, /Exit 1/);
  assert.equal(calls.length, 1);
  cards.listeners.toggle({ target: { open: true, isConnected: true, dataset: { output: 'build' } } });
  await tick();
  assert.match(cards.innerHTML, /Build failed/);
  assert.match(cards.innerHTML, /1 file changed/);
  assert.equal(calls.length, 2);
  const { url, options, body } = calls[1];
  assert.equal(url, 'api/tool');
  assert.equal(options.mode, 'same-origin');
  assert.equal(options.redirect, 'error');
  assert.equal(options.referrerPolicy, 'origin');
  assert.equal(body.name, 'worker_result');
  assert.equal(body.arguments.includeDiff, true);
});

test('all modes use one escaped view without board actions or worker controls', async () => {
  for (const host of ['codex', 'antigravity']) {
    const markup = readFileSync(new URL('../../' + host + '/ui/board.html', import.meta.url), 'utf8');
    assert.match(markup, /data-panel="multiplexers"[^>]*>.*Multiplexers/);
    assert.doesNotMatch(markup, /data-(tab|view)=|id="(post|feed|steer|board|inspector|chat-interrupt)"|ui_(cancel|steer|post_board)|board_(read|post)|>Swarms</);
    assert.ok(Buffer.byteLength(markup) < 500000);
  }
  const swarms = ['swarm', 'delegate', 'review'].map(workflow => ({
    swarmId: workflow, workflow, title: '<img src=x>', goal: 'Ship it', status: 'active',
    workers: [{ name: 'tester', status: 'completed', taskSummary: 'Run tests', result: 'Done',
      owns: ['src/api.js'], diffStat: '1 file changed, 10 insertions(+), 2 deletions(-)',
      handoff: { summary: 'Passed', verification: 'npm test', files_changed: ['src/api.js'] },
      ...(workflow === 'review' && { review: { summary: 'A regression', structured: true, findings: [
        { title: 'Escaping', severity: 'High', location: 'api.js:2', body: '<script>bad()</script>', fix: 'Escape it' },
      ] } }) }],
  }));
  const combine = { combineId: 'mixed', title: 'Parallel checks', workflow: 'combine', status: 'ready',
    mode: 'worktree', baseCommit: '1234567890abcdef', landedProvider: 'codex', landedStrategy: 'squash',
    workers: ['codex', 'grok'].map(provider => ({
      provider, name: provider, isHost: provider === 'codex', landed: provider === 'codex', hasSnapshot: true,
      status: 'completed', diffStat: '1 file changed, 5 insertions(+)',
      handoff: { summary: 'Independent result', approach: 'Clean patch', verification: 'All passed', filesChanged: ['src/a.ts'] },
    })) };
  const page = dashboard({ location: { hash: '#swarm=swarm' },
    fetch: async (_, options) => Response.json({ sessions: [], swarms, combines: [combine],
      ...(JSON.parse(options.body).arguments.combineId && { combine }) }) });
  await tick();
  const get = page.document.getElementById;
  assert.match(get('picker').innerHTML, /Swarm .*Delegate .*Review .*Combine /s);
  assert.match(get('mode-filters').innerHTML, /data-mode-filter="all".*data-mode-filter="swarm".*data-mode-filter="delegate".*data-mode-filter="review".*data-mode-filter="combine"/s);
  assert.match(get('goal').innerHTML, /&lt;img src=x&gt;/);
  assert.match(get('goal').innerHTML, /kpi-strip.*Working.*Done/s);
  assert.match(get('cards').innerHTML, /src\/api\.js.*Handoff.*Passed.*npm test.*\+10/s);
  for (const [id, goalCheck, cardCheck] of [
    ['delegate', /progress-panel.*1 of 1 delegated task/s, /Assignment.*Run tests.*Result.*Passed/s],
    ['review', /kpi-strip.*Critical.*High.*Medium.*Low/s, /High.*api\.js:2.*&lt;script&gt;.*Escape it/s],
    ['combine:mixed', /landed-banner.*GPT · Codex.*provider-strip/s, /GPT · Codex.*Independent result.*Clean patch.*Grok.*Independent result/s],
  ]) {
    get('picker').value = id;
    get('picker').onchange();
    page.location.hash = '#' + page.location.hash;
    page.window.onhashchange();
    assert.equal(get('cards').innerHTML, '');
    assert.equal(get('goal').innerHTML, '');
    await tick();
    assert.match(get('goal').innerHTML, goalCheck);
    assert.match(get('cards').innerHTML, cardCheck);
  }
});

test('review mode distinguishes structured clean reviews from unstructured prose', async () => {
  const swarms = [
    { swarmId: 'clean', workflow: 'review', title: 'Structured clean', status: 'active',
      workers: [{ name: 'review-1', status: 'completed', review: { summary: 'Checked all files.', findings: [], structured: true } }] },
    { swarmId: 'prose', workflow: 'review', title: 'Prose review', status: 'active',
      workers: [{ name: 'review-2', status: 'completed', review: { summary: 'Potential race in worker shutdown.', findings: [], structured: false } }] },
  ];
  const page = dashboard({ location: { hash: '#swarm=clean' },
    fetch: async () => Response.json({ sessions: [], swarms, combines: [] }) });
  await tick();
  const get = page.document.getElementById;
  assert.match(get('cards').innerHTML, /No actionable findings/);
  get('picker').value = 'prose';
  get('picker').onchange();
  page.location.hash = '#' + page.location.hash;
  page.window.onhashchange();
  await tick();
  assert.doesNotMatch(get('cards').innerHTML, /No actionable findings/);
  assert.match(get('cards').innerHTML, /Review assessment.*Potential race/s);
});

test('a dashboard link only permits same-origin posts to visible boards', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agentmux-dashboard-'));
  const controller = new SwarmController({ dataDir: dir });
  t.after(async () => {
    await controller.close();
    rmSync(dir, { recursive: true });
  });
  const team = hostConversationId => controller.swarmCreate({
    hostConversationId, workspace: dir, title: 'Team', goal: 'Test the board',
  }).swarmId;
  const visible = team('one');
  const hidden = team('two');
  const { url } = await controller.openBoard({ swarmId: visible });
  const { origin, hash } = new URL(url);
  assert.equal(hash, '#swarm=' + visible);
  assert.equal(await (await fetch(url)).text(), html);
  const snapshot = await (await fetch(new URL('api/snapshot', url))).json();
  assert.deepEqual(snapshot.swarms.map(s => s.swarmId), [visible]);
  const post = (swarmId, source) => fetch(new URL('api/tool', url), {
    method: 'POST', headers: { 'content-type': 'application/json', origin: source },
    body: JSON.stringify({ name: 'board_post', arguments: { swarmId, text: 'Update' } }),
  });
  assert.equal((await post(visible, 'https://other.invalid')).status, 403);
  assert.equal((await post(hidden, origin)).ok, false);
  assert.equal((await post(visible, origin)).ok, true);
  assert.equal(controller.boardRead({ swarmId: hidden }).headSeq, 0);
  assert.equal(controller.boardRead({ swarmId: visible }).headSeq, 1);
});
