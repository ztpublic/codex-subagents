import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { fixture } from '../plugins/antigravity/test/support.mjs';

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
const providers = ['codex', 'antigravity', 'grok'];
const config = { AGENT_MUX_GROK_BIN: path('./mock-grok.mjs'), AGENT_MUX_AGY_BIN: path('../plugins/codex/test/mock-agy.mjs'),
  AGENT_MUX_CODEX_BIN: path('../plugins/antigravity/test/mock-codex.mjs'),
  AGENT_MUX_BIN: path('../plugins/antigravity/test/mock-codex.mjs') };

async function setup(t, host, extraEnv = {}) {
  const tmp = fixture();
  tmp.initRepo();
  const { workspace, dataDir } = tmp;
  const env = { ...config, MOCK_CODEX_HOST: host === 'codex' ? '1' : '0', MOCK_TRACE: tmp.root + '/trace',
    CODEX_HOME: tmp.env.CODEX_HOME, ...extraEnv };
  const old = { ...process.env };
  Object.assign(process.env, env);
  const { SwarmController } = await import('../plugins/' + host + '/scripts/lib/controller.mjs');
  const c = new SwarmController({ dataDir });
  fs.writeFileSync(dataDir + '/sidecar.heartbeat', '');
  t.after(async () => {
    await c.close();
    for (const k of Object.keys(env)) if (old[k] == null) delete process.env[k]; else process.env[k] = old[k];
    tmp.remove();
  });
  const hostConversationId = randomUUID();
  const save = patch => c.settings.update({ token: c.settings.token, expectedRevision: c.settings.snapshot().revision, patch });
  return { ...tmp, c, save, base: { workspace, hostConversationId }, combine: c.combine };
}

