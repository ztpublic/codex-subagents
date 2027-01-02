import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { atomicWrite, getConfig, resolveDataDir, sandboxToTurnPolicy, validateModelAndEffort } from '../scripts/lib/config.mjs';
import { StateStore, sanitizeName } from '../scripts/lib/state-store.mjs';
import { buildMentionGraph, formatMessagesForWorker, parseMentions } from '../scripts/lib/board.mjs';
import {
  cleanupWorktree, createWorkerWorktree, getWorktreeDiff, inspectGitWorkspace, mergeWorktree,
} from '../scripts/lib/worktrees.mjs';
import { DaemonClient } from '../scripts/lib/daemon-client.mjs';
import { callTool } from '../scripts/lib/mcp-tools.mjs';
import { dispatchPolicy, memoryPolicy } from '../scripts/lib/dispatch-policy.mjs';
import { memoryRevision, readMemory, writeMemory } from '../scripts/lib/project-memory.mjs';
import { SettingsStore, SETTINGS_SCHEMA_VERSION, providerFields } from '../scripts/lib/settings.mjs';
import { parseAgyCatalog, parseCodexCatalog, parseGrokCatalog, ProviderCatalog } from '../scripts/lib/provider-catalog.mjs';
import { sendNotice } from '../scripts/lib/session-bridge.mjs';
import {
  checkClosed, checkDashboard, checkDiscovery, conversation, fixture, model, script, startMcp, stopDaemon, waitForWorker,
} from './support.mjs';

// Keep developer overrides, Git hooks and credentials out of this test process.
for (const key of Object.keys(process.env)) {
  if (/^AGENT_MUX_|^GIT_|^PLUGIN_DATA$/.test(key)) delete process.env[key];
}
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';
const mockPath = fileURLToPath(new URL('./mock-codex.mjs', import.meta.url));
process.env.AGENT_MUX_BIN = mockPath;
process.env.AGENT_MUX_AGY_BIN = script('../../codex/test/mock-agy.mjs');
process.env.AGENT_MUX_GROK_BIN = script('../../../test/mock-grok.mjs');
const lower = ['none', 'minimal', 'low', 'medium', 'high'];
const upper = ['xhigh', 'max', 'ultra'];
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));

function temporary(t) {
  const temp = fixture();
  t.after(temp.remove);
  return temp;
}

function state(t, overrides) {
  const temp = temporary(t);
  const store = new StateStore(temp.dataDir, overrides);
  const swarm = store.createSwarm({ swarmId: 's1', title: 'First', workspace: temp.workspace, hostConversationId: conversation });
  return { ...temp, store, swarm };
}

test('default model and effort floor are strict, including defaults from config', () => {
  const cfg = getConfig();
  assert.deepEqual(validateModelAndEffort(undefined, undefined, cfg), { model, effort: 'xhigh' });
  assert.deepEqual(cfg.allowedModels, [model]);
  assert.deepEqual(cfg.allowedEfforts, upper);
  for (const effort of upper) assert.deepEqual(validateModelAndEffort(model, effort, cfg), { model, effort });
  for (const effort of [...lower, 'XHIGH', 'fake', '']) {
    assert.throws(() => validateModelAndEffort(model, effort, cfg), /Effort.*not allowed/);
  }
  assert.throws(() => validateModelAndEffort('other', 'xhigh', cfg), /Model.*not allowed/);
  assert.throws(() => validateModelAndEffort(null, null, getConfig({ defaultEffort: 'low' })), /Effort/);
  assert.equal(validateModelAndEffort('other', 'max', getConfig({ allowedModels: ['*'] })).model, 'other');
});

test('only literal 1 enables the explicit lower efforts, never arbitrary strings', () => {
  try {
    for (const value of ['true', '0', '1']) {
      process.env.AGENT_MUX_ALLOW_ALL_EFFORTS = value;
      const cfg = getConfig();
      for (const effort of lower) {
        const validate = () => validateModelAndEffort(model, effort, cfg);
        if (value === '1') assert.equal(validate().effort, effort);
        else assert.throws(validate, /Effort/);
      }
      assert.throws(() => validateModelAndEffort(model, 'fake', cfg), /Effort/);
    }
  } finally {
    delete process.env.AGENT_MUX_ALLOW_ALL_EFFORTS;
  }
});

test('kebab-case sandbox modes translate to tagged camelCase turn policies', () => {
  const cwd = '/example';
  assert.deepEqual(sandboxToTurnPolicy('read-only', cwd), { type: 'readOnly', networkAccess: false });
  assert.deepEqual(sandboxToTurnPolicy('workspace-write', cwd), {
    type: 'workspaceWrite', writableRoots: [cwd], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
  });
  assert.deepEqual(sandboxToTurnPolicy('danger-full-access', cwd), { type: 'dangerFullAccess' });
  for (const mode of ['readOnly', 'workspaceWrite', 'dangerFullAccess', 'unknown']) {
    assert.throws(() => sandboxToTurnPolicy(mode, cwd), /Unknown sandbox/);
  }
});

test('granular approval policy uses the structured Codex protocol variant', () => {
  assert.equal(getConfig().defaultApprovalPolicy, 'never');
  try {
    process.env.AGENT_MUX_APPROVAL_POLICY = 'granular';
    assert.deepEqual(getConfig().defaultApprovalPolicy, { granular: {
      sandbox_approval: true, rules: true, skill_approval: true, request_permissions: true, mcp_elicitations: true,
    } });
  } finally {
    delete process.env.AGENT_MUX_APPROVAL_POLICY;
  }
});

test('data directory precedence honors both CLI forms, environment and plugin fallback', () => {
  try {
    process.env.PLUGIN_DATA = '/plugin';
    assert.equal(resolveDataDir([]), '/plugin');
    process.env.AGENT_MUX_DATA_DIR = '/env';
    assert.equal(resolveDataDir([]), '/env');
    assert.equal(resolveDataDir(['--data-dir', '/cli']), '/cli');
    assert.equal(resolveDataDir(['--data-dir=/path with spaces']), '/path with spaces');
  } finally {
    delete process.env.PLUGIN_DATA;
    delete process.env.AGENT_MUX_DATA_DIR;
  }
});

