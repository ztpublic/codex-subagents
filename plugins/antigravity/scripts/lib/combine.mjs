import { combineProviders, providerOptions } from './settings.mjs';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './config.mjs';
import { setWaiting } from './combine-guard.mjs';
import {
  cleanupWorktree, createWorktreeAt, getWorktreeDiff, inspectGitWorkspace, mergeWorktree, snapshotWorktreeChanges,
} from './worktrees.mjs';

// Both plugins ship this module so each can be installed on its own.
const legacyPair = ['codex', 'antigravity'];
const done = slot => ['completed', 'failed', 'cancelled'].includes(slot.status);
const closed = run => ['cleaned', 'cancelled'].includes(run.status);
const text = value => typeof value === 'string' ? value.trim() : '';

export function normalizeCombineReport(input) {
  const files = input?.filesChanged ?? input?.files_changed;
  return {
    summary: text(input?.summary), approach: text(input?.approach), verification: text(input?.verification),
    filesChanged: [...new Set(Array.isArray(files) ? files.map(text).filter(Boolean) : [])],
    caveats: text(input?.caveats),
  };
}

export function parseCombineReport(output) {
  const raw = text(output);
  const json = raw.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i)?.[1] ?? raw;
  try {
    const input = JSON.parse(json);
    if (typeof input?.summary === 'number') input.summary = String(input.summary);
    if (typeof input?.summary === 'string') return normalizeCombineReport(input);
  } catch { /* A plain text answer is still usable. */ }
  return normalizeCombineReport({ summary: raw });
}

function instructions(mode) {
  return [
    mode === 'readonly'
      ? 'Read-only analysis. Do not create, edit or delete files.'
      : 'Work only in your assigned isolated checkout. Leave changes there. Never push or edit the source checkout.',
    'Work independently without delegating. Do not inspect other workers or private plugin state.',
    'Give your answer in summary, including important supporting evidence. Use approach, verification, filesChanged (relative paths) and caveats for relevant details.',
  ].join('\n');
}

function workerPrompt(run) {
  const ids = JSON.stringify({ combineId: run.combineId, token: run.nativeToken });
  const edit = run.mode === 'worktree';
  const hub = run.host === 'codex' ? 'AgentMux hub' : 'call_mcp_tool on agent-mux_hub';
  return [
    run.task, '', instructions(run.mode),
    'Use ' + hub + ' for the following protocol. Keep the token private.',
    edit
      ? 'Before working, call combine_claim_worktree with ' + ids + '. Use only its worktreePath at ' + run.baseCommit + '.'
      : 'Workspace: ' + run.workspace,
    'Call combine_submit with ' + ids + ' and your report fields' + (edit ? ' plus workspacePath set to worktreePath.' : '.'),
    'On failure submit status="failed" and a brief error. End with only SUBMITTED or FAILED.',
  ].join('\n');
}

function checkNative(run, token) {
  if (!run.nativeToken || !run.providers.includes(run.host)) throw new Error('No native worker in this Combine run.');
  const expected = Buffer.from(run.nativeToken);
  const provided = Buffer.from(typeof token === 'string' ? token : '');
  if (!provided.length || expected.length !== provided.length || !timingSafeEqual(expected, provided)) throw new Error('Invalid Combine token.');
  if (closed(run) || done(run[run.host])) throw new Error('Native submissions are closed.');
}

function redact(run, value) {
  const secrets = [run.nativeToken, ...run.providers.flatMap(p => [run[p].threadId, run[p].turnId])].filter(Boolean);
  const clean = str => {
    for (const secret of secrets) str = str.replaceAll(secret, '<redacted>');
    for (const p of run.paths) str = str.replaceAll(p, '<worktree>');
    return str;
  };
  if (typeof value === 'string') return clean(value);
  const report = normalizeCombineReport(value);
  for (const [key, field] of Object.entries(report)) report[key] = Array.isArray(field) ? field.map(clean) : clean(field);
  return report;
}

// Serialize mutations, never waits. A native submission, cancellation or worker
// failure must be able to wake every waiter, including a reconnected MCP client.
export class Combine {
  #dashboardIndex;