for (const host of ['codex', 'antigravity']) {
  const other = host === 'codex' ? 'antigravity' : 'codex';
  test(host + ' dashboard labels real runs and isolates Combine reports from other conversations', async t => {
    const { c, base, combine, dataDir } = await setup(t, host);
    const { hostConversationId } = base;
    const viewer = async scope => {
      if (host === 'antigravity') return (args = {}) =>
        c.uiSnapshot({ ...scope, dashboardView: 'swarms', ...args });
      const { url } = await c.openBoard(scope);
      const token = new URL(url).pathname.split('/')[1];
      return async ({ swarmId: selectedSwarmId, ...args } = {}) =>
        c.uiBoard({ token, action: 'snapshot', args: { selectedSwarmId, ...args } });
    };
    const view = await viewer({ hostConversationId });
    const otherView = await viewer({ hostConversationId: randomUUID() });
    const { swarmId } = c.swarmCreate({ ...base, title: 'Look up error', goal: 'Evidence' });
    const { threadId } = await c.workerSpawn({ swarmId, workflow: 'delegate', name: 'reader',
      provider: 'grok', mode: 'readonly', brief: 'Read the tests' });
    await c.workerWait({ swarmId, timeoutSeconds: 5 });
    c.boardPost({ swarmId, text: 'Board content stays outside the dashboard.' });
    const review = await c.codeReview({ ...base, provider: 'grok', target: 'custom',
      customPrompt: 'Check the tests', timeoutSeconds: 5 });
    const team = await view({ swarmId });
    assert.equal(team.swarms.find(s => s.swarmId === swarmId).workflow, 'delegate');
    assert.equal(team.swarms.find(s => s.swarmId === review.swarmId).workflow, 'review');
    assert.doesNotMatch(JSON.stringify(team), /Board content stays|mentionGraph/);
    const read = (snap, id) => (snap.workers || snap.swarms.find(s => s.swarmId === id).workers)[0];
    assert.equal(read(team, swarmId).taskSummary, 'Read the tests');
    assert.match(read(team, swarmId).result, /grok answer/);
    const reviewer = read(await view({ swarmId: review.swarmId }), review.swarmId);
    assert.equal(reviewer.reviewScope, 'Check the tests');
    assert.match(reviewer.review?.summary || reviewer.result, /grok answer/);
    const { combineId, nativeToken: token } = await combine.combineStart({
      ...base, providers: [host, 'grok'], mode: 'readonly', task: 'Check both', title: 'Two approaches',
    });
    const file = dataDir + '/combine/' + combineId + '/run.json';
    for (let i = 0; i < 100 && combine.workers.size; ++i) await sleep(20);
    assert.equal(combine.workers.size, 0);
    const before = fs.readFileSync(file, 'utf8');
    const current = await view({ combineId });
    assert.equal(current.combine.status, 'running');
    assert.equal(current.combine.workers.length, 2);
    assert.ok(current.combine.workers.every(w => !w.handoff));
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(combine.activeCount(), 1);
    assert.deepEqual((await otherView()).combines, []);
    await assert.rejects(otherView({ combineId }), /Unknown Combine/);
    if (host === 'codex') {
      const single = await viewer({ threadId });
      const isolated = await single({ combineId, hostConversationId });
      assert.ok(!isolated.combine && !isolated.combines);
    } else {
      const unbound = c.swarmCreate({ workspace: base.workspace, title: 'Unbound' });
      const limited = await c.uiSnapshot({ swarmId: unbound.swarmId, dashboardView: 'swarms', scopeFromSwarm: true });
      assert.ok(!limited.combines);
    }
    await combine.combineSubmit({ combineId, token, summary: 'Validated ' + token, verification: 'Checked' });
    const ready = await view({ combineId });
    assert.equal(ready.combine.status, 'ready');
    assert.equal(ready.combine.workers.find(w => w.provider === host).handoff.summary, 'Validated <redacted>');
    assert.doesNotMatch(JSON.stringify(ready.combine), /nativeToken|threadId|turnId|workerPrompt|worktreeRoot/);
    assert.ok(!JSON.stringify(ready).includes(token));
    assert.equal((await view({ swarmId })).combines[0].combineId, combineId);
    await combine.combineCleanup({ combineId });
    const { Combine } = await import('../plugins/' + host + '/scripts/lib/combine.mjs');
    const recovered = new Combine({ dataDir, host }).dashboard(hostConversationId, combineId);
    assert.equal(recovered.combine.status, 'cleaned');
    assert.equal(recovered.combine.workers.find(w => w.provider === host).handoff.verification, 'Checked');
  });

  test(host + ' keeps saved effort scoped to the requested model, including effortless follow-ups', async t => {
    const { c, save, base, combine } = await setup(t, host, { MOCK_EFFORTLESS: '1' });
    save({
      antigravity: { model: 'gemini-4-neon', effort: 'xhigh' },
      codex: { model: 'gpt-6.2-astra', effort: 'low' },
      grok: { model: 'grok-test', effort: 'xhigh' },
    });
    const { swarmId } = c.swarmCreate({ ...base, title: 'Overrides', goal: 'Check model selection' });
    for (const [name, model, expected, effort] of [
      ['same', 'gemini-4-neon', 'gemini-4-neon-xhigh', 'xhigh'],
      ['family', 'gemini-4-carbon', 'gemini-4-carbon-high', 'high'],
      ['variant', 'gemini-4-neon-low', 'gemini-4-neon-low', 'low'],
      ['auto', 'default', 'default', undefined],
      ['orchestrator', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-neon', undefined],
    ]) {
      const provider = name === 'auto' ? 'grok' : 'antigravity';
      await c.workerSpawn({ swarmId, name, provider, model, mode: 'readonly', brief: 'Inspect' });
      for (let turn = 0; turn < (effort ? 1 : 2); turn++) {
        if (turn) await c.workerSteer({ swarmId, name, message: 'Continue' });
        const wait = await c.workerWait({ swarmId, workers: [name], timeoutSeconds: 5 });
        assert.equal(wait.timedOut, false);
        const result = await c.workerResult({ swarmId, name });
        const worker = result.worker ?? result;
        assert.ok(!worker.error, worker.error);
        assert.equal(worker.model, expected);
        assert.equal(worker.effort, effort);
      }
    }
    const model = other === 'codex' ? 'gpt-6.3-astra' : 'gemini-4-neon-low';
    const mixed = await combine.combineStart({ ...base, providers: [other, 'grok'], task: 'Check', mode: 'readonly', model });
    const { results } = await combine.combineWait(mixed);
    assert.equal(results[other].status, 'completed', results[other].error);
    assert.equal(results[other].model, model);
    assert.equal(results[other].effort, other === 'codex' ? 'xhigh' : 'low');
    assert.equal(results.grok.effort, 'xhigh');
    await combine.combineCleanup(mixed);
    const single = await combine.combineStart({ ...base, providers: [host, 'grok'], task: 'Check', mode: 'readonly', model: 'default' });
    await combine.combineSubmit({ combineId: single.combineId, token: single.nativeToken, summary: 'done' });
    const { grok } = (await combine.combineWait(single)).results;
    assert.equal(grok.status, 'completed', grok.error);
    assert.equal(grok.effort, undefined);
    await combine.combineCleanup(single);
  });

  test(host + ' omits unsupported Fast mode on launches and removes it when switching the saved model', async t => {
    const { c, save, base, root } = await setup(t, host, { MOCK_NO_FAST_62: '1', AGENT_MUX_ALLOWED_MODELS: '*' });
    await c.catalog.refreshAll();
    const model = 'gpt-6.2-astra';
    assert.equal(c.catalog.supportsCodexFast(model), false);
    assert.equal(c.catalog.supportsCodexFast('custom'), undefined);
    save({ codex: { model: 'gpt-6.3-astra', fastMode: true } });
    const { swarmId } = c.swarmCreate({ ...base, title: 'Fast mode', goal: 'Check model support' });
    await c.workerSpawn({ swarmId, name: 'speed', provider: 'codex', model, effort: 'xhigh', mode: 'readonly', brief: 'Check' });
    let wait;
    do {
      wait = await c.workerWait({ swarmId, workers: ['speed'], timeoutSeconds: 5 });
    } while (wait.reason === 'board');
    assert.equal(wait.timedOut, false);
    const result = await c.workerResult({ swarmId, name: 'speed' });
    assert.ok(result.finalMessage || result.result, JSON.stringify(result));
    const trace = fs.readFileSync(root + '/trace', 'utf8').trim().split('\n').map(line => JSON.parse(line));
    for (const method of ['thread/start', 'turn/start']) {
      const { params } = trace.find(entry => entry.method === method);
      assert.equal(params.model, model);
      assert.equal(params.serviceTier, undefined);
    }
    assert.equal(c.settings.get('codex.fastMode'), true);
    const switched = save({ codex: { model } });
    assert.equal(switched.values.codex.fastMode, null);
    assert.equal('fastMode' in JSON.parse(fs.readFileSync(switched.filePath, 'utf8')).settings.codex, false);
  });

  test(host + ' discovers all three model catalogs and validates model changes atomically', async t => {
    const { c, save, root } = await setup(t, host);
    const read = async refresh => {
      if (host === 'antigravity') return c.uiSettings({ action: 'read', refresh });
      await c.catalog.refreshAll({ force: refresh });
      return c.settings.snapshot();
    };
    const { effective } = await read(false);
    const expected = {
      codex: [['gpt-6.3-astra', 'gpt-6.2-astra'], ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']],
      antigravity: [['gemini-4-neon', 'gemini-4-carbon'], ['high', 'xhigh', 'low']],
      grok: [['grok-test'], ['low', 'xhigh']],
    };
    for (const provider of providers) {
      const model = effective[provider + '.model'];
      const effort = effective[provider + '.effort'];
      assert.equal(model.providerStatus, 'available', model.providerError);
      assert.equal(model.value, expected[provider][0][0]);
      assert.deepEqual(model.options.map(o => o.value), expected[provider][0]);
      assert.deepEqual(effort.options.map(o => o.value), expected[provider][1]);
      assert.equal(effort.strictOptions, true);
    }
    assert.equal(effective['codex.model'].source, host === 'codex' ? 'codex' : 'default');
    await read(false);
    await read(true);
    assert.equal(fs.readFileSync(root + '/trace', 'utf8').match(/"model\/list"/g).length, 2);
    save({ antigravity: { model: 'gemini-4-neon', effort: 'xhigh' }, codex: { effort: 'ultra' } });
    assert.throws(() => save({ antigravity: { effort: 'xhigh', model: 'gemini-4-carbon' } }), /not supported/);
    const next = save({ antigravity: { model: 'gemini-4-carbon' }, codex: { model: 'gpt-6.2-astra' } });
    assert.equal(next.values.antigravity.effort, null);
    assert.equal(next.values.codex.effort, null);
    assert.deepEqual(next.effective['antigravity.effort'].options.map(o => o.value), ['high']);
    assert.equal(next.effective['antigravity.effort'].value, 'high');
    assert.equal(next.effective['codex.fastMode'].model, 'gpt-6.2-astra');
  });

  test(host + ' applies saved models and effort to workers, forks, sessions, reviews and mixed Combine runs', async t => {
    const { c, save, base, combine } = await setup(t, host);
    const { swarmId } = c.swarmCreate({ ...base, title: 'Settings', goal: 'Check assignments' });
    save({
      codex: { model: 'gpt-6.2-astra', effort: 'low', fastMode: true },
      antigravity: { model: 'gemini-4-neon', effort: 'xhigh' },
      grok: { model: 'grok-test', effort: 'xhigh' },
    });
    const saved = { codex: ['gpt-6.2-astra', 'low'], antigravity: ['gemini-4-neon-xhigh', 'xhigh'], grok: ['grok-test', 'xhigh'] };
    const overrides = { codex: ['gpt-6.3-astra', 'max'], antigravity: ['gemini-4-carbon-high', 'high'], grok: ['grok-test', 'low'] };
    const check = (result, expected) => {
      const { model, effort, error } = result.worker ?? result;
      assert.ok(!error, error);
      assert.deepEqual([model, effort], expected);
    };
    const checkWorker = async (name, expected) => {
      const waited = await c.workerWait({ swarmId, workers: [name], timeoutSeconds: 5 });
      assert.equal(waited.timedOut, false);
      check(await c.workerResult({ swarmId, name }), expected);
    };
    for (const provider of providers) {
      const [model, effort] = overrides[provider];
      const opts = { provider, swarmId, mode: 'readonly', brief: 'Check' };
      await c.workerSpawn({ ...opts, name: provider });
      await checkWorker(provider, saved[provider]);
      await c.workerSpawn({ ...opts, name: provider + '-override', model, effort });
      await checkWorker(provider + '-override', overrides[provider]);
    }
    await c.workerFork({ swarmId, sourceWorker: other + '-override', newName: 'fork', brief: 'Inspect' });
    await checkWorker('fork', saved[other]);
    for (const explicit of [false, true]) {
      const grok = { provider: 'grok', ...(explicit && { effort: 'low' }) };
      const bot = await c.sessionCreate({ ...base, ...grok, message: 'Check', mode: 'readonly' });
      const ids = { hostConversationId: base.hostConversationId, threadId: bot.threadId };
      for (let i = 0; i < 100 && (await c.sessionRead(ids)).status === 'working'; i++) await sleep(30);
      check(host === 'codex' ? await c.sessionResult(ids) : c.sessions.resolve(ids), explicit ? overrides.grok : saved.grok);
      const review = await c.codeReview({ ...base, ...grok, swarmId, target: 'custom', customPrompt: 'Check', timeoutSeconds: 5 });
      await checkWorker(review.workerName, explicit ? overrides.grok : saved.grok);
      const [model, effort] = overrides[other];
      const start = await combine.combineStart({ ...base, task: 'Inspect', mode: 'readonly', providers: [other, 'grok'],
        ...(explicit && { model, effort }) });
      const { results } = await combine.combineWait(start);
      check(results[other], explicit ? overrides[other] : saved[other]);
      check(results.grok, saved.grok);
      await combine.combineCleanup(start);
    }
  });

  test(host + ' validates provider choices and pins assignments across settings changes and resume', async t => {
    const { c, save, base } = await setup(t, host);
    assert.equal(c.settings.get('providers.delegate'), other);
    for (const combine of [[], ['grok'], ['grok', 'grok'], ['codex', 'unknown']]) {
      assert.throws(() => save({ providers: { combine } }), /distinct/);
    }
    assert.throws(() => save({ providers: { review: 'invalid' } }), /one of/);
    save({ providers: { delegate: 'grok', review: 'grok', bot: 'grok' } });
    const { swarmId } = c.swarmCreate({ ...base, title: 'team', goal: 'test' });
    const args = { swarmId, brief: 'Check', mode: 'readonly', workflow: 'delegate', name: 'worker', effort: 'xhigh' };
    const launched = await c.workerSpawn(args);
    assert.equal(launched.provider, 'grok');
    const wait = async name => {
      const result = await c.workerWait({ swarmId, workers: [name], timeoutSeconds: 5 });
      assert.equal(result.timedOut, false);
      return c.workerResult({ swarmId, name });
    };
    const first = await wait(args.name);
    assert.match(first.result ?? first.finalMessage, /grok answer/);
    assert.doesNotMatch(first.result ?? first.finalMessage, /progress/);
    save({ providers: { delegate: other, swarm: 'grok' } });
    const member = await c.workerSpawn({ swarmId, brief: 'Inspect', mode: 'readonly', name: 'member' });
    assert.equal(member.provider, 'grok');
    await wait('member');
    await c.workerSteer({ swarmId, name: args.name, message: 'Next turn' });
    const second = await wait(args.name);
    assert.equal(second.threadId, first.threadId);
    assert.match(second.result ?? second.finalMessage, /resumed/);
    const overridden = await c.workerSpawn({ ...args, provider: 'grok', name: 'explicit' });
    assert.equal(overridden.provider, 'grok');
    await wait('explicit');
    const review = await c.codeReview({ ...base, swarmId, target: 'custom', customPrompt: 'Inspect', timeoutSeconds: 5 });
    assert.match(JSON.stringify(review.review), /grok answer/);
    const bot = await c.sessionCreate({ ...base, message: 'Check', mode: 'readonly' });
    assert.equal(bot.provider, 'grok');
    const ids = { hostConversationId: base.hostConversationId, threadId: bot.threadId };
    for (let n = 0; n < 100 && (await c.sessionRead(ids)).status === 'working'; n++) await sleep(30);
    assert.match(JSON.stringify(await c.sessionResult(ids)), /grok answer/);
    assert.equal((await c.sessionHistory(ids)).messages.length, 2);
    await assert.rejects(async () => c.sessionFork({ ...ids, message: 'branch' }), /fork/i);
  });

  test(host + ' can delegate to its own CLI and resume the same worker', async t => {
    const { c, save, base } = await setup(t, host);
    save({ providers: { delegate: host }, codex: { fastMode: true } });
    const { swarmId } = c.swarmCreate({ ...base, title: 'local', goal: 'test' });
    const args = { swarmId, name: 'local' };
    const opened = await c.workerSpawn({ ...args, brief: 'Inspect', workflow: 'delegate', mode: 'readonly',
      ...(host === 'codex' && { effort: 'xhigh', model: 'gpt-6.3-astra' }) });
    assert.equal(opened.provider, host);
    let threadId, nativeThreadId;
    for (const followUp of [false, true]) {
      if (followUp) await c.workerSteer({ ...args, message: 'Follow up' });
      const wait = await c.workerWait({ swarmId, workers: [args.name], timeoutSeconds: 5 });
      assert.equal(wait.timedOut, false);
      const result = await c.workerResult(args);
      assert.ok(result.result || result.finalMessage, JSON.stringify(result));
      if (followUp) assert.equal(result.threadId, threadId);
      threadId = result.threadId;
      if (host === 'codex') {
        assert.ok(result.nativeThreadId);
        if (followUp) assert.equal(result.nativeThreadId, nativeThreadId);
        nativeThreadId = result.nativeThreadId;
      }
    }
  });

  test(host + ' waits for three worktrees, seals reports and lands Grok once', async t => {
    const { combine, save, base, git } = await setup(t, host);
    save({ providers: { combine: [...providers].reverse() } });
    const start = await combine.combineStart({ ...base, task: 'combine-write' });
    const { combineId, nativeToken: token } = start;
    assert.deepEqual(start.providers, providers);
    assert.ok(token && start.workerPrompt);
    save({ providers: { combine: [host, 'grok'] } });
    const claim = await combine.combineClaimWorktree({ combineId, token });
    fs.writeFileSync(claim.worktreePath + '/native.txt', 'native');
    await combine.combineSubmit({ combineId, token, workspacePath: claim.worktreePath, summary: 'native' });
    const { results } = await combine.combineWait({ combineId });
    assert.deepEqual(Object.keys(results), providers);
    for (const item of Object.values(results)) {
      assert.equal(item.status, 'completed', item.error);
      assert.equal(git('-C', item.worktreePath, 'merge-base', 'HEAD', start.baseCommit), start.baseCommit);
    }
    assert.equal(new Set(Object.values(results).map(r => r.worktreePath)).size, 3);
    assert.equal(results.grok.report.summary, 'grok answer');
    assert.match(results.grok.diff.diffText, /grok/);
    assert.equal(git('status', '--porcelain'), '');
    await combine.combineLand({ combineId, provider: 'grok' });
    assert.equal(git('diff', '--cached', '--name-only'), 'change.txt');
    await assert.rejects(combine.combineLand({ combineId, provider: other }), /already/);
    await combine.combineCleanup({ combineId });
    assert.doesNotMatch(git('branch'), /combine\//);
  });

  test(host + ' can omit the host, isolate a failure and cancel active external workers', async t => {
    const { combine, base } = await setup(t, host);
    const opts = { ...base, mode: 'readonly', providers: [other, 'grok'] };
    const start = await combine.combineStart({ ...opts, task: 'groktest-fail' });
    assert.ok(!start.workerPrompt && !start.nativeToken);
    await assert.rejects(combine.combineSubmit({ combineId: start.combineId, token: 'x' }), /No native/);
    const { results } = await combine.combineWait(start);
    assert.equal(results[host], undefined);
    assert.equal(results[other].status, 'completed');
    assert.match(results.grok.error, /Grok offline/);
    await combine.combineCleanup(start);
    const active = await combine.combineStart({ ...opts, task: 'groktest-hold combine-hold MOCK_WAIT' });
    const wait = combine.combineWait(active);
    await combine.combineCleanup({ ...active, cancel: true });
    assert.equal((await wait).status, 'cancelled');
    assert.equal(combine.activeCount(), 0);
  });
}

test('Antigravity validates only fallback defaults that will actually be used', async t => {
  const { c, save } = await setup(t, 'antigravity');
  c.config.allowedModels = ['custom'];
  const expected = { model: 'custom', effort: 'xhigh' };
  assert.deepEqual(c.resolveCodexModelAndEffort('custom'), expected);
  assert.throws(() => c.resolveCodexModelAndEffort(undefined, 'max'), /Model .*not allowed/);
  save({ codex: { model: 'custom' } });
  assert.deepEqual(c.resolveCodexModelAndEffort(), expected);
  c.config.allowedModels = ['custom', c.config.defaultModel];
  c.config.allowedEfforts = ['max'];
  save({ codex: { model: null, effort: 'low' } });
  assert.deepEqual(c.resolveCodexModelAndEffort(c.config.defaultModel), { model: c.config.defaultModel, effort: 'low' });
  assert.deepEqual(c.resolveCodexModelAndEffort(undefined, 'max'), { model: c.config.defaultModel, effort: 'max' });
  assert.throws(() => c.resolveCodexModelAndEffort('custom'), /Effort .*not allowed/);
  c.config.allowedEfforts = ['max', 'xhigh'];
  assert.deepEqual(c.resolveCodexModelAndEffort('custom'), expected);
});

test('Antigravity skips Codex discovery for unrelated edits, resets and cached writes', async t => {
  const { c } = await setup(t, 'antigravity');
  const refresh = t.mock.method(c.speed, 'refresh', async () => {});
  const write = args => c.uiSettings({ token: c.settings.token, expectedRevision: c.settings.snapshot().revision, ...args });
  await write({ action: 'update', patch: { grok: { effort: 'low' }, providers: { bot: 'codex' } } });
  await write({ action: 'reset', key: 'grok.effort' });
  await write({ action: 'reset', section: 'providers' });
  assert.equal(refresh.mock.callCount(), 0);
  await write({ action: 'update', patch: { 'codex.model': 'model' } });
  await write({ action: 'reset', key: 'codex.model' });
  assert.equal(refresh.mock.callCount(), 2);
  c.speed.models = new Map();
  await write({ action: 'update', patch: { codex: { effort: 'xhigh' } } });
  await write({ action: 'reset', section: 'codex' });
  assert.equal(refresh.mock.callCount(), 2);
});

async function waitForTrace(root, text) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const file = root + '/trace';
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(text)) return;
    await sleep(10);
  }
  assert.fail('Mock CLI did not reach ' + text);
}