test('atomic state replacement preserves readers, private modes and no temporary files', t => {
  const { store, dataDir } = state(t);
  const fd = fs.openSync(store.index, 'r');
  try {
    store.updateSwarm('s1', { title: 'Second' });
    assert.equal(JSON.parse(fs.readFileSync(fd, 'utf8')).swarms[0].title, 'First');
    assert.equal(json(store.index).swarms[0].title, 'Second');
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(fs.statSync(store.index).mode & 0o777, 0o600);
  assert.throws(() => atomicWrite(path.join(dataDir, 'locks'), 'cannot replace directory'));
  assert.ok(!fs.readdirSync(dataDir).some(f => f.includes('.tmp.')));
  assert.throws(() => store.getSwarm('../outside'), /Invalid swarm/);
  assert.throws(() => store.createSwarm({ swarmId: 's1' }), /already exists/);
  for (const name of ['../escape', 'ALL', 'Coordinator', '', 'w'.repeat(33)]) assert.throws(() => sanitizeName(name));
  assert.equal(sanitizeName('A-b_1'), 'a-b_1');
});

test('project memory reads create nothing and writes keep a single private Markdown file', t => {
  const { dataDir, workspace } = temporary(t);
  const hash = createHash('sha256').update(workspace).digest('hex').slice(0, 16);
  const dir = path.join(dataDir, 'projects', 'repo-' + hash);
  const filePath = path.join(dir, 'MEMORY.md');
  assert.deepEqual(readMemory(dataDir, workspace), {
    workspace, exists: false, revision: 'missing', bytes: 0, content: '', filePath,
  });
  assert.equal(fs.existsSync(dataDir), false);
  assert.equal(memoryRevision(null), 'missing');
  const write = (mode, content, expectedRevision) => writeMemory(dataDir, workspace, { mode, content, expectedRevision });
  const first = write('append', '笔记', 'missing');
  assert.deepEqual(first, { ok: true, workspace, filePath, bytes: 6,
    revision: 'sha256:' + createHash('sha256').update('笔记').digest('hex') });
  const second = write('append', 'two\n', first.revision);
  const third = write('append', 'three', second.revision);
  assert.equal(read(filePath), '笔记\ntwo\nthree');
  const empty = write('replace', '', third.revision);
  assert.deepEqual(readMemory(dataDir, workspace), {
    workspace, exists: true, revision: memoryRevision(Buffer.alloc(0)), bytes: 0, content: '', filePath,
  });
  assert.notEqual(empty.revision, 'missing');
  assert.throws(() => write('clear', 'bad', empty.revision), /mode|append/);
  assert.deepEqual(fs.readdirSync(dir), ['MEMORY.md']);
  for (const folder of [path.dirname(dir), dir]) assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
  assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
});

test('project memory uses canonical paths, rejects relative paths and isolates identical basenames', t => {
  const { root, dataDir, workspace } = temporary(t);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(workspace, alias);
  const other = path.join(root, 'other', 'repo');
  fs.mkdirSync(other, { recursive: true });
  const args = { mode: 'replace', content: 'here', expectedRevision: 'missing' };
  assert.throws(() => readMemory(dataDir, 'repo'), /absolute/);
  assert.throws(() => writeMemory(dataDir, '../repo', args), /absolute/);
  assert.throws(() => writeMemory('data', workspace, args), /absolute/);
  const saved = writeMemory(dataDir, alias + '/.', args);
  assert.equal(saved.workspace, workspace);
  assert.equal(readMemory(dataDir, workspace).content, 'here');
  assert.equal(readMemory(dataDir, other).exists, false);
  assert.notEqual(writeMemory(dataDir, other, args).filePath, saved.filePath);
  const unsafe = path.join(root, '..项目 # 1');
  fs.mkdirSync(unsafe);
  assert.match(path.basename(path.dirname(readMemory(dataDir, unsafe).filePath)), /^[a-zA-Z0-9_-]+-[a-f0-9]{16}$/);
});

test('project memory rejects symlinks at every storage level for both reads and writes', t => {
  const { root, dataDir, workspace } = temporary(t);
  const { filePath } = readMemory(dataDir, workspace);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  for (const entry of [path.join(dataDir, 'projects'), path.dirname(filePath), filePath]) {
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    const target = entry === filePath ? path.join(outside, 'private') : outside;
    if (entry === filePath) fs.writeFileSync(target, 'private');
    fs.symlinkSync(target, entry);
    assert.throws(() => readMemory(dataDir, workspace), /symlink/);
    assert.throws(() => writeMemory(dataDir, workspace,
      { mode: 'replace', content: 'outside', expectedRevision: 'missing' }), /symlink/);
    assert.ok(fs.lstatSync(entry).isSymbolicLink());
    if (entry === filePath) assert.equal(read(target), 'private');
    else assert.deepEqual(fs.readdirSync(outside), []);
    fs.unlinkSync(entry);
  }
  fs.symlinkSync(path.join(outside, 'missing'), filePath);
  assert.throws(() => readMemory(dataDir, workspace), /symlink/);
});

test('project memory detects manual edits and returns the current byte revision without overwriting', t => {
  const { dataDir, workspace } = temporary(t);
  const args = { mode: 'replace', content: 'original', expectedRevision: 'missing' };
  const { filePath, revision } = writeMemory(dataDir, workspace, args);
  fs.writeFileSync(filePath, '手动\r\n');
  const current = memoryRevision(fs.readFileSync(filePath));
  for (const mode of ['append', 'replace']) {
    assert.throws(() => writeMemory(dataDir, workspace, { ...args, mode, expectedRevision: revision }),
      { code: 'REVISION_CONFLICT', revision: current });
  }
  assert.equal(read(filePath), '手动\r\n');
  assert.equal(readMemory(dataDir, workspace).revision, current);
  fs.writeFileSync(filePath, Buffer.from([0xff]));
  assert.throws(() => readMemory(dataDir, workspace), /UTF-8/);
  assert.throws(() => writeMemory(dataDir, workspace, { ...args, mode: 'append', expectedRevision: current }), /UTF-8/);
  assert.deepEqual(fs.readFileSync(filePath), Buffer.from([0xff]));
});

test('project memory waits only for its own lock and rechecks edits made while waiting', async t => {
  const { dataDir, workspace, root } = temporary(t);
  const args = { mode: 'append', content: 'one', expectedRevision: 'missing' };
  const { filePath, revision } = writeMemory(dataDir, workspace, args);
  const hash = createHash('sha256').update(workspace).digest('hex').slice(0, 16);
  const store = new StateStore(dataDir);
  // The async owner holds this lock until control returns to the event loop.
  const owner = store.withLock('project-memory-' + hash, async () => {});
  const waiting = writeMemory(dataDir, workspace, { ...args, expectedRevision: revision });
  assert.equal(writeMemory(dataDir, root, args).ok, true);
  fs.writeFileSync(filePath, 'manual');
  await owner;
  await assert.rejects(waiting, { code: 'REVISION_CONFLICT', revision: memoryRevision(Buffer.from('manual')) });
  assert.equal(read(filePath), 'manual');
});

test('project memory enforces both KiB boundaries on UTF-8 bytes and never truncates manual edits', t => {
  const { dataDir, workspace } = temporary(t);
  const write = (content, expectedRevision, mode = 'replace') =>
    writeMemory(dataDir, workspace, { mode, content, expectedRevision });
  const half = '记'.repeat(2730) + 'ok';
  const small = write(half, 'missing');
  assert.equal(small.bytes, 8192);
  assert.equal(small.warning, undefined);
  assert.equal(readMemory(dataDir, workspace).warning, undefined);
  const warned = write(half + '!', small.revision);
  assert.match(warned.warning, /8 KiB/);
  assert.equal(readMemory(dataDir, workspace).warning, warned.warning);
  const full = write(half + half, warned.revision);
  assert.equal(full.bytes, 16384);
  assert.equal(readMemory(dataDir, workspace).content, half + half);
  assert.throws(() => write('!', full.revision, 'append'), /16 KiB/);
  assert.throws(() => write(half + half + '!', full.revision), /16 KiB/);
  assert.equal(read(full.filePath), half + half);
  fs.appendFileSync(full.filePath, '!');
  assert.throws(() => readMemory(dataDir, workspace), /16 KiB.*manually/);
  assert.throws(() => write('short', full.revision), /16 KiB.*manually/);
  assert.equal(read(full.filePath), half + half + '!');
});

test('project memory rejects secrets in the combined document without echoing any content', async t => {
  const { dataDir, workspace } = temporary(t);
  const client = { dataDir };
  const args = { workspace, mode: 'append', expectedRevision: 'missing' };
  for (const sample of ['-----BEGIN RSA PRIVATE KEY-----', 'sk-proj-abcdefgh', 'ghp_abcdefgh',
    'github_pat_abcdefgh', 'AKIA0123456789ABCDEF', 'authorization: Bearer abcdefgh', 'postgres://user:password@host/db']) {
    const response = await callTool(client, 'project_memory_write', { ...args, content: 'hidden-note ' + sample });
    assert.equal(response.isError, true);
    assert.match(response.structuredContent.error, /secret/i);
    assert.ok(!JSON.stringify(response).includes(sample));
    assert.ok(!JSON.stringify(response).includes('hidden-note'));
  }
  assert.equal(readMemory(dataDir, workspace).exists, false);
  const { filePath } = writeMemory(dataDir, workspace, { ...args, content: 'safe' });
  fs.writeFileSync(filePath, 'ghp_abcdefgh');
  const { revision } = readMemory(dataDir, workspace);
  assert.throws(() => writeMemory(dataDir, workspace, { ...args, content: 'safe', expectedRevision: revision }), /secret/);
  assert.equal(read(filePath), 'ghp_abcdefgh');
});

test('locks serialize async owners, recover from errors and reclaim orphaned locks', async t => {
  const { store, dataDir } = state(t);
  const other = new StateStore(dataDir);
  const order = [];
  const owner = store.withLock('race', async () => {
    order.push('start');
    await sleep(30);
    order.push('finish');
  });
  const contender = other.withLock('race', () => order.push('next'));
  await Promise.all([owner, contender]);
  assert.deepEqual(order, ['start', 'finish', 'next']);
  assert.throws(() => store.withLock('error', () => { throw new Error('sync'); }), /sync/);
  await assert.rejects(store.withLock('error', async () => { throw new Error('async'); }), /async/);
  const lock = path.join(dataDir, 'locks', 'orphan.lock');
  fs.mkdirSync(lock);
  assert.throws(() => other.withLock('orphan', () => {}, { timeoutMs: 0 }), /Timed out/);
  fs.utimesSync(lock, 1, 1);
  assert.equal(other.withLock('orphan', () => 123), 123);
  assert.deepEqual(fs.readdirSync(path.dirname(lock)), []);
});

test('concurrent processes preserve worker maps, index counts and strictly ordered JSONL sequences', async t => {
  const { store, dataDir, env } = state(t);
  const program = `
    import { StateStore } from ${JSON.stringify(new URL('../scripts/lib/state-store.mjs', import.meta.url).href)};
    const store = new StateStore(process.argv[1]);
    const name = process.argv[2];
    for (let i = 0; i < 12; i++) {
      store.saveWorker('s1', { name, i });
      store.appendBoardMessage('s1', { from: name, text: '測試'.repeat(1500) });
      store.listSwarms();
    }
  `;
  await Promise.all(['a', 'b', 'c', 'd'].map(name =>
    promisify(execFile)(process.execPath, ['--input-type=module', '-e', program, dataDir, name], { env })));
  assert.equal(store.listSwarms()[0].workerCount, 4);
  assert.equal(store.getSwarm('s1').workerCount, 4);
  assert.deepEqual(Object.values(store.getWorkers('s1')).map(w => w.i), [11, 11, 11, 11]);
  const { messages, headSeq } = store.readBoardMessages('s1');
  assert.equal(headSeq, 48);
  assert.deepEqual(messages.map(m => m.seq), Array.from({ length: 48 }, (_, i) => i + 1));
  const page = store.readBoardMessages('s1', { sinceSeq: 10, limit: 3 });
  assert.equal(page.headSeq, 48);
  assert.deepEqual(page.messages.map(m => m.seq), [11, 12, 13]);
});

test('closed retention never evicts active swarms or other conversation bindings', t => {
  const { store, workspace } = state(t, { maxTerminalSwarms: 2 });
  for (let i = 2; i <= 8; i++) {
    const swarmId = 's' + i;
    store.createSwarm({ swarmId, workspace, title: swarmId, hostConversationId: conversation });
    if (i % 2 === 0) store.updateSwarm(swarmId, { status: 'closed' });
  }
  assert.deepEqual(store.listSwarms({ status: 'closed' }).map(s => s.swarmId), ['s8', 's6']);
  assert.deepEqual(store.listSwarms({ status: 'active' }).map(s => s.swarmId), ['s7', 's5', 's3', 's1']);
  assert.deepEqual(store.listSwarms({ hostConversationId: 'other' }), []);
  store.setConversationActive(conversation, { swarmId: 's7', activeWorkers: [] });
  store.clearConversationActive(conversation, 's1');
  assert.equal(store.getConversationActive(conversation).swarmId, 's7');
  store.clearConversationActive(conversation, 's7');
  assert.equal(store.getConversationActive(conversation), null);
});

test('event tails and rotated logs preserve UTF-8 and line boundaries', t => {
  const { store } = state(t, { maxWorkerLogBytes: 16 });
  store.saveWorker('s1', { name: 'worker' });
  store.appendWorkerLog('s1', 'worker', 'line one\n');
  store.appendWorkerLog('s1', 'worker', '你好'.repeat(8) + '\nlast\n');
  const tail = store.readWorkerLogTail('s1', 'worker');
  assert.ok(Buffer.byteLength(tail) <= 16);
  assert.ok(!tail.includes('�'));
  assert.equal(store.readWorkerLogTail('s1', 'worker', 1), 'last');
  for (let i = 1; i <= 4; i++) store.appendWorkerEvent('s1', 'worker', { i });
  assert.deepEqual(store.readWorkerEvents('s1', 'worker', 2), [{ i: 3 }, { i: 4 }]);
});

test('mention parser handles case, exact names and broadcasts without waking workers for examples or email', () => {
  const workers = ['worker', 'worker-b', 'docs'];
  const text = ['@WORKER hello (@worker) @all, @coordinator! @unknown @worker-beyond',
    'me@docs.org a+b@worker-b.com @@docs', '~~~js', '@docs', '~~~',
    '````', '```', '@docs', '````', 'Here is `@docs`', '    @docs'].join('\r\n');
  assert.deepEqual(parseMentions(text, workers), {
    mentions: ['worker', 'all', 'coordinator'], addressesAll: true, addressesCoordinator: true, workerTargets: ['worker'],
  });
  assert.deepEqual(parseMentions('hi @worker-b!', workers).workerTargets, ['worker-b']);
  assert.deepEqual(parseMentions('a@worker.com\n```js\n@all @coordinator', workers).mentions, []);
  assert.equal(formatMessagesForWorker([]), '');
  assert.match(formatMessagesForWorker([{ seq: 4, from: 'worker', text: 'Hi' }]), /#4 @worker \[message\] Hi/);
});

test('mention graph deduplicates per post, expands @all, skips self edges and retains last sequence', () => {
  const graph = buildMentionGraph([
    { seq: 1, from: 'coordinator', to: ['a'], text: '@a @A @all' },
    { seq: 3, from: 'a', to: ['coordinator'], text: '@coordinator @all @a' },
    { seq: 4, from: '@coordinator', text: '@a b@b.test' },
    { seq: 5, from: 'nobody', text: '@a' },
  ], { a: { role: 'reader' }, b: { role: 'writer' } });
  assert.deepEqual(graph.nodes.map(n => n.id), ['coordinator', 'a', 'b']);
  assert.deepEqual(graph.edges, [
    { from: 'coordinator', to: 'a', count: 2, lastSeq: 4 },
    { from: 'coordinator', to: 'b', count: 1, lastSeq: 1 },
    { from: 'a', to: 'coordinator', count: 1, lastSeq: 3 },
    { from: 'a', to: 'b', count: 1, lastSeq: 3 },
  ]);
});

test('worktree setup fails for non-repositories and unborn HEAD', async t => {
  const { workspace, dataDir, git } = temporary(t);
  const params = { dataDir, swarmId: 's1', workerName: 'writer', workspaceDir: workspace };
  assert.equal((await inspectGitWorkspace(workspace)).isGitRepo, false);
  await assert.rejects(createWorkerWorktree(params), { code: 'NOT_GIT_REPO' });
  git('init', '-q', '-b', 'main');
  await assert.rejects(createWorkerWorktree(params), /initial commit/);
});

test('dirty-source worktrees exclude local edits, preserve subdirectories and expose bounded patches', async t => {
  const { dataDir, workspace, git, initRepo } = temporary(t);
  initRepo();
  const subdir = path.join(workspace, 'sub dir');
  fs.mkdirSync(subdir);
  fs.writeFileSync(path.join(subdir, 'tracked'), 'base\n');
  git('add', '.');
  git('commit', '-qm', 'subdirectory');
  fs.writeFileSync(path.join(subdir, 'tracked'), 'local only\n');
  fs.writeFileSync(path.join(subdir, 'private'), 'local only\n');
  const wt = await createWorkerWorktree({ dataDir, swarmId: 'test', workerName: 'Writer', workspaceDir: subdir });
  assert.equal(wt.repoRoot, workspace);
  assert.equal(wt.workerCwd, path.join(wt.worktreeRoot, 'sub dir'));
  assert.match(wt.dirtySourceWarning, /2 uncommitted.*HEAD/);
  assert.equal(read(path.join(wt.workerCwd, 'tracked')), 'base\n');
  assert.ok(!fs.existsSync(path.join(wt.workerCwd, 'private')));
  assert.equal((await getWorktreeDiff(wt)).hasChanges, false);
  fs.writeFileSync(path.join(wt.workerCwd, 'tracked'), 'modified\n');
  fs.writeFileSync(path.join(wt.workerCwd, 'new file'), '測試'.repeat(50) + '\n');
  fs.symlinkSync(path.join(subdir, 'private'), path.join(wt.workerCwd, 'link'));
  const before = git('-C', wt.worktreeRoot, 'status', '--porcelain');
  const diff = await getWorktreeDiff(wt);
  assert.ok(diff.hasChanges);
  assert.equal(diff.filesChanged, 3);
  assert.deepEqual(diff.untrackedFiles.sort(), ['sub dir/link', 'sub dir/new file']);
  assert.match(diff.statText, /Untracked files:[\s\S]+sub dir\/new file/);
  assert.match(diff.diffText, /^\+modified$/m);
  assert.match(diff.diffText, /^\+測試/m);
  assert.doesNotMatch(diff.diffText, /local only/);
  const maxBytes = Buffer.byteLength(diff.diffText.split('測試')[0]) + 4;
  const small = await getWorktreeDiff({ ...wt, maxBytes });
  assert.equal(small.truncated, true);
  assert.ok(Buffer.byteLength(small.diffText) <= maxBytes);
  assert.ok(small.diffText.endsWith('測'));
  assert.equal(git('-C', wt.worktreeRoot, 'status', '--porcelain'), before);
  await assert.rejects(mergeWorktree({ ...wt, workerName: 'writer' }), /Source repository is dirty/);
  assert.equal(git('-C', wt.worktreeRoot, 'status', '--porcelain'), before);
  assert.equal(git('rev-parse', wt.branchName), wt.baseCommit);
  assert.equal(read(path.join(subdir, 'tracked')), 'local only\n');
  await cleanupWorktree(wt);
});

for (const strategy of ['squash', 'merge', 'cherry-pick']) {
  test('real Git worktree lands via ' + strategy + ' and removes branch and checkout', async t => {
    const { workspace, git, initRepo, dataDir } = temporary(t);
    initRepo();
    const workerName = 'worker-a';
    const wt = await createWorkerWorktree({ dataDir, swarmId: '12345678-test', workerName, workspaceDir: workspace });
    assert.equal(wt.dirtySourceWarning, null);
    assert.equal(wt.baseCommit, git('rev-parse', 'HEAD'));
    assert.equal(wt.branchName, 'agent-mux/12345678/worker-a');
    fs.writeFileSync(path.join(wt.workerCwd, 'seed.txt'), 'worker edit\n');
    git('-C', wt.workerCwd, 'commit', '-qam', 'worker commit');
    fs.writeFileSync(path.join(wt.workerCwd, 'hello.txt'), 'new content\n');
    assert.ok(!fs.existsSync(path.join(workspace, 'hello.txt')));
    const diff = await getWorktreeDiff(wt);
    assert.deepEqual(diff.untrackedFiles, ['hello.txt']);
    assert.equal(diff.filesChanged, 2);
    assert.match(diff.diffText, /^\+worker edit$/m);
    assert.match(diff.diffText, /^\+new content$/m);
    const result = await mergeWorktree({ ...wt, workerName, strategy });
    assert.ok(result.merged);
    assert.equal(result.strategy, strategy);
    assert.equal(read(path.join(workspace, 'hello.txt')), 'new content\n');
    assert.equal(read(path.join(workspace, 'seed.txt')), 'worker edit\n');
    if (strategy === 'squash') {
      assert.equal(git('rev-parse', 'HEAD'), wt.baseCommit);
      assert.equal(git('diff', '--cached', '--name-only'), 'hello.txt\nseed.txt');
    } else {
      assert.equal(git('status', '--porcelain'), '');
      assert.equal(git('log', '-1', '--format=%P').split(' ').length, strategy === 'merge' ? 2 : 1);
    }
    assert.equal((await cleanupWorktree(wt)).branchDeleted, true);
    assert.ok(!fs.existsSync(wt.worktreeRoot));
    assert.equal(git('branch', '--list', wt.branchName), '');
    assert.ok(!git('worktree', 'list', '--porcelain').includes(wt.worktreeRoot));
  });
}

function hook(temp, name, payload, usePointer = false) {
  const run = spawnSync(process.execPath, [script('hook-' + name + '.mjs')], {
    cwd: temp.workspace, env: usePointer ? temp.env : { ...temp.env, AGENT_MUX_DATA_DIR: temp.dataDir },
    input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  assert.equal(run.stderr, '');
  return run.stdout ? JSON.parse(run.stdout) : '';
}

const invoke = (...types) => ({
  rootConversationId: conversation, conversationId: 'child',
  toolCall: { name: 'invoke_subagent', args: { Subagents: types.map(TypeName => ({ TypeName })) } },
});

test('inactive and malformed hook inputs exit 0 with empty stdout', t => {
  const temp = state(t);
  assert.equal(hook(temp, 'pre-tool', invoke('self')), '');
  assert.equal(hook(temp, 'stop', { conversationId: conversation }), '');
  for (const name of ['pre-tool', 'stop']) assert.equal(hook(temp, name, 'bad JSON'), '');
});

test('active pre-tool hook allows browser and image-generator only, including batched requests', t => {
  const temp = state(t);
  temp.store.setConversationActive(conversation, { swarmId: 's1', title: 'First', activeWorkers: [] });
  for (const type of ['browser', 'image-generator', 'self', 'research']) {
    const payload = { conversationId: conversation, toolCall: { name: 'invoke_subagent', args: { TypeName: type } } };
    for (const request of [payload, invoke(type)]) {
      const response = hook(temp, 'pre-tool', request);
      if (['browser', 'image-generator'].includes(type)) assert.equal(response, '');
      else {
        assert.equal(response.decision, 'deny');
        assert.match(response.reason, /worker_spawn/);
      }
    }
  }
  assert.equal(hook(temp, 'pre-tool', invoke('browser', 'image-generator')), '');
  assert.equal(hook(temp, 'pre-tool', invoke('browser', 'research')).decision, 'deny');
  assert.equal(hook(temp, 'pre-tool', { conversationId: conversation, toolCall: { name: 'other' } }), '');
  assert.equal(hook(temp, 'pre-tool', { ...invoke('self'), rootConversationId: 'other' }), '');
});

test('stop hook continues starting or working workers only, respecting continuationActive and root IDs', t => {
  const temp = state(t);
  temp.store.setConversationActive(conversation, { swarmId: 's1', title: 'First', activeWorkers: [] });
  const payload = { rootConversationId: conversation, conversationId: 'child' };
  for (const status of ['starting', 'working', 'waiting', 'failed', 'cancelled', 'idle']) {
    temp.store.saveWorker('s1', { name: 'worker', status });
    const response = hook(temp, 'stop', payload);
    if (['working', 'starting'].includes(status)) {
      assert.equal(response.decision, 'continue');
      assert.match(response.reason, /worker_wait/);
      assert.equal(hook(temp, 'stop', { ...payload, continuationActive: true }), '');
    } else assert.equal(response, '');
  }
});

async function withMock(t, run, overrides = {}) {
  const temp = fixture();
  let mcp;
  try {
    temp.initRepo();
    // Even a fallback to a bare "codex" will resolve to the local mock.
    const bin = path.join(temp.root, 'codex');
    fs.symlinkSync(mockPath, bin);
    const traceFile = path.join(temp.root, 'mock.jsonl');
    Object.assign(temp.env, overrides, {
      AGENT_MUX_BIN: bin, MOCK_TRACE: traceFile, PATH: temp.root + path.delimiter + temp.env.PATH,
    });
    mcp = startMcp(temp);
    const trace = () => fs.existsSync(traceFile) ? read(traceFile).trim().split('\n').map(s => JSON.parse(s)) : [];
    const create = (args = {}) => mcp.tool('swarm_create', {
      title: 'Swarm α', goal: 'Test the daemon', workspace: temp.workspace, hostConversationId: conversation, ...args,
    });
    await run({ ...temp, ...mcp, trace, create });
    const pids = trace().filter(record => record.pid).map(record => record.pid);
    await mcp.close();
    mcp = null;
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } catch (error) {
    const log = path.join(temp.dataDir, 'daemon.log');
    if (fs.existsSync(log) && read(log)) t.diagnostic(read(log).slice(-2000));
    throw error;
  } finally {
    try {
      await mcp?.close();
    } finally {
      temp.remove();
    }
  }
}

test('MCP project memory returns complete Chinese text and structured content without starting a daemon', t =>
  withMock(t, async ({ workspace, dataDir, raw, tool }) => {
    const missing = await tool('project_memory_read', { workspace });
    assert.equal(missing.revision, 'missing');
    assert.equal(fs.existsSync(dataDir), false);
    const content = '项目记忆'.repeat(1000) + '\n末尾';
    const args = { workspace, mode: 'replace', content };
    assert.match((await raw('project_memory_write', args)).structuredContent.error, /expectedRevision/);
    const saved = await tool('project_memory_write', { ...args, expectedRevision: missing.revision });
    assert.equal(saved.bytes, Buffer.byteLength(content));
    assert.equal(saved.filePath, missing.filePath);
    assert.ok(saved.filePath.startsWith(dataDir + path.sep));
    const reply = await raw('project_memory_read', { workspace });
    assert.equal(reply.structuredContent.content, content);
    assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
    assert.equal(reply.structuredContent.revision, saved.revision);
    for (const file of ['daemon.pid', 'daemon.sock', 'daemon.log']) assert.equal(fs.existsSync(path.join(dataDir, file)), false);
  }));

test('concurrent MCP project memory appends conflict on a shared revision and preserve every entry after re-read', async t => {
  const temp = temporary(t);
  const { workspace, dataDir } = temp;
  const clients = [startMcp(temp), startMcp(temp), startMcp(temp)];
  try {
    const entries = ['one', 'two', 'three'];
    const readLatest = client => client.tool('project_memory_read', { workspace });
    const initial = await Promise.all(clients.map(readLatest));
    const attempts = await Promise.all(clients.map(async (client, index) => {
      let { revision } = initial[index];
      for (let attempt = 1; attempt <= clients.length; attempt++) {
        const reply = await client.raw('project_memory_write',
          { workspace, mode: 'append', content: entries[index], expectedRevision: revision });
        if (!reply.isError) return attempt;
        assert.equal(reply.structuredContent.code, 'REVISION_CONFLICT');
        assert.match(reply.structuredContent.revision, /^sha256:[0-9a-f]{64}$/);
        revision = (await readLatest(client)).revision;
      }
      assert.fail('Append never succeeded');
    }));
    assert.equal(attempts.filter(count => count === 1).length, 1);
    assert.deepEqual(readMemory(dataDir, workspace).content.split('\n').sort(), entries.sort());
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'locks')), []);
  } finally {
    await Promise.all(clients.map(client => client.close()));
  }
});

test('project memory policy appears only in managed session lists and status', t =>
  withMock(t, async ({ workspace, raw, tool }) => {
    const host = { hostConversationId: randomUUID() };
    for (const name of ['session_list', 'session_status']) {
      const reply = await raw(name, host);
      assert.equal(reply.structuredContent.dispatchPolicy, dispatchPolicy);
      assert.equal(reply.structuredContent.memoryPolicy, memoryPolicy);
      assert.equal(JSON.parse(reply.content[0].text).memoryPolicy, memoryPolicy);
    }
    for (const args of [{ workspace, source: 'local' }, { workspace, source: 'local', ...host }]) {
      const page = await tool('session_list', args);
      assert.equal(page.source, 'local');
      assert.ok(!Object.hasOwn(page, 'memoryPolicy'));
    }
    const group = await callTool({ call: async () => ({ swarmId: 'test' }) }, 'swarm_create',
      { ...host, workspace, title: 'test', goal: 'test', background: true });
    assert.equal(group.structuredContent.dispatchPolicy, dispatchPolicy);
    assert.ok(!Object.hasOwn(group.structuredContent, 'memoryPolicy'));
  }));

test('Sidecar completion wakes retain dispatch guidance without project memory policy', async t => {
  const { root } = temporary(t);
  const cli = path.join(root, 'agentapi');
  fs.writeFileSync(cli, '#!/bin/sh\nprintf "%s" "$3" > "$0.notice"\n' +
    'printf \'{"response":{"sendMessage":{"recipientId":"%s"}}}\' "$2"\n', { mode: 0o700 });
  const previous = process.env.PATH;
  try {
    process.env.PATH = root;
    await sendNotice({ hostConversationId: randomUUID(), threadId: randomUUID(), turnId: randomUUID(), status: 'ended' });
  } finally {
    process.env.PATH = previous;
  }
  const notice = read(cli + '.notice');
  assert.ok(notice.includes(dispatchPolicy));
  assert.doesNotMatch(notice, /project_memory_|memoryPolicy/);
  assert.ok(!notice.includes(memoryPolicy));
});

test('MCP discovery, validation and default policy reject invalid calls before Codex launch', t =>
  withMock(t, async mcp => {
    const { rpc, raw, trace, dataDir, workspace, tool } = mcp;
    await checkDiscovery(mcp);
    assert.deepEqual(await rpc('ping'), {});
    await assert.rejects(rpc('resources/read', { uri: 'unknown' }), { code: -32002 });
    await assert.rejects(rpc('unknown'), { code: -32601 });
    await assert.rejects(rpc('tools/call', {}), { code: -32602 });
    for (const effort of lower) {
      const failure = await raw('worker_spawn', { workspace, name: 'bad', brief: 'brief', effort });
      assert.equal(failure.isError, true);
      assert.match(failure.structuredContent.error, /effort/);
    }
    for (const [name, args] of [
      ['worker_spawn', { name: 'no-brief' }], ['worker_wait', { swarmId: 's', timeoutSeconds: 301 }],
      ['worker_spawn', { name: 'n', brief: 'X', sandbox: 'read-only' }], ['health', {}],
      ['worker_fork', { swarmId: 's', sourceWorker: 'a', newName: 'b', brief: 'X', effort: 'low' }],
      ['code_review', { workspace, effort: 'low' }], ['board_post', { swarmId: 's', text: 1 }],
    ]) assert.equal((await raw(name, args)).isError, true);
    assert.ok(!fs.existsSync(path.join(dataDir, 'daemon.pid')));
    const badModel = await raw('worker_spawn', { name: 'bad', brief: 'brief', workspace, model: 'disallowed' });
    assert.equal(badModel.isError, true);
    assert.match(badModel.structuredContent.error, /Model/);
    assert.deepEqual((await tool('swarm_status')).swarms, []);
    assert.deepEqual(trace(), []);
  }));

test('MCP, daemon and mock Codex exchange tool calls through spawn, wait, steer, fork and close', t =>
  withMock(t, async mcp => {
    const { tool, raw, trace, dataDir, create } = mcp;
    await checkDiscovery(mcp);
    const { swarmId } = await create();
    const pid = Number(read(path.join(dataDir, 'daemon.pid')));
    assert.ok(pid > 1 && pid !== process.pid);
    assert.ok(fs.statSync(path.join(dataDir, 'daemon.sock')).isSocket());
    assert.equal(hook(mcp, 'pre-tool', invoke('self'), true).decision, 'deny');
    const posted = await tool('board_post', { swarmId, text: 'First ✅', kind: 'brief' });
    const reader = await tool('worker_spawn', {
      swarmId, name: 'Reader', brief: 'read', role: 'analyst', mode: 'readonly', owns: ['notes'],
      mustNotTouch: ['src'], doneCriteria: ['evidence'], verification: ['inspect'],
    });
    assert.equal(reader.worker.model, model);
    assert.equal(reader.worker.effort, 'xhigh');
    const first = await waitForWorker(tool, reader, posted.seq, 10);
    assert.equal(first.worker.handoff.summary, 'finished read');
    assert.deepEqual(first.messages.map(m => m.kind), ['message', 'report']);
    assert.deepEqual(first.messages[0].to, ['coordinator']);
    const start = trace().find(m => m.method === 'thread/start').params;
    assert.equal(start.sandbox, 'read-only');
    assert.equal(start.config['agents.enabled'], false);
    for (const token of ['notes', 'src', 'evidence', 'inspect']) assert.ok(start.developerInstructions.includes(token));
    assert.deepEqual(trace().filter(r => r.tool).map(r => r.tool), ['board_read', 'worker_status', 'board_post', 'worker_report']);
    assert.equal(trace().find(r => r.tool === 'board_read').result.messages[0].text, 'First ✅');
    const follow = await tool('worker_steer', { swarmId, name: 'reader', message: 'more' });
    assert.equal(follow.threadId, reader.threadId);
    assert.notEqual(follow.turnId, reader.turnId);
    const second = await waitForWorker(tool, follow, first.headSeq, 10);
    assert.equal(second.worker.handoff.summary, 'finished more');
    assert.equal(trace().filter(r => r.method === 'thread/start').length, 1);
    const fork = await tool('worker_fork', {
      swarmId, sourceWorker: 'reader', newName: 'verifier', role: 'reviewer', brief: 'verify', effort: 'max',
    });
    assert.notEqual(fork.threadId, reader.threadId);
    assert.equal(fork.mode, 'readonly');
    assert.equal(trace().find(r => r.method === 'thread/fork').params.threadId, reader.threadId);
    const third = await waitForWorker(tool, fork, second.headSeq, 10);
    assert.equal(third.worker.handoff.summary, 'finished verify');
    const dashboard = await tool('open_board', { hostConversationId: conversation });
    checkDashboard(dashboard, ['reader', 'verifier']);
    assert.equal(dashboard.health.pid, pid);
    assert.equal(dashboard.health.codex.userAgent, 'mock-codex');
    assert.equal(dashboard.health.respectSystemProxyActive, true);
    assert.equal(dashboard.health.activeWorkers, 0);
    assert.equal(dashboard.board.headSeq, third.headSeq);
    const result = await tool('worker_result', { swarmId, name: 'reader', logTailLines: 1 });
    assert.equal(result.finalMessage, 'finished more');
    assert.equal(result.logTail, 'finished more');
    const board = await tool('board_read', { swarmId, sinceSeq: second.headSeq, limit: 1 });
    assert.equal(board.messages.length, 1);
    assert.equal(board.messages[0].from, 'verifier');
    assert.equal(board.workers.length, 2);
    await checkClosed(tool, swarmId, dataDir);
    assert.equal(hook(mcp, 'pre-tool', invoke('self'), true), '');
    assert.equal((await raw('worker_steer', { swarmId, name: 'reader', message: 'closed' })).isError, true);
    assert.equal((await raw('board_post', { swarmId, text: 'closed' })).isError, true);
  }));

test('effort override propagates through MCP discovery, validation, daemon and turn/start', t =>
  withMock(t, async mcp => {
    const { tool, create, trace } = mcp;
    await checkDiscovery(mcp, [...lower, ...upper]);
    const { swarmId } = await create();
    for (const effort of lower) {
      const worker = await tool('worker_spawn', { swarmId, name: effort, brief: 'opt-in', effort });
      await waitForWorker(tool, worker, 0, 10);
    }
    assert.deepEqual(trace().filter(r => r.method === 'turn/start').map(r => r.params.effort), lower);
  }, { AGENT_MUX_ALLOW_ALL_EFFORTS: '1' }));

test('dashboard tools share the daemon, mid-turn steer wakes an outstanding wait and cancel archives the thread', t =>
  withMock(t, async mcp => {
    const { tool, raw, create, trace } = mcp;
    const { swarmId } = await create();
    const args = { swarmId, name: 'busy' };
    const initial = await tool('worker_spawn', { ...args, brief: 'hold', mode: 'shared', effort: 'ultra' });
    assert.equal(hook(mcp, 'stop', { conversationId: conversation }, true).decision, 'continue');
    assert.equal((await raw('swarm_status', { swarmId, close: true })).isError, true);
    assert.equal((await raw('worker_spawn', { ...args, brief: 'duplicate' })).isError, true);
    const waiting = tool('worker_wait', { swarmId, boardSince: 0, timeoutSeconds: 5 });
    const steer = await tool('ui_steer', { ...args, message: 'update' });
    assert.equal(steer.steered, true);
    assert.equal(steer.turnId, initial.turnId);
    const wakeup = await waiting;
    assert.equal(wakeup.reason, 'board');
    assert.equal(wakeup.board.messages[0].text, '@coordinator finished update');
    await waitForWorker(tool, initial, wakeup.board.headSeq, 10);
    const snap = await tool('ui_snapshot', { swarmId });
    assert.equal(snap.workers[0].tokenUsage.total.totalTokens, 42);
    const detail = await tool('ui_worker_detail', { ...args, tailLines: 50 });
    assert.equal(detail.worker.name, args.name);
    assert.ok(detail.events.some(e => e.method === 'turn/started'));
    assert.ok(detail.events.some(e => e.method === 'turn/completed'));
    assert.equal(detail.logTail, 'finished update');
    const post = await tool('ui_post_board', { swarmId, text: '@busy please check', steer: false });
    assert.deepEqual(post.message.to, ['busy']);
    // The mention wakes the idle worker on the same thread.
    const got = await tool('worker_result', args);
    const reply = await waitForWorker(tool, got, post.seq, 10);
    assert.notEqual(reply.worker.turnId, initial.turnId);
    assert.equal(reply.worker.threadId, initial.threadId);
    assert.match(reply.worker.handoff.summary, /please check/);
    assert.equal(trace().filter(r => r.method === 'turn/start').length, 2);
    const resumed = await tool('worker_steer', { ...args, message: 'hold' });
    assert.equal(resumed.status, 'working');
    const cancelled = await tool('worker_cancel', args);
    assert.equal(cancelled.status, 'cancelled');
    assert.ok(trace().some(r => r.method === 'turn/interrupt' && r.params.turnId === resumed.turnId));
    const killed = await tool('ui_cancel', { ...args, kill: true });
    assert.equal(killed.worker.killed, true);
    assert.ok(trace().some(r => r.method === 'thread/archive'));
    assert.equal((await raw('ui_steer', { ...args, message: 'again' })).isError, true);
    assert.equal(hook(mcp, 'stop', { conversationId: conversation }, true), '');
  }));

test('worker_worktree and UI detail agree on the patch, merged branch and cleanup', t =>
  withMock(t, async ({ create, tool, raw, workspace, git }) => {
    const { swarmId } = await create();
    const args = { swarmId, name: 'writer' };
    const writer = await tool('worker_spawn', { ...args, mode: 'worktree', brief: 'write' });
    await waitForWorker(tool, writer, 0, 10);
    const diff = await tool('worker_worktree', { ...args, action: 'diff' });
    assert.match(diff.diffText, /^\+mock change$/m);
    const detail = await tool('ui_worker_detail', args);
    assert.deepEqual(detail.diff, diff);
    assert.deepEqual(detail.filesChanged, ['mock.txt']);
    const verifier = await tool('worker_fork', {
      swarmId, sourceWorker: args.name, newName: 'verifier', brief: 'hold', mode: 'readonly',
    });
    assert.equal(verifier.worker.cwd, writer.worktree.workerCwd);
    assert.equal((await raw('worker_worktree', { ...args, action: 'cleanup' })).isError, true);
    const verification = await tool('worker_steer', { swarmId, name: 'verifier', message: 'inspect' });
    await waitForWorker(tool, verification, 0, 10);
    assert.ok((await tool('worker_worktree', { ...args, action: 'merge', strategy: 'merge' })).merged);
    assert.equal(read(path.join(workspace, 'mock.txt')), 'mock change\n');
    assert.ok((await tool('worker_worktree', { ...args, action: 'cleanup' })).removed);
    assert.equal(git('branch', '--list', writer.worktree.branchName), '');
    const after = await tool('ui_worker_detail', args);
    assert.equal(after.worker.worktree, null);
    assert.equal(after.worker.worktreeRemoved, true);
    assert.equal((await tool('ui_worker_detail', { swarmId, name: 'verifier' })).worker.worktreeRemoved, true);
    assert.equal((await raw('worker_steer', { swarmId, name: 'verifier', message: 'resume' })).isError, true);
    assert.equal((await raw('worker_steer', { ...args, message: 'again' })).isError, true);
  }, { AGENT_MUX_WRITE_SANDBOX: 'workspace-write' }));

test('native and custom review route correctly, handling early notifications and already-completed turns', t =>
  withMock(t, async ({ tool, raw, create, workspace, trace, git }) => {
    const { swarmId } = await create();
    const args = { workspace, swarmId, timeoutSeconds: 5 };
    const commit = git('rev-parse', 'HEAD');
    for (const target of [{ target: 'uncommitted' }, { target: 'baseBranch', baseBranch: 'main' }, { target: 'commit', commit }]) {
      const review = await tool('code_review', { ...args, ...target });
      assert.equal(review.timedOut, false);
      assert.equal(review.review.summary, 'Review found an issue.');
      assert.deepEqual(review.findings, [{ severity: 'High', location: 'seed.txt:1', title: 'Missing check', body: 'Restore the check.' }]);
    }
    assert.deepEqual(trace().filter(r => r.method === 'review/start').map(r => r.params.target), [
      { type: 'uncommittedChanges' }, { type: 'baseBranch', branch: 'main' }, { type: 'commit', sha: commit, title: null },
    ]);
    const custom = await tool('code_review', { ...args, target: 'custom', customPrompt: 'focus' });
    assert.deepEqual(custom.review, { summary: 'Custom review', findings: [] });
    assert.equal((await raw('code_review', { ...args, target: 'commit' })).isError, true);
  }));

test('daemon reconnect resumes a persisted thread, rejects unlisted RPCs and leaves idle hooks clear', t =>
  withMock(t, async ({ dataDir, tool, create, trace }) => {
    const { swarmId } = await create();
    const args = { swarmId, name: 'persistent' };
    const initial = await tool('worker_spawn', { ...args, brief: 'first' });
    const first = await waitForWorker(tool, initial, 0, 10);
    const peer = new DaemonClient({ dataDir });
    try {
      const health = await peer.call('health');
      assert.equal(health.pid, Number(read(path.join(dataDir, 'daemon.pid'))));
      await assert.rejects(peer.call('close'), { code: -32601 });
      await assert.rejects(peer.call('workerSpawn', { ...args, name: 'other', brief: 'test', effort: 'low' }), /Effort/);
      await stopDaemon(dataDir);
      const next = await tool('worker_steer', { ...args, message: 'after restart' });
      assert.equal(next.threadId, initial.threadId);
      const second = await waitForWorker(tool, next, first.headSeq, 10);
      assert.equal(second.worker.handoff.summary, 'finished after restart');
      assert.equal(trace().filter(r => r.method === 'thread/resume').length, 1);
      assert.notEqual((await peer.call('health')).pid, health.pid);
      await checkClosed(tool, swarmId, dataDir);
    } finally {
      peer.close();
    }
  }));

test('failed and interrupted turns wake waiters and interruptFirst starts a fresh turn', t =>
  withMock(t, async ({ tool, create, trace }) => {
    const { swarmId } = await create();
    const args = { swarmId, name: 'reader' };
    const failed = await tool('worker_spawn', { ...args, brief: 'fail' });
    const result = await tool('worker_wait', { swarmId, timeoutSeconds: 2 });
    assert.equal(result.reason, 'failed');
    assert.equal(result.workers[0].error, 'mock failure');
    const busy = await tool('worker_steer', { ...args, message: 'hold' });
    assert.equal(busy.threadId, failed.threadId);
    const pending = tool('worker_wait', { swarmId, timeoutSeconds: 3 });
    const reset = await tool('worker_steer', { ...args, interruptFirst: true, message: 'fresh' });
    assert.equal((await pending).reason, 'cancelled');
    assert.notEqual(reset.turnId, busy.turnId);
    assert.equal(reset.threadId, busy.threadId);
    assert.equal((await waitForWorker(tool, reset, 0, 10)).worker.handoff.summary, 'finished fresh');
    assert.ok(trace().some(r => r.method === 'turn/interrupt'));
  }));

test('closing a second swarm leaves the first running swarm visible to conversation hooks', t =>
  withMock(t, async mcp => {
    const { create, tool, dataDir } = mcp;
    const first = await create();
    const args = { swarmId: first.swarmId, name: 'running' };
    await tool('worker_spawn', { ...args, brief: 'hold' });
    const second = await create({ title: 'Other swarm' });
    await create({ title: 'Unrelated swarm', hostConversationId: 'other' });
    const filtered = await tool('ui_snapshot', { hostConversationId: conversation });
    assert.equal(filtered.swarm.swarmId, second.swarmId);
    assert.equal(filtered.swarms.length, 2);
    assert.equal(hook(mcp, 'stop', { conversationId: conversation }, true).decision, 'continue');
    await tool('swarm_status', { swarmId: second.swarmId, close: true });
    assert.equal(hook(mcp, 'stop', { conversationId: conversation }, true).decision, 'continue');
    assert.equal(hook(mcp, 'pre-tool', invoke('research'), true).decision, 'deny');
    await tool('worker_cancel', args);
    await tool('swarm_status', { swarmId: first.swarmId, close: true });
    assert.deepEqual(Object.keys(json(path.join(dataDir, 'active-conversations.json'))), ['other']);
  }));

// Exercise the dashboard's actual polling, rendering and delegated events with
// deterministic snapshots. Count replacements even when the HTML looks identical.
async function projectList(rows) {
  const { code } = transformSync(read(new URL('../ui-src/app.ts', import.meta.url)), { loader: 'ts', format: 'cjs' });
  const timers = new Map(), nodes = new Map();
  const element = () => ({
    value: '', dataset: {}, classList: { toggle() {} }, listeners: {}, writes: 0, setAttribute() {}, contains() { return false; },
    set innerHTML(markup) { this.markup = markup; this.writes++; },
    querySelector: element, querySelectorAll: () => [],
    addEventListener(type, listener) { this.listeners[type] = listener; },
    emit(type, event) { this.listeners[type](event); },
  });
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const document = { ...element(), getElementById: get };
  const window = { ...element(), setInterval() {}, getSelection: () => null,
    setTimeout(fn, delay) { timers.set(fn, delay); return fn; } };
  const list = get('desktop');
  const chat = { sync(rows) { this.rows = rows; }, open(row) { this.opened = row; this.writesAtClick = list.writes; } };
  const session = { accessLabel: () => '', providerLabel: id => id, sessionPanel: () => chat };
  const view = {};
  const source = read(new URL('../ui-src/run-view.ts', import.meta.url));
  runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, { module: view, require: () => session });
  const module = {};
  runInNewContext(code, {
    module, document, window, clearTimeout: fn => timers.delete(fn),
    require: name => name === './run-view' ? view.exports : { ...session, settingsPanel: () => ({ open() {} }) },
  });
  module.exports.startDashboard({
    connect(events) { events.ready(); },
    async call(name, args) {
      assert.equal(name, 'ui_snapshot');
      return { dashboardView: args.dashboardView, sessionPage: args.sessionPage,
        sessionPages: 2, swarms: [], managedSessions: structuredClone(rows) };
    },
  });
  await tick();
  async function advance(delay = 1500) {
    const timer = [...timers].find(([, ms]) => ms === delay);
    assert.ok(timer, 'Expected a timer for ' + delay + ' ms');
    timers.delete(timer[0]);
    timer[0]();
    await tick();
  }
  const order = () => [...list.markup.matchAll(/data-thread="([^"]+)"/g)].map(match => match[1]);
  return { list, window, chat, advance, order, refresh: get('refresh-board') };
}