  constructor({ dataDir, runAgent, host = 'codex', settings, worktreeOperations = new Map(), prepare = opts => opts }) {
    this.root = path.join(dataDir, 'combine');
    this.host = host;
    this.settings = settings;
    this.prepare = prepare;
    this.runAgent = runAgent;
    this.worktreeOperations = worktreeOperations;
    this.workers = new Map();
    this.active = new Set();
    this.locks = new Map();
    this.waiters = new Set();
  }

  // Keep the daemon and its hook guard alive if the native worker finishes last.
  activeCount() { return this.active.size; }

  #index(run) {
    const { combineId, hostConversationId, title, status, createdAt, workspace } = run;
    this.#dashboardIndex.set(combineId, { hostConversationId, row: { combineId, title, status, createdAt, workspace, workflow: 'combine' } });
  }

  // Dashboard reads must never call #load or combineWait. Those reconcile
  // workers, update hook markers and seal or remove worktrees. Index just the
  // selector fields once per daemon and read only the chosen report on polls.
  dashboard(hostConversationId, selected) {
    if (!this.#dashboardIndex) {
      this.#dashboardIndex = new Map();
      if (fs.existsSync(this.root)) {
        for (const dir of fs.readdirSync(this.root, { withFileTypes: true })) {
          if (!dir.isDirectory() || dir.name === 'waiting') continue;
          try {
            const run = JSON.parse(fs.readFileSync(this.#file(dir.name), 'utf8'));
            if (run.host === this.host && run.combineId === dir.name) this.#index(run);
          } catch { /* Incomplete or unreadable runs must not hide other runs. */ }
        }
      }
    }
    const combines = [...this.#dashboardIndex.values()]
      .filter(entry => !hostConversationId || hostConversationId === entry.hostConversationId)
      .map(entry => entry.row).sort((a, b) => String(b.createdAt).localeCompare(a.createdAt));
    if (!selected) return { combines };
    const row = combines.find(item => item.combineId === selected);
    if (!row) throw new Error('Unknown Combine run.');
    const run = JSON.parse(fs.readFileSync(this.#file(selected), 'utf8'));
    if (run.host !== this.host || run.combineId !== selected ||
        (hostConversationId && hostConversationId !== run.hostConversationId)) throw new Error('Unknown Combine run.');
    run.providers ??= legacyPair;
    // Before sealing, active checkout paths have not yet entered run.paths.
    run.paths = [...(run.paths || []), ...run.providers.flatMap(p => {
      const wt = run[p].worktree;
      return wt ? [wt.workerCwd, wt.worktreeRoot, wt.branchName].filter(Boolean) : [];
    })].sort((a, b) => b.length - a.length);
    const clip = value => value.length > 3000 ? value.slice(0, 2999) + '…' : value;
    const workers = run.providers.map(provider => {
      const { status, model, effort, report, error } = run[provider];
      const snap = run.snapshots?.[provider];
      const worker = { name: provider, provider, isHost: provider === run.host, status, model, effort };
      if (run.status !== 'running') {
        if (snap?.commit) worker.hasSnapshot = true;
        if (snap?.diffStat) worker.diffStat = clip(snap.diffStat);
        if (run.landed?.provider === provider) worker.landed = true;
        if (error) worker.error = clip(redact(run, error));
        if (report) {
          const clean = redact(run, report);
          worker.handoff = Object.fromEntries(Object.entries(clean).map(([key, value]) =>
            [key, Array.isArray(value) ? value.slice(0, 30).map(file => file.slice(0, 250)) : clip(value)]));
          if (!worker.handoff.filesChanged?.length && snap?.changedFiles?.length) {
            worker.handoff.filesChanged = snap.changedFiles.slice(0, 30).map(file => file.slice(0, 250));
          }
        } else if (snap?.changedFiles?.length) {
          worker.filesChanged = snap.changedFiles.slice(0, 30).map(file => file.slice(0, 250));
        }
      }
      return worker;
    });
    return { combines, combine: { ...row, mode: run.mode, workspace: run.workspace,
      goal: clip(run.task), baseCommit: run.baseCommit, landedProvider: run.landed?.provider,
      landedStrategy: run.landed?.strategy, landedAt: run.landed?.landedAt, workers } };
  }

  async close() {
    for (const notify of this.waiters) notify(null);
    const workers = [...this.workers.values()];
    for (const worker of workers) worker.controller.abort();
    await Promise.allSettled(workers.map(worker => worker.result));
    await Promise.allSettled(this.locks.values());
  }

  #file(id) {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
      throw new Error('Invalid Combine ID.');
    }
    return path.join(this.root, id, 'run.json');
  }

  #load(id) {
    const file = this.#file(id);
    if (!fs.existsSync(file)) throw new Error('Unknown Combine run: ' + id);
    const run = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (run.host !== this.host) throw new Error('This Combine run belongs to another host.');
    run.providers ??= legacyPair;
    if (run.status === 'running') {
      let changed = false;
      for (const p of run.providers) {
        if (p === this.host || done(run[p]) || this.workers.has(id + '/' + p)) continue;
        run[p].status = 'failed';
        run[p].error = 'Daemon restarted before the worker finished.';
        changed = true;
      }
      if (changed) this.#save(run);
      else if (!this.active.has(id)) this.#track(run, true);
    }
    return run;
  }

  #track(run, running) {
    setWaiting(this.root, run.hostConversationId, run.combineId, running);
    if (running) this.active.add(run.combineId);
    else this.active.delete(run.combineId);
  }

  #save(run) {
    if (run.status === 'running' && run.providers.every(p => done(run[p]))) run.status = 'ready';
    const file = this.#file(run.combineId);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    atomicWrite(file, JSON.stringify(run, null, 2) + '\n');
    if (this.#dashboardIndex) this.#index(run);
    this.#track(run, run.status === 'running');
    if (run.status !== 'running') for (const notify of this.waiters) notify(run.combineId);
  }

  async #locked(id, operation) {
    const previous = this.locks.get(id);
    const result = (previous ?? Promise.resolve()).catch(() => {}).then(() => operation(this.#load(id)));
    this.locks.set(id, result);
    try {
      return await result;
    } finally {
      if (this.locks.get(id) === result) this.locks.delete(id);
    }
  }

  #checkout(run, group, provider) {
    return createWorktreeAt({
      repoRoot: run.repoRoot, baseCommit: run.baseCommit, relativeSubdir: run.relativeSubdir,
      branchName: 'combine/' + run.combineId.slice(0, 8) + '/' + group + '-' + provider,
      worktreeRoot: path.join(this.root, run.combineId, group, provider),
    });
  }

  async combineStart({ workspace, task, title, mode = 'worktree', model, effort, hostConversationId, providers: requested }) {
    if (!workspace || !path.isAbsolute(workspace) || !fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('An existing absolute workspace directory is required.');
    }
    if (!text(task) || task.length > 32000) throw new Error('Task must contain 1–32000 characters.');
    if (!['worktree', 'readonly'].includes(mode)) throw new Error('Expected mode worktree or readonly.');
    if (hostConversationId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(hostConversationId)) {
      throw new Error('Invalid host conversation ID.');
    }
    const providers = combineProviders(requested ?? this.settings?.get('providers.combine') ?? legacyPair);
    const native = providers.includes(this.host);
    const external = providers.filter(p => p !== this.host);
    const combineId = randomUUID();
    const run = {
      combineId, title: text(title || task.split('\n')[0]).slice(0, 120), task, workspace, hostConversationId,
      mode, status: 'running', baseCommit: null, createdAt: new Date().toISOString(), paths: [],
      host: this.host, providers,
      ...(native && { nativeToken: randomBytes(16).toString('hex'), [this.host]: { status: 'pending' } }),
    };
    // Legacy model/effort overrides belong to the original external provider.
    // Never send a Codex or agy model identifier to Grok in a mixed run.
    for (const provider of external) {
      const overrides = external.length === 1 || provider !== 'grok' ? { model, effort } : {};
      const options = providerOptions(this.settings, provider, overrides);
      run[provider] = { status: 'working', ...this.prepare(options, provider) };
    }
    let dirtySourceWarning;
    try {
      if (mode === 'worktree') {
        const source = await inspectGitWorkspace(workspace);
        if (!source.headCommit) throw new Error('Combine requires a Git repository with an initial commit. Use readonly for analysis.');
        run.repoRoot = source.repoRoot;
        run.baseCommit = source.headCommit;
        run.relativeSubdir = source.relativeSubdir;
        if (source.isDirty) dirtySourceWarning = 'All workers start at HEAD and exclude uncommitted edits. Landing requires a clean source checkout.';
        for (const provider of external) run[provider].worktree = await this.#checkout(run, 'work', provider);
      }
      this.#save(run);
    } catch (error) {
      for (const p of external) if (run[p].worktree) await cleanupWorktree({ ...run[p].worktree, bestEffort: true });
      throw error;
    }
    for (const provider of external) this.#launch(run, provider);

    return {
      combineId, title: run.title, mode, providers, baseCommit: run.baseCommit,
      ...(native && { nativeToken: run.nativeToken, workerPrompt: workerPrompt(run) }),
      ...(dirtySourceWarning && { dirtySourceWarning }),
      nextStep: native
        ? 'Launch one fresh ' + this.host + ' subagent with workerPrompt. Wait for it and call combine_wait.'
        : 'All selected workers have launched. Call combine_wait now.',
    };
  }

  #launch(run, provider) {
    const { combineId, task, mode } = run;
    const { model, effort, worktree } = run[provider];
    const key = combineId + '/' + provider;
    const controller = new AbortController();
    const result = Promise.resolve().then(() => this.runAgent({
      workspace: worktree?.workerCwd ?? run.workspace, mode, model, effort, provider, signal: controller.signal,
      task, instructions: instructions(mode),
      message: [task, '', instructions(mode),
        provider === 'antigravity' ? 'Use agent_mux_board workspace_search for file searches and native file tools for the rest.' : '',
        'Never invoke a terminal. Return only one JSON object with the report fields.',
      ].join('\n'),
    })).then(({ text, threadId, turnId, model: selectedModel, effort: selectedEffort }) => {
      const report = parseCombineReport(text);
      if (!report.summary) throw new Error('Worker returned an empty report.');
      return { status: 'completed', threadId, turnId, model: selectedModel ?? model, effort: selectedEffort ?? effort, report };
    }).catch(error => ({ status: 'failed', error: text(error?.message) || 'Worker failed.' }));
    this.workers.set(key, { controller, result });
    result.then(completion => this.#locked(combineId, current => {
      if (closed(current)) return;
      Object.assign(current[provider], completion);
      this.#save(current);
    })).catch(error => {
      console.error('Combine completion could not be saved:', error.message);
      for (const notify of this.waiters) notify(combineId, error);
      try { this.#track(run, false); } catch { this.active.delete(combineId); }
    }).finally(() => this.workers.delete(key));
  }

  combineClaimWorktree({ combineId, token }) {
    return this.#locked(combineId, async run => {
      checkNative(run, token);
      if (run.mode === 'readonly') throw new Error('Read-only runs have no worktrees.');
      const native = run[this.host];
      if (!native.worktree) {
        native.worktree = await this.#checkout(run, 'work', this.host);
        native.status = 'working';
        this.#save(run);
      }
      const { worktreeRoot, workerCwd, baseCommit } = native.worktree;
      return { combineId, worktreeRoot, worktreePath: workerCwd, baseCommit, relativeSubdir: run.relativeSubdir };
    });
  }

  async #captureNative(run, workspacePath) {
    const native = run[this.host];
    const claimed = native.worktree;
    if (claimed && (!workspacePath || workspacePath === claimed.workerCwd || workspacePath === claimed.worktreeRoot)) return;
    if (!workspacePath || !fs.statSync(workspacePath, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('Submit only the isolated checkout returned by combine_claim_worktree.');
    }
    const submitted = fs.realpathSync(workspacePath);
    if (claimed && [claimed.workerCwd, claimed.worktreeRoot].some(p => fs.existsSync(p) && fs.realpathSync(p) === submitted)) return;
    // Antigravity can provide a temporary isolated share/branch checkout.
    // Capture it before that subagent exits and the host removes its checkout.
    if (this.host !== 'antigravity' || claimed) throw new Error('Submit only the isolated checkout returned by combine_claim_worktree.');
    const source = await inspectGitWorkspace(submitted);
    if (!source.repoRoot || fs.realpathSync(source.repoRoot) === fs.realpathSync(run.repoRoot)) {
      throw new Error('Submit an isolated worktree, not the main repository.');
    }
    const staging = await this.#checkout(run, 'work', this.host);
    try {
      await snapshotWorktreeChanges({ sourceDir: source.repoRoot, targetWorktreeRoot: staging.worktreeRoot, baseCommit: run.baseCommit });
      native.worktree = staging;
      run.paths.push(source.repoRoot, workspacePath);
    } catch (error) {
      await cleanupWorktree(staging);
      throw error;
    }
  }

  combineSubmit({ combineId, token, workspacePath, status = 'completed', error, ...fields }) {
    return this.#locked(combineId, async run => {
      checkNative(run, token);
      if (!['completed', 'failed'].includes(status)) throw new Error('Expected completed or failed status.');
      const native = run[this.host];
      if (status === 'completed') {
        native.report = normalizeCombineReport(fields);
        if (!native.report.summary) throw new Error('A summary is required.');
        if (run.mode === 'worktree') await this.#captureNative(run, workspacePath);
      } else {
        native.error = text(error) || 'Native worker failed.';
      }
      native.status = status;
      this.#save(run);
      return { combineId, submitted: true, status };
    });
  }

  async combineWait({ combineId, maxDiffBytes = 24000 }, signal) {
    const run = this.#load(combineId);
    if (run.status === 'running') {
      signal?.throwIfAborted();
      await new Promise((resolve, reject) => {
        const notify = (id, error) => {
          if (id !== null && id !== combineId) return;
          this.waiters.delete(notify);
          signal?.removeEventListener('abort', abort);
          if (error) reject(error);
          else if (id === null) reject(new Error('Combine wait interrupted.'));
          else resolve();
        };
        const abort = () => notify(null);
        this.waiters.add(notify);
        signal?.addEventListener('abort', abort, { once: true });
      });
    }
    return this.#locked(combineId, async current => {
      if (closed(current)) return { combineId, status: current.status };
      const { providers } = current;
      if (!providers.every(p => done(current[p]))) throw new Error('All workers must finish before review.');
      if (!current.snapshots) await this.#seal(current);
      await this.#remove(current, providers.map(p => current[p]));
      const results = {};
      for (const provider of providers) {
        const slot = current[provider];
        const result = results[provider] = { status: slot.status };
        if (slot.model) result.model = slot.model;
        if (slot.effort) result.effort = slot.effort;
        if (slot.error) result.error = redact(current, slot.error);
        if (slot.status !== 'completed') continue;
        result.report = redact(current, slot.report);
        const wt = current.snapshots[provider]?.worktree;
        if (!wt) continue;
        const { worktreeRoot, workerCwd, branchName, baseCommit } = wt;
        const diff = await getWorktreeDiff({ worktreeRoot, baseCommit, maxBytes: Math.min(200000, maxDiffBytes) });
        if (!result.report.filesChanged.length) result.report.filesChanged = diff.changedFiles;
        Object.assign(result, { worktreeRoot, worktreePath: fs.existsSync(workerCwd) ? workerCwd : worktreeRoot, branchName, diff });
      }
      return { combineId, status: current.status, mode: current.mode, baseCommit: current.baseCommit, results };
    });
  }

  async #seal(run) {
    const snapshots = {};
    try {
      for (const provider of run.providers) {
        const slot = run[provider];
        if (!slot.worktree) continue;
        for (const p of [slot.worktree.workerCwd, slot.worktree.worktreeRoot]) {
          run.paths.push(p);
          if (fs.existsSync(p)) run.paths.push(fs.realpathSync(p));
        }
        run.paths.push(slot.worktree.branchName);
        if (slot.status !== 'completed') continue;
        const worktree = await this.#checkout(run, 'review', provider);
        const snapshot = snapshots[provider] = { worktree };
        const { commitSha } = await snapshotWorktreeChanges({
          sourceDir: slot.worktree.worktreeRoot, targetWorktreeRoot: worktree.worktreeRoot, baseCommit: run.baseCommit,
          commitMessage: 'combine(' + run.combineId.slice(0, 8) + '): ' + provider, authorName: 'AgentMux', authorEmail: 'agent-mux@local',
        });
        snapshot.commit = commitSha;
        if (commitSha) {
          try {
            const diff = await getWorktreeDiff({ worktreeRoot: worktree.worktreeRoot, baseCommit: run.baseCommit, maxBytes: 0 });
            if (diff.statText) snapshot.diffStat = diff.statText;
            if (diff.changedFiles?.length) snapshot.changedFiles = diff.changedFiles;
          } catch { /* Best-effort UI summary stat; combineWait computes full diff on demand. */ }
        }
      }
      run.snapshots = snapshots;
      run.paths = [...new Set(run.paths)].sort((a, b) => b.length - a.length);
      this.#save(run);
    } catch (error) {
      for (const snapshot of Object.values(snapshots)) {
        await cleanupWorktree({ ...snapshot.worktree, bestEffort: true });
      }
      throw error;
    }
  }

  async #remove(run, slots) {
    const removedBranches = [];
    for (const slot of slots) {
      if (!slot?.worktree) continue;
      const result = await cleanupWorktree({ ...slot.worktree, bestEffort: true });
      if (result.branchDeleted) removedBranches.push(result.branchName);
      slot.worktree = null;
      this.#save(run);
    }
    return removedBranches;
  }

  combineLand({ combineId, provider, strategy = 'squash' }) {
    return this.#locked(combineId, async run => {
      if (run.mode !== 'worktree') throw new Error('Read-only runs have no worktrees to land.');
      if (!run.providers.includes(provider) || !run.snapshots || closed(run)) throw new Error('Call combine_wait and select a completed provider.');
      if (run.landed) throw new Error('A base has already been landed.');
      const snapshot = run.snapshots[provider];
      if (!snapshot?.worktree) throw new Error('Worker did not finish successfully.');
      const { worktree, commit } = snapshot;
      const result = { combineId, provider, strategy };
      if (!commit) return { ...result, merged: false, note: 'Worker made no changes.' };
      if ([...this.worktreeOperations.values()].includes(run.repoRoot)) {
        throw new Error('Another worktree operation is in progress in this repository.');
      }
      this.worktreeOperations.set(worktree.worktreeRoot, run.repoRoot);
      try {
        const current = await inspectGitWorkspace(worktree.worktreeRoot);
        if (current.isDirty || current.headCommit !== commit) throw new Error('Checkout changed since sealing. Inspect before landing.');
        const merge = await mergeWorktree({
          ...worktree, strategy, workerName: provider, mergeMessage: 'Merge Combine changes from ' + provider,
        });
        run.landed = { provider, strategy, landedAt: new Date().toISOString() };
        run.status = 'landed';
        this.#save(run);
        return { ...result, ...merge };
      } finally {
        this.worktreeOperations.delete(worktree.worktreeRoot);
      }
    });
  }

  combineCleanup({ combineId, cancel = false }) {
    return this.#locked(combineId, async run => {
      if (run.status === 'running' && !cancel) {
        throw new Error('Workers still running. Wait or stop the native agent and pass cancel: true.');
      }
      const { providers } = run;
      const active = providers.map(p => this.workers.get(combineId + '/' + p)).filter(Boolean);
      for (const worker of active) worker.controller.abort();
      await Promise.allSettled(active.map(worker => worker.result));
      for (const provider of providers) if (!done(run[provider])) run[provider].status = 'cancelled';
      if (!closed(run)) run.status = cancel ? 'cancelled' : 'cleaned';
      this.#save(run);
      const removedBranches = await this.#remove(run, providers.flatMap(p => [run[p], run.snapshots?.[p]]));
      return { combineId, cleaned: true, status: run.status, removedBranches };
    });
  }
}