test('Codex inspection preserves the timeout reason and kills an app-server ignoring SIGTERM', async t => {
  const { root } = await setup(t, 'codex', { MOCK_HOLD_INITIALIZE: '1' });
  const { CodexAppServerClient } = await import('../plugins/codex/scripts/lib/codex-protocol.mjs');
  const { inspectCatalog } = await import('../plugins/codex/scripts/lib/codex.mjs');
  const start = CodexAppServerClient.prototype.start;
  let child;
  t.mock.method(CodexAppServerClient.prototype, 'start', function () {
    const result = start.call(this);
    child = this.child;
    return result;
  });
  const controller = new AbortController();
  const timeout = new DOMException('Timed out', 'TimeoutError');
  const aborted = assert.rejects(inspectCatalog({ signal: controller.signal }), error => error === timeout);
  const closed = once(child, 'close');
  await waitForTrace(root, '"holding":true');
  controller.abort(timeout);
  await aborted;
  const [, signal] = await closed;
  assert.equal(signal, 'SIGKILL');
});

test('ACP catalog probes propagate cancellation during best-effort session close', async t => {
  const { root, workspace } = await setup(t, 'codex', { MOCK_HOLD_CLOSE: '1' });
  for (const file of ['codex/scripts/lib/agy', 'antigravity/scripts/lib/agy', 'codex/scripts/lib/grok']) {
    const { inspectCatalog } = await import('../plugins/' + file + '.mjs');
    const controller = new AbortController();
    const timeout = new DOMException('Timed out', 'TimeoutError');
    const aborted = assert.rejects(inspectCatalog({ workspace, signal: controller.signal }), error => error === timeout);
    await waitForTrace(root, 'closing');
    controller.abort(timeout);
    await aborted;
    fs.unlinkSync(root + '/trace');
  }
});

test('the Codex plugin passes through both Codex-specific environment defaults', () => {
  const { mcpServers } = JSON.parse(fs.readFileSync(path('../plugins/codex/.mcp.json'), 'utf8'));
  const keys = mcpServers.hub.env_vars;
  const start = keys.indexOf('AGENT_MUX_CODEX_BIN') + 1;
  assert.deepEqual(keys.slice(start, start + 2), ['AGENT_MUX_CODEX_MODEL', 'AGENT_MUX_CODEX_EFFORT']);
});

test('both standalone packages ship the same settings, Combine and Grok implementations', () => {
  for (const file of ['settings', 'provider-catalog', 'combine', 'acp-client', 'grok', 'review', 'workspace-files', 'codex-protocol']) {
    const read = host => fs.readFileSync(path('../plugins/' + host + '/scripts/lib/' + file + '.mjs'), 'utf8');
    assert.equal(read('codex'), read('antigravity'), file);
  }
});