function sessionCard(threadId, projectWorkspace, time) {
  return { threadId, projectWorkspace, workspace: '/worktrees/' + threadId, source: 'worker', status: 'working',
    lastActivity: new Date(time * 1000).toISOString(), control: { token: threadId, canSteer: true },
    usage: { recentTps: 1, averageTps: 1, inputTokens: 1, outputTokens: 1 } };
}

test('Projects keeps groups and cards stable until manual refresh or navigation', async () => {
  const rows = [sessionCard('a1', '/a/repo', 2), sessionCard('b1', '/b/repo', 3), sessionCard('a2', '/a/repo', 4)];
  const { list, order, advance, refresh } = await projectList(rows);
  assert.deepEqual(order(), ['a2', 'a1', 'b1']);
  rows[0].lastActivity = new Date(5000).toISOString();
  rows[1].lastActivity = new Date(6000).toISOString();
  await advance();
  assert.deepEqual(order(), ['a2', 'a1', 'b1']);
  rows.push(sessionCard('a3', '/a/repo', 7), sessionCard('c1', '/c', 8));
  await advance();
  assert.deepEqual(order(), ['a2', 'a1', 'a3', 'b1', 'c1']);
  refresh.onclick();
  await tick();
  assert.deepEqual(order(), ['c1', 'a3', 'a1', 'a2', 'b1']);
  rows.splice(1, 1);
  rows[0].lastActivity = new Date(9000).toISOString();
  await advance();
  assert.deepEqual(order(), ['c1', 'a3', 'a1', 'a2']);
  list.emit('click', { target: { closest: selector => selector === '[data-page]' ? { dataset: { page: '1' } } : null } });
  await tick();
  assert.deepEqual(order(), ['a1', 'a3', 'a2', 'c1']);
});

test('Projects defers TPS replacements through click, keeps chat live and recovers from lost pointer events', async () => {
  const row = sessionCard('a', '/repo', 1);
  const { list, window, chat, advance } = await projectList([row]);
  const target = { dataset: { thread: 'a' }, closest: selector => ['[data-thread]', '[data-chat]', 'button'].includes(selector) ? target : null };
  const event = { pointerId: 1, isPrimary: true, button: 0, target, detail: 1 };
  list.emit('pointerdown', event);
  for (const tps of [11, 22]) {
    row.usage.recentTps = tps;
    await advance();
    assert.equal(list.writes, 1);
    assert.equal(chat.rows[0].usage.recentTps, tps);
  }
  window.emit('pointerup', event);
  list.emit('click', event);
  window.emit('click', event);
  assert.equal(chat.opened.threadId, 'a');
  assert.equal(chat.writesAtClick, 1);
  assert.equal(list.writes, 2);
  assert.match(list.markup, />22\.0</);
  list.emit('pointerdown', event);
  row.control.token = 'new binding';
  row.usage.recentTps++;
  await advance();
  let stopped = false;
  list.emit('click', { ...event, stopPropagation() { stopped = true; } });
  assert.ok(stopped);
  assert.equal(chat.opened.control.token, 'a');
  assert.match(list.markup, />23\.0</);
  for (const end of ['pointercancel', 'blur', 'pointerup', 'missing']) {
    list.emit('pointerdown', event);
    row.usage.recentTps++;
    const before = list.writes;
    await advance();
    assert.equal(list.writes, before);
    if (end !== 'missing') window.emit(end, event);
    if (end === 'pointerup') await advance(400);
    if (end === 'missing') await advance(10000);
    assert.equal(list.writes, before + 1);
  }
});

test('session panel keeps earlier pages across scroll events and polls, then resumes live updates at the bottom', async () => {
  const { code } = transformSync(read(new URL('../ui-src/session-panel.ts', import.meta.url)), { loader: 'ts', format: 'cjs' });
  const element = () => ({
    children: [], classList: { toggle() {} },
    get childElementCount() { return this.children.length; },
    replaceChildren(list) { this.children = list?.children ?? []; },
    append(...items) { this.children.push(...items); },
    prepend(list) { this.children.unshift(...list.children); },
  });
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const document = { getElementById: get, createElement: element, createDocumentFragment: element };
  get('session-dialog').showModal = () => {};
  const feed = get('chat-feed'), messages = get('chat-messages'), older = get('chat-older');
  feed.clientHeight = 400;
  let top = 0;
  Object.defineProperty(feed, 'scrollTop', {
    get: () => top, set: value => { top = Math.max(0, Math.min(value, feed.scrollHeight - feed.clientHeight)); },
  });
  Object.defineProperty(feed, 'scrollHeight', { get: () => Math.max(feed.clientHeight, messages.childElementCount * 100) });
  const module = {};
  let now = 10000;
  runInNewContext(code, { module, document, Date: { now: () => now } });
  const row = { workspace: '/repo', threadId: 'thread', control: { token: 'session' } };
  const requests = [];
  const page = (text, nextCursor = null) => ({ messages: text.map(text => ({ role: 'user', text })), nextCursor });
  const pages = { latest: page(['now'], 'second'), second: page(['recent'], 'third'),
    third: page(['a', 'b', 'c', 'd', 'e'], 'fourth'), fourth: page(['oldest']) };
  const panel = module.exports.sessionPanel(async ({ cursor = 'latest' }) => {
    requests.push(cursor);
    return pages[cursor];
  });
  const poll = async () => { now += 3000; panel.sync([row]); await tick(); };
  panel.open(row);
  await tick();
  older.onclick();
  await tick();
  await poll(); // Both pages still fit. An unchanged head must not rewind the cursor.
  older.onclick();
  await tick();
  feed.onscroll(); // Browsers dispatch the scroll event after the prepend has finished.
  await poll();
  assert.deepEqual(requests, ['latest', 'second', 'latest', 'third']);
  assert.equal(messages.childElementCount, 7);
  assert.ok(feed.scrollTop < feed.scrollHeight - feed.clientHeight);
  older.onclick();
  await tick();
  feed.onscroll();
  assert.equal(feed.scrollTop, 100); // Keep the reading position on an already scrollable page.
  assert.equal(older.hidden, true);
  assert.equal(messages.childElementCount, 8);
  pages.latest = page(['new reply']);
  feed.scrollTop = feed.scrollHeight - feed.clientHeight;
  feed.onscroll();
  await tick();
  assert.equal(requests.at(-1), 'latest');
  assert.equal(messages.childElementCount, 1);
  assert.equal(messages.children[0].children[1], 'new reply');
  pages.latest.nextCursor = 'second';
  await poll();
  assert.equal(older.hidden, false);
});

test('large escaped and multibyte dashboard data stays within budget with recent board and graph intact', async () => {
  const messages = Array.from({ length: 200 }, (_, i) => ({
    seq: i + 1, from: 'reader', text: '@coordinator ' + '測\n"'.repeat(1500), kind: 'report',
  }));
  const workers = [{ name: 'reader', status: 'waiting' }];
  const snapshot = { swarm: { swarmId: 's1' }, workers, graph: buildMentionGraph(messages, workers),
    board: { messages, headSeq: 200 } };
  const response = await callTool({ call: async () => snapshot }, 'open_board', {});
  assert.ok(!response.isError);
  assert.equal(response.structuredContent.truncated, true);
  checkDashboard(response.structuredContent, ['reader']);
  assert.equal(response.structuredContent.board.messages.at(-1).seq, 200);
  assert.equal(response.structuredContent.graph.edges[0].count, 200);
});

test('queued @mentions reserve the next turn before worker_wait declares completion', t =>
  withMock(t, async ({ create, tool, trace }) => {
    const { swarmId } = await create();
    const args = { swarmId, name: 'alice' };
    const initial = await tool('worker_spawn', { ...args, brief: 'hold' });
    const pending = tool('worker_wait', { swarmId, timeoutSeconds: 5, waitFor: 'all' });
    await tool('board_post', { swarmId, text: '@alice second job' });
    await tool('worker_steer', { ...args, message: 'finish without reading' });
    const wake = await pending;
    assert.ok(['board', 'completed'].includes(wake.reason));
    assert.notEqual(wake.workers[0].turnId, initial.turnId);
    const finished = await waitForWorker(tool, { ...wake.workers[0], swarmId }, wake.board.headSeq, 10);
    assert.match(finished.worker.handoff.summary, /second job/);
    assert.equal(trace().filter(r => r.method === 'turn/start').length, 2);
  }));

test('unexpected mock exit fails the busy worker and a new app-server resumes its persistent thread', t =>
  withMock(t, async ({ create, tool, trace }) => {
    const { swarmId } = await create();
    const args = { swarmId, name: 'resume' };
    const initial = await tool('worker_spawn', { ...args, brief: 'hold' });
    const pending = tool('worker_wait', { swarmId, timeoutSeconds: 5 });
    process.kill(trace().find(r => r.pid).pid, 'SIGKILL');
    const failure = await pending;
    assert.equal(failure.reason, 'failed');
    assert.match(failure.workers[0].error, /app-server exited/);
    const next = await tool('worker_steer', { ...args, message: 'recover' });
    assert.equal(next.threadId, initial.threadId);
    assert.equal((await waitForWorker(tool, next, 0, 10)).worker.handoff.summary, 'finished recover');
    assert.equal(trace().filter(r => r.pid).length, 2);
    assert.equal(trace().filter(r => r.method === 'thread/resume').length, 1);
  }));

test('MCP framing counts UTF-8 bytes and respects each request format and notification', t => {
  const { env, dataDir, workspace } = temporary(t);
  const frame = value => {
    const body = JSON.stringify(value);
    return 'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
  };
  const request = { jsonrpc: '2.0', id: '測試', method: 'ping' };
  const input = frame(request) + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'
    + JSON.stringify({ ...request, id: 2 }) + '\n';
  const run = spawnSync(process.execPath, [script('mcp-server.mjs'), '--data-dir', dataDir], {
    cwd: workspace, env, input, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(run.status, 0, run.stderr);
  const response = { jsonrpc: '2.0', id: request.id, result: {} };
  assert.equal(run.stdout, frame(response) + JSON.stringify({ ...response, id: 2 }) + '\n');
  assert.ok(!fs.existsSync(path.join(dataDir, 'daemon.pid')));
});

function sampleProbes() {
  return {
    codex: () => ({
      config: { model, model_reasoning_effort: 'xhigh', service_tier: 'default', models: { new_thread: { service_tier: 'priority' } } },
      data: [
        { model, displayName: 'GPT-6.3-Astra', description: 'General purpose', isDefault: true,
          supportedReasoningEfforts: ['low', { reasoningEffort: 'xhigh', description: 'Deeper reasoning' }, 'ultra'],
          defaultReasoningEffort: 'low', serviceTiers: [{ id: 'priority' }] },
        { model: 'slower', supportedReasoningEfforts: ['low'], serviceTiers: [] },
        { model: 'internal', hidden: true, additionalSpeedTiers: ['fast'], defaultServiceTier: 'fast' },
      ],
    }),
    antigravity: () => ({
      configOptions: [
        { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }] },
        { id: 'thought_level', currentValue: 'xhigh', options: [{ value: 'low' }, { value: 'xhigh' }] },
      ],
      models: { currentModelId: 'gemini-4-neon-xhigh',
        availableModels: ['gemini-4-neon-low', 'gemini-4-neon-xhigh', 'gemini-4-carbon-medium', 'gemini-4-carbon-high',
          'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator'].map(modelId => ({ modelId, name: modelId })) },
    }),
    grok: () => ({
      configOptions: [{ id: 'model', currentValue: 'grok-4.7' }, { id: 'reasoning_effort', currentValue: 'high' }],
      models: { currentModelId: 'grok-4.7', availableModels: [
        { modelId: 'default', name: 'Auto', _meta: { supportsReasoningEffort: false } },
        { modelId: 'composer-2.5', _meta: {} },
        { modelId: 'grok-4.7', name: 'Grok 4.7', _meta: {
          supportsReasoningEffort: true, reasoningEfforts: ['low', 'high', 'persistent'], reasoningEffort: 'high' } },
      ] },
    }),
  };
}

test('parseCodexCatalog keeps hidden lookups and reads thread speed, defaults, and labeled effort options', () => {
  const { config, data } = sampleProbes().codex();
  const parsed = parseCodexCatalog({ config }, { data });
  assert.equal(parsed.inheritedModel, model);
  assert.equal(parsed.inheritedEffort, 'xhigh');
  assert.equal(parsed.serviceTier, 'priority');
  assert.deepEqual(parsed.options.map(o => o.value), [model, 'slower']);
  assert.equal(parsed.options[0].description, 'General purpose');
  assert.deepEqual(parsed.modelsById.get(model).efforts[1], { value: 'xhigh', label: 'Extra High', description: 'Deeper reasoning' });
  assert.equal(parsed.modelsById.get('internal').supportsFast, true);
  assert.equal(parseCodexCatalog({}, data).inheritedEffort, 'low');
  assert.equal(parseCodexCatalog({ model: 'internal' }, data).options.at(-1).value, 'internal');
});

test('parseAgyCatalog groups only exact families and derives defaults from available variants', () => {
  const parsed = parseAgyCatalog(sampleProbes().antigravity());
  assert.equal(parsed.inheritedModel, 'gemini-4-neon');
  assert.equal(parsed.inheritedEffort, 'xhigh');
  assert.equal(parsed.options[0].label, 'Gemini Neon');
  assert.equal(parsed.options.length, 4);
  const carbon = parsed.modelsById.get('gemini-4-carbon');
  assert.deepEqual(carbon.efforts.map(o => o.value), ['medium', 'high']);
  assert.equal(carbon.defaultEffort, 'high');
  for (const id of ['gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon']) {
    assert.equal(parsed.modelsById.get(id).supportsEffort, false);
    assert.deepEqual(parsed.modelsById.get(id).efforts, []);
  }
});

test('parseGrokCatalog respects explicit capability metadata and config-only ACP responses', () => {
  const parsed = parseGrokCatalog(sampleProbes().grok());
  assert.equal(parsed.inheritedModel, 'grok-4.7');
  assert.equal(parsed.inheritedEffort, 'high');
  for (const id of ['default', 'composer-2.5']) {
    assert.equal(parsed.modelsById.get(id).supportsEffort, false);
    assert.deepEqual(parsed.modelsById.get(id).efforts, []);
  }
  const grok = parsed.modelsById.get('grok-4.7');
  assert.equal(grok.defaultEffort, 'high');
  assert.deepEqual(grok.efforts.map(o => o.label), ['Low', 'High', 'Persistent']);
  const fallback = parseGrokCatalog({ configOptions: [
    { id: 'model', currentValue: 'mock', options: [{ value: 'mock' }] },
    { id: 'reasoning_effort', currentValue: 'low', options: [{ value: 'low' }] },
  ] });
  assert.equal(fallback.inheritedEffort, 'low');
  assert.equal(fallback.modelsById.get('mock').supportsEffort, true);
});

test('ProviderCatalog uses compatible Codex defaults and reports only actionable effort for Grok models', async () => {
  const probes = sampleProbes();
  const codex = probes.codex();
  codex.data.push({ model: 'gpt-6-luna', supportedReasoningEfforts: ['low', 'medium'], defaultReasoningEffort: 'medium' });
  codex.config.model_reasoning_effort = 'ultra';
  const lunarConfig = { ...codex.config, model: 'gpt-6-luna' };
  assert.equal(parseCodexCatalog(lunarConfig, codex.data).inheritedEffort, 'medium');
  const grok = probes.grok();
  delete grok.models.availableModels[2]._meta.supportsReasoningEffort;
  grok.models.availableModels.push(
    { modelId: 'grok-low', name: 'Grok Low', _meta: { supportsReasoningEffort: true, reasoningEfforts: [null, { value: 'low' }] } },
    { modelId: 'grok-bad', name: 'Grok Bad', _meta: { supportsReasoningEffort: true, reasoningEfforts: 'high' } },
  );
  const parsedGrok = parseGrokCatalog(grok);
  const parsed = parsedGrok.modelsById.get('grok-4.7');
  assert.equal(parsed.supportsEffort, true);
  assert.deepEqual(parsed.efforts.map(o => o.value), ['low', 'high', 'persistent']);
  assert.equal(parsedGrok.modelsById.get('grok-low').defaultEffort, 'low');
  assert.deepEqual(parsedGrok.modelsById.get('grok-bad').efforts, []);
  const env = {};
  const catalog = new ProviderCatalog({ host: 'codex', env: () => env,
    probes: { ...probes, codex: () => codex, grok: () => grok } });
  await catalog.refreshAll();
  assert.equal(catalog.runtime({ grok: { model: 'grok-low' } })['grok.effort'].value, 'low');
  assert.equal(catalog.runtime({})['codex.effort'].value, 'ultra');
  const luna = catalog.runtime({ codex: { model: 'gpt-6-luna' } })['codex.effort'];
  assert.equal(luna.value, 'medium');
  assert.equal(luna.inheritLabel, 'Codex default (Medium)');
  env.AGENT_MUX_GROK_EFFORT = 'ultra';
  const auto = catalog.runtime({ grok: { model: 'default' } })['grok.effort'];
  assert.equal(auto.value, undefined);
  assert.equal(auto.valueLabel, undefined);
  assert.equal(auto.source, 'unavailable');
  assert.match(auto.warning, /environment override.*ultra.*Auto/);
  const incompatible = catalog.runtime({})['grok.effort'];
  assert.equal(incompatible.value, 'ultra');
  assert.match(incompatible.warning, /environment override.*ultra.*Grok 4.7/);
  assert.equal(catalog.runtime({ grok: { effort: 'high' } })['grok.effort'].warning, undefined);
});

test('ProviderCatalog coalesces probes, applies TTLs, sanitizes errors, and keeps offline settings editable', async t => {
  let now = 1;
  t.mock.method(Date, 'now', () => now);
  const counts = { codex: 0, antigravity: 0, grok: 0 };
  const probes = {
    codex(signal) { counts.codex++; assert.ok(signal instanceof AbortSignal); return sampleProbes().codex(); },
    antigravity() { counts.antigravity++; throw new Error('spawn /private/token ENOENT'); },
    grok() { counts.grok++; throw new Error('cached_token /private/token'); },
  };
  const catalog = new ProviderCatalog({ host: 'codex', probes, env: () => ({}) });
  assert.equal(catalog.runtime({})['codex.fastMode'].supported, undefined);
  await Promise.all([catalog.refreshAll(), catalog.refreshAll({ force: true }), catalog.refresh('grok')]);
  await catalog.refreshAll();
  assert.deepEqual(counts, { codex: 1, antigravity: 1, grok: 1 });
  const info = catalog.runtime({});
  assert.equal(info['codex.fastMode'].supported, true);
  assert.equal(info['codex.fastMode'].inherited, true);
  assert.equal(info['codex.model'].inheritLabel, 'Codex default (GPT-6.3-Astra)');
  assert.match(info['antigravity.model'].providerError, /not found/);
  assert.equal(info['antigravity.model'].options, undefined);
  assert.match(info['grok.effort'].providerError, /Authentication/);
  assert.equal(info['grok.effort'].strictOptions, false);
  assert.equal(info['grok.effort'].supported, undefined);
  assert.ok(info['grok.effort'].options.length);
  assert.doesNotMatch(JSON.stringify(info), /private|token/);
  now += 30_000;
  await catalog.refreshAll();
  assert.deepEqual(counts, { codex: 1, antigravity: 2, grok: 2 });
  now += 270_000;
  await catalog.refreshAll();
  assert.deepEqual(counts, { codex: 2, antigravity: 3, grok: 3 });
  probes.codex = () => { throw new Error('timeout /private/token'); };
  await catalog.refresh('codex', { force: true });
  const offline = catalog.runtime({ codex: { fastMode: true } });
  assert.match(offline['codex.model'].providerError, /timed out/);
  assert.equal(offline['codex.fastMode'].supported, undefined);
  assert.equal(offline['codex.fastMode'].value, true);
});

test('ProviderCatalog resolves plugin, CLI, environment and saved values independently on each host', async () => {
  const env = {};
  const setup = host => new ProviderCatalog({ host, env: () => env, probes: sampleProbes() });
  const a = setup('antigravity'), c = setup('codex');
  await Promise.all([a.refreshAll(), c.refreshAll()]);
  assert.equal(a.runtime({})['codex.model'].inheritLabel, 'Plugin default (GPT-6.3-Astra)');
  assert.equal(c.runtime({})['antigravity.model'].inheritLabel, 'Antigravity default (Gemini Neon)');
  assert.equal(a.runtime({})['grok.model'].inheritLabel, 'Grok default (Grok 4.7)');
  Object.assign(env, { AGENT_MUX_MODEL: 'generic', AGENT_MUX_DEFAULT_EFFORT: 'low',
    AGENT_MUX_CODEX_MODEL: 'slower', AGENT_MUX_CODEX_EFFORT: 'high', AGENT_MUX_GROK_MODEL: 'default' });
  assert.equal(a.effectiveModel('codex', {}), 'generic');
  assert.equal(a.runtime({})['codex.effort'].inheritLabel, 'Env default (Low)');
  assert.equal(a.effectiveModel('antigravity', {}), 'gemini-4-neon');
  assert.equal(c.effectiveModel('antigravity', {}), 'generic');
  assert.equal(c.effectiveModel('codex', {}), 'slower');
  assert.equal(c.runtime({})['codex.fastMode'].supported, false);
  assert.equal(c.runtime({})['codex.effort'].value, 'high');
  assert.equal(c.runtime({})['grok.effort'].supported, false);
  env.AGENT_MUX_AGY_MODEL = 'gemini-4-carbon';
  env.AGENT_MUX_AGY_EFFORT = 'medium';
  for (const catalog of [a, c]) {
    assert.equal(catalog.effectiveModel('antigravity', {}), 'gemini-4-carbon');
    assert.equal(catalog.runtime({})['antigravity.effort'].value, 'medium');
    const info = catalog.runtime({ antigravity: { model: 'gemini-4-neon-xhigh', effort: 'max' } });
    assert.equal(info['antigravity.model'].source, 'plugin');
    assert.equal(info['antigravity.effort'].supported, true);
    assert.match(info['antigravity.effort'].warning, /max.*not supported/);
  }
});

test('SettingsStore validates live options for the proposed model, clears only incompatible effort and accepts resets', async t => {
  const catalog = new ProviderCatalog({ host: 'codex', probes: sampleProbes(), env: () => ({}) });
  const store = new SettingsStore(new StateStore(temporary(t).dataDir), { runtime: values => catalog.runtime(values) });
  const save = patch => store.update({ token: store.token, expectedRevision: store.snapshot().revision, patch });
  save({ codex: { fastMode: true }, grok: { effort: 'custom' } });
  await catalog.refreshAll();
  assert.match(store.snapshot().effective['grok.effort'].warning, /custom/);
  assert.throws(() => save({ codex: { model: 'bad id' } }), /invalid format/);
  assert.throws(() => save({ codex: { model: 'unlisted' } }), /not supported/);
  assert.throws(() => save({ codex: { fastMode: true, model: 'slower' } }), /Fast mode/);
  assert.throws(() => save({ codex: { effort: 'ultra', model: 'slower' } }), /Thinking effort "ultra"/);
  assert.equal(store.get('codex.model'), null);
  save({ codex: { model: 'slower', effort: 'low' }, grok: { model: 'default' } });
  assert.equal(store.get('grok.effort'), null);
  assert.throws(() => save({ grok: { effort: 'high' } }), /not configurable/);
  save({ codex: { model } });
  assert.equal(store.get('codex.effort'), 'low');
  save({ antigravity: { model: 'gemini-4-neon-xhigh', effort: 'xhigh' } });
  const next = save({ antigravity: { model: 'gemini-4-carbon' } });
  assert.equal(next.values.antigravity.effort, null);
  assert.deepEqual(json(store.filePath).settings.antigravity, { model: 'gemini-4-carbon' });
  save({ antigravity: { effort: 'medium' } });
  store.reset({ token: store.token, expectedRevision: store.snapshot().revision, key: 'antigravity.model' });
  assert.equal(store.get('antigravity.effort'), null);
  save({ grok: { effort: 'high', model: 'grok-4.7' } });
  assert.equal(store.get('grok.effort'), 'high');
});

test('SettingsStore persists versioned nested settings, validates complex field types, migrates legacy speed, and fails closed on corrupt files', t => {
  const { dataDir } = temporary(t);
  const store = new StateStore(dataDir);
  const legacyPath = path.join(dataDir, 'new-session-speed.json');
  fs.writeFileSync(legacyPath, JSON.stringify({ fast: true }));

  const sections = [
    { id: 'codex', title: 'Codex', description: 'Codex defaults' },
    { id: 'advanced', title: 'Advanced', description: 'Complex settings' },
  ];
  const fields = [
    { key: 'codex.fastMode', section: 'codex', title: 'Fast mode', description: 'Fast tier', type: 'boolean', nullable: true, default: null, appliesTo: 'newSessions' },
    { key: 'codex.effort', section: 'codex', title: 'Effort', description: 'Effort', type: 'enum', nullable: true, default: null, options: ['xhigh', 'max', 'ultra'], appliesTo: 'newSessions' },
    {
      key: 'advanced.retries', section: 'advanced', title: 'Retries', description: 'Retry count', type: 'integer', nullable: false, default: 2,
      constraints: { min: 0, max: 5 }, appliesTo: 'immediate',
    },
    { key: 'advanced.tags', section: 'advanced', title: 'Tags', description: 'Tag list', type: 'stringList', nullable: false, default: [], constraints: { maxItems: 3 }, appliesTo: 'immediate' },
    {
      key: 'advanced.rules', section: 'advanced', title: 'Rules', description: 'Nested map', type: 'object', nullable: false, default: {}, appliesTo: 'immediate',
      validate(value, { values }) {
        if (value.requireFast && values.codex?.fastMode !== true) throw new Error('Rules require fast mode.');
      },
    },
  ];
  const settings = new SettingsStore(store, { sections, fields });
  const initial = settings.snapshot();
  assert.equal(initial.schemaVersion, SETTINGS_SCHEMA_VERSION);
  assert.equal(initial.exists, false);
  assert.equal(initial.values.codex.fastMode, true);
  assert.equal(initial.effective['codex.fastMode'].customized, true);

  // Nested multi-field patch migrates legacy file and persists clean JSON.
  const updated = settings.update({
    token: initial.token,
    expectedRevision: initial.revision,
    patch: {
      codex: { effort: 'max' },
      advanced: { retries: 4, tags: ['a', 'b'], rules: { requireFast: true } },
    },
  });
  assert.equal(updated.exists, true);
  assert.ok(!fs.existsSync(legacyPath));
  assert.deepEqual(updated.values, {
    codex: { fastMode: true, effort: 'max' },
    advanced: { retries: 4, tags: ['a', 'b'], rules: { requireFast: true } },
  });

  // Preserve unknown/future keys when editing settings.json externally and updating again.
  const disk = json(settings.filePath);
  disk.settings.futureSection = { enabled: true };
  fs.writeFileSync(settings.filePath, JSON.stringify(disk, null, 2) + '\n');
  const reloaded = settings.snapshot();
  assert.notEqual(reloaded.revision, updated.revision);

  // Stale revision and bad token are rejected; cross-field and schema errors are atomic.
  assert.throws(() => settings.update({ token: reloaded.token, expectedRevision: updated.revision, patch: { codex: { fastMode: false } } }), /REVISION_CONFLICT/);
  assert.throws(() => settings.update({ token: 'wrong', expectedRevision: reloaded.revision, patch: { codex: { fastMode: false } } }), /Refresh settings/);
  assert.throws(() => settings.update({ token: reloaded.token, expectedRevision: reloaded.revision, patch: { advanced: { retries: 9 } } }), /at most 5/);
  assert.throws(() => settings.update({ token: reloaded.token, expectedRevision: reloaded.revision, patch: { codex: { fastMode: false }, advanced: { rules: { requireFast: true } } } }), /require fast mode/);
  assert.throws(() => settings.update({ token: reloaded.token, expectedRevision: reloaded.revision, patch: JSON.parse('{"__proto__":{"polluted":true}}') }), /Forbidden/);
  assert.throws(() => settings.update({ token: reloaded.token, expectedRevision: reloaded.revision, patch: { codex: { fastMode: true }, 'codex.fastMode': false } }), /Duplicate setting/);

  const afterSectionReset = settings.reset({ token: reloaded.token, expectedRevision: reloaded.revision, section: 'advanced' });
  assert.deepEqual(afterSectionReset.values.advanced, { retries: 2, tags: [], rules: {} });
  assert.equal(afterSectionReset.values.codex.fastMode, true);
  assert.deepEqual(json(settings.filePath).settings.futureSection, { enabled: true });

  const afterKeyReset = settings.reset({ token: afterSectionReset.token, expectedRevision: afterSectionReset.revision, key: 'codex.fastMode' });
  assert.equal(afterKeyReset.values.codex.fastMode, null);
  assert.equal(afterKeyReset.values.codex.effort, 'max');

  // Corrupt JSON and future schemaVersion fail closed without overwriting the file.
  fs.writeFileSync(settings.filePath, '{ broken json');
  const broken = settings.snapshot();
  assert.equal(broken.writable, false);
  assert.match(broken.readError, /Unable to read settings\.json/);
  assert.throws(() => settings.update({ token: broken.token, expectedRevision: broken.revision, patch: { codex: { fastMode: true } } }), /Unable to read/);
  assert.equal(read(settings.filePath), '{ broken json');

  fs.writeFileSync(settings.filePath, JSON.stringify({ schemaVersion: SETTINGS_SCHEMA_VERSION + 1, settings: {} }));
  const newer = settings.snapshot();
  assert.equal(newer.writable, false);
  assert.match(newer.readError, /newer schemaVersion/);

  // Symlinked settings.json is refused.
  fs.unlinkSync(settings.filePath);
  const target = path.join(dataDir, 'other.json');
  fs.writeFileSync(target, JSON.stringify({ schemaVersion: 1, settings: {} }));
  fs.symlinkSync(target, settings.filePath);
  const linked = settings.snapshot();
  assert.equal(linked.writable, false);
  assert.match(linked.readError, /symlinks/);
});

function settingsDom() {
  const { code } = transformSync(read(new URL('../ui-src/settings-panel.ts', import.meta.url)), { loader: 'ts', format: 'cjs' });
  const nodes = new Map();
  const makeEl = () => ({
    hidden: false, disabled: false, open: false, innerHTML: '', textContent: '', title: '',
    listeners: {},
    classList: { classes: new Set(), toggle(name, force) { force ? this.classes.add(name) : this.classes.delete(name); } },
    contains: () => false,
    querySelectorAll: () => [],
    showModal() { this.open = true; },
    close() { this.open = false; this.onclose?.(); },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    emit(type, event) { this.listeners[type](event); },
  });
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, makeEl());
    return nodes.get(id);
  };
  const document = { getElementById: get, activeElement: null };
  const module = {};
  runInNewContext(code, { module, document });
  return { get, settingsPanel: module.exports.settingsPanel };
}

test('settingsPanel displays all subagents, Configure jumps, dynamic selects, model resets, offline edits and Refresh', async t => {
  const { get, settingsPanel } = settingsDom();
  const probes = sampleProbes();
  probes.codex = () => { throw new Error('ENOENT'); };
  const catalog = new ProviderCatalog({ host: 'codex', env: () => ({}), probes });
  const settings = new SettingsStore(new StateStore(temporary(t).dataDir), {
    fields: providerFields('codex'), runtime: values => catalog.runtime(values),
  });
  settings.setSystem('antigravity.effort', 'xhigh');
  settings.setSystem('grok.model', 'default');
  settings.setSystem('codex.effort', 'custom');
  const calls = [];
  const panel = settingsPanel(async args => {
    calls.push(structuredClone(args));
    if (args.action === 'read') await catalog.refreshAll({ force: args.refresh });
    return settings.ui(args);
  }, () => {});
  const content = get('settings-content');
  const refresh = get('settings-refresh');
  const click = (selector, dataset) => content.emit('click', {
    target: { closest: sel => sel === selector ? { dataset } : null },
  });
  const jump = settingsSection => click('[data-settings-section]', { settingsSection });
  panel.open();
  await tick();
  assert.match(content.innerHTML, /Subagent models &amp; thinking effort/);
  assert.ok(content.innerHTML.indexOf('provider-summary') < content.innerHTML.indexOf('providers.combine'));
  for (const name of ['GPT · Codex', 'Gemini · Antigravity', 'Grok']) assert.ok(content.innerHTML.includes(name));
  assert.equal(content.innerHTML.match(/>Configure<\/button>/g).length, 3);
  assert.match(content.innerHTML, /Not configurable/);
  assert.match(content.innerHTML, /Extra High/);

  jump('antigravity');
  assert.match(content.innerHTML, /<select class="setting-select".*data-setting-key="antigravity.model"/);
  assert.match(content.innerHTML, /Antigravity default \(Gemini Neon\)/);
  assert.match(content.innerHTML, /value="xhigh" selected>Extra High/);
  content.emit('change', { target: { closest: () => ({ dataset: { settingKey: 'antigravity.model' }, value: 'gemini-4-carbon' }) } });
  await tick();
  assert.equal(settings.get('antigravity.effort'), null);
  assert.doesNotMatch(content.innerHTML, /value="xhigh"/);
  assert.match(get('settings-notice').textContent, /Thinking effort reset to default/);

  jump('grok');
  assert.match(content.innerHTML, /Thinking effort is not configurable for Auto/);
  jump('codex');
  assert.match(content.innerHTML, /CLI not found/);
  assert.match(content.innerHTML, /data-setting-draft="codex.model"/);
  assert.match(content.innerHTML, /data-setting-save="codex.model"/);
  assert.match(content.innerHTML, /custom \(saved\)/);
  const draft = { dataset: { settingDraft: 'codex.model' }, value: 'my-custom-model' };
  content.querySelectorAll = () => [draft];
  for (const value of ['my-custom-model', '']) {
    draft.value = value;
    click('[data-setting-save]', { settingSave: 'codex.model' });
    await tick();
    assert.equal(settings.get('codex.model'), value || null);
  }

  probes.codex = sampleProbes().codex;
  refresh.onclick();
  assert.equal(refresh.disabled, true);
  await tick();
  assert.equal(refresh.disabled, false);
  assert.deepEqual(calls.at(-1), { action: 'read', refresh: true });
  assert.match(content.innerHTML, /Codex · GPT-6.3-Astra/);
  assert.match(content.innerHTML, /Check override/);
  assert.match(content.innerHTML, /custom \(unsupported\)/);
  assert.match(content.innerHTML, /Inheriting Fast from your Codex configuration/);
});

test('settingsPanel labels offline defaults and overrides and explains Fast mode resets on model changes', async t => {
  const { get, settingsPanel } = settingsDom();
  const env = { AGENT_MUX_CODEX_MODEL: model, AGENT_MUX_CODEX_EFFORT: 'xhigh' };
  const probes = sampleProbes();
  delete probes.codex;
  delete probes.grok;
  const catalog = new ProviderCatalog({ host: 'codex', probes, env: () => env });
  const settings = new SettingsStore(new StateStore(temporary(t).dataDir), {
    fields: providerFields('codex'), runtime: values => catalog.runtime(values),
  });
  settings.setSystem('antigravity.model', 'gemini-4-neon');
  const panel = settingsPanel(async args => {
    if (args.action === 'read') await catalog.refreshAll({ force: args.refresh });
    return settings.ui(args);
  }, () => {});
  const content = get('settings-content');
  const jump = settingsSection => get('settings-sections').emit('click', {
    target: { closest: () => ({ dataset: { settingsSection } }) },
  });
  panel.open();
  await tick();
  assert.match(content.innerHTML, /class="tag info"[^>]*>Saved override/);
  assert.match(content.innerHTML, /class="tag warning"[^>]*>Unavailable/);
  jump('codex');
  assert.match(content.innerHTML, /Env · gpt-6.3-astra/);
  assert.match(content.innerHTML, /Env · Extra High/);
  assert.match(content.innerHTML, /Unable to read models from the CLI/);
  assert.doesNotMatch(content.innerHTML, />Unavailable</);
  jump('providers');
  settings.setSystem('codex.fastMode', true);
  settings.setSystem('codex.effort', 'ultra');
  settings.setSystem('antigravity.effort', 'invalid');
  probes.codex = sampleProbes().codex;
  get('settings-refresh').onclick();
  await tick();
  assert.match(content.innerHTML, /class="tag warning"[^>]*>Check override/);
  jump('codex');
  content.emit('change', { target: { closest: () => ({ dataset: { settingKey: 'codex.model' }, value: 'slower' }) } });
  await tick();
  assert.equal(settings.get('codex.fastMode'), null);
  assert.equal(settings.get('codex.effort'), null);
  assert.match(get('settings-notice').textContent, /Thinking effort and Fast mode reset to default/);
  // Resetting the model also removes an incompatible explicit Standard choice.
  env.AGENT_MUX_CODEX_MODEL = 'slower';
  const saved = settings.update({ token: settings.token, expectedRevision: settings.snapshot().revision,
    patch: { codex: { model, fastMode: false } } });
  const reset = settings.reset({ token: settings.token, expectedRevision: saved.revision, key: 'codex.model' });
  assert.equal(reset.values.codex.fastMode, null);
});

test('settingsPanel renders schema controls, saves Fast mode, handles conflicts and disables unsupported options', async () => {
  const { get, settingsPanel } = settingsDom();
  const calls = [];
  let changed = 0;
  let state = {
    schemaVersion: 1, revision: 'rev-1', token: 'tok-1', filePath: '/data/settings.json', exists: false, writable: true,
    sections: [{ id: 'codex', title: 'Codex', description: 'Codex defaults' }],
    fields: [{
      key: 'codex.fastMode', section: 'codex', title: 'Fast mode', description: 'Fast tier',
      type: 'boolean', nullable: true, default: null, appliesTo: 'newSessions',
      ui: { control: 'segmented', labels: { inherit: 'Codex default', off: 'Standard', on: 'Fast' } },
    }],
    values: { codex: { fastMode: null } },
    effective: { 'codex.fastMode': { stored: null, customized: false, value: true, source: 'codex', inherited: true, supported: true, model: 'gpt-6.3-astra' } },
  };
  let nextError;
  const panel = settingsPanel(async args => {
    calls.push(args);
    if (nextError) {
      const err = nextError;
      nextError = undefined;
      throw err;
    }
    if (args.action === 'update') {
      state = {
        ...state, revision: 'rev-2', exists: true,
        values: { codex: { fastMode: args.patch.codex.fastMode } },
        effective: { 'codex.fastMode': { ...state.effective['codex.fastMode'], stored: args.patch.codex.fastMode, customized: args.patch.codex.fastMode !== null, source: args.patch.codex.fastMode === null ? 'codex' : 'plugin' } },
      };
    }
    if (args.action === 'reset') {
      state = {
        ...state, revision: 'rev-3',
        values: { codex: { fastMode: null } },
        effective: { 'codex.fastMode': { ...state.effective['codex.fastMode'], stored: null, customized: false, source: 'codex' } },
      };
    }
    return structuredClone(state);
  }, () => { changed++; });

  panel.open();
  await tick();
  assert.equal(get('settings-dialog').open, true);
  assert.equal(get('settings-path').textContent, '/data/settings.json');
  assert.match(get('settings-content').innerHTML, /Codex · Fast/);
  assert.equal(get('settings-reset-section').disabled, true);

  // Select Fast in the segmented control.
  const fastBtn = { disabled: false, dataset: { settingKey: 'codex.fastMode', settingValue: 'true' } };
  get('settings-content').emit('click', { target: { closest: sel => sel === '[data-setting-key][data-setting-value]' ? fastBtn : null } });
  await tick();
  assert.deepEqual(structuredClone(calls.at(-1)), { action: 'update', patch: { codex: { fastMode: true } }, token: 'tok-1', expectedRevision: 'rev-1' });
  assert.equal(changed, 1);
  assert.equal(get('settings-reset-section').disabled, false);
  assert.match(get('settings-content').innerHTML, /Saved override/);

  // Revision conflict reloads latest values and surfaces an error notice.
  nextError = new Error('REVISION_CONFLICT. Refresh settings before saving');
  const offBtn = { disabled: false, dataset: { settingKey: 'codex.fastMode', settingValue: 'false' } };
  get('settings-content').emit('click', { target: { closest: sel => sel === '[data-setting-key][data-setting-value]' ? offBtn : null } });
  await tick();
  await tick();
  assert.equal(calls.at(-1).action, 'read');
  assert.match(get('settings-notice').textContent, /Reloaded latest values/);

  // Reset key returns to default.
  const resetBtn = { dataset: { settingReset: 'codex.fastMode' } };
  get('settings-content').emit('click', { target: { closest: sel => sel === '[data-setting-reset]' ? resetBtn : null } });
  await tick();
  assert.deepEqual(structuredClone(calls.at(-1)), { action: 'reset', key: 'codex.fastMode', token: 'tok-1', expectedRevision: 'rev-2' });
  assert.equal(changed, 2);

  // Unsupported model disables Fast/Standard while keeping Codex default clickable.
  state = {
    ...state,
    effective: { 'codex.fastMode': { stored: null, customized: false, value: false, source: 'unavailable', supported: false, model: 'other', disabledReason: 'Not supported by other.' } },
  };
  panel.refresh();
  await tick();
  assert.match(get('settings-content').innerHTML, /Unavailable/);
  assert.match(get('settings-content').innerHTML, /data-setting-value="true" disabled/);
  assert.doesNotMatch(get('settings-content').innerHTML, /data-setting-value="null" disabled/);
});

test('DaemonClient upgrades an idle stale daemon automatically without disturbing a busy daemon', async t => {
  const { spawn } = await import('node:child_process');
  const { dataDir, root } = temporary(t);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const fakeScript = path.join(root, 'fake-old-daemon.mjs');
  const busyFlag = path.join(root, 'busy');
  fs.writeFileSync(fakeScript, `
    import fs from 'node:fs';
    import net from 'node:net';
    import path from 'node:path';
    const dataDir = process.argv[2];
    const busyFlag = process.argv[3];
    const sock = path.join(dataDir, 'daemon.sock');
    const pidFile = path.join(dataDir, 'daemon.pid');
    const server = net.createServer(socket => {
      socket.setEncoding('utf8');
      let buf = '';
      socket.on('data', chunk => {
        const lines = (buf + chunk).split('\\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const { id, method } = JSON.parse(line);
          if (method === 'health') {
            const activeWorkers = fs.existsSync(busyFlag) ? 1 : 0;
            socket.write(JSON.stringify({ id, result: { ok: true, pid: process.pid, activeWorkers } }) + '\\n');
          } else {
            socket.write(JSON.stringify({ id, error: { code: -32601, message: 'Unknown method: ' + method } }) + '\\n');
          }
        }
      });
    });
    fs.writeFileSync(pidFile, String(process.pid) + '\\n');
    server.listen(sock);
    const stop = () => {
      server.close();
      fs.rmSync(sock, { force: true });
      fs.rmSync(pidFile, { force: true });
      process.exit(0);
    };
    process.once('SIGTERM', stop);
  `);

  // Start the fake older daemon in busy mode (activeWorkers: 1).
  fs.writeFileSync(busyFlag, '1');
  const old = spawn(process.execPath, [fakeScript, dataDir, busyFlag], { stdio: 'ignore' });
  t.after(() => { try { old.kill('SIGKILL'); } catch {} });
  for (let i = 0; i < 100 && !fs.existsSync(path.join(dataDir, 'daemon.sock')); i++) await sleep(20);

  const client = new DaemonClient({ dataDir });
  t.after(async () => {
    client.close();
    await stopDaemon(dataDir);
  });

  // While busy, the client must NOT kill the older daemon.
  const busyHealth = await client.call('health');
  assert.equal(busyHealth.pid, old.pid);
  assert.equal(busyHealth.activeWorkers, 1);
  await assert.rejects(client.call('uiSettings', { action: 'read' }), /Unknown method: uiSettings/);
  assert.equal(old.exitCode, null);

  // Once idle, the next call upgrades seamlessly to the current daemon.
  fs.rmSync(busyFlag, { force: true });
  const settings = await client.call('uiSettings', { action: 'read' });
  assert.equal(settings.schemaVersion, SETTINGS_SCHEMA_VERSION);
  const upgraded = await client.call('health');
  assert.notEqual(upgraded.pid, old.pid);
  assert.ok(upgraded.fingerprint);
});
