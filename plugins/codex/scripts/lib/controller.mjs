import { randomBytes, randomUUID } from 'node:crypto';
import { SettingsStore, providerFields } from './settings.mjs';
import { ProviderCatalog } from './provider-catalog.mjs';
import { Combine } from './combine.mjs';
import { buildMentionGraph, formatMessagesForWorker, parseMentions } from './board.mjs';
import { Dashboard } from './dashboard.mjs';
import { WORKER_TOOLS, validateTool } from './mcp-tools.mjs';
import { parseReview, reviewBrief, reviewScope } from './review.mjs';
import { SessionManager, busy, checkTurn, now, project, workerServer } from './session-manager.mjs';
import { sanitizeName } from './state-store.mjs';
import { searchWorkspace } from './workspace-files.mjs';
import { getWorktreeDiff } from './worktrees.mjs';

export class SwarmController extends SessionManager {
  constructor(options) {
    super(options);
    this.settings = new SettingsStore(this.store, {
      fields: providerFields('codex'), runtime: values => this.catalog.runtime(values),
    });
    this.catalog = new ProviderCatalog({
      host: 'codex', settings: this.settings,
      probes: {
        codex: signal => this.adapters.codex?.inspectCatalog?.({ signal }),
        antigravity: signal => this.adapters.antigravity?.inspectCatalog?.({ signal }),
        grok: signal => this.adapters.grok?.inspectCatalog?.({ signal }),
      },
    });
    this.swarms = new Map(this.store.load('swarms').map(team => [team.swarmId, team]));
    this.combineWorkspaces = new Map();
    this.combine = new Combine({ dataDir: this.dataDir, settings: this.settings, worktreeOperations: this.worktreeOperations,
      runAgent: async options => {
        const token = randomBytes(24).toString('hex');
        this.combineWorkspaces.set(token, options.workspace);
        try {
          if (options.provider === 'grok') return await this.adapters.grok.runAgent(options);
          return await this.adapters.antigravity.runAgent({ ...options, mcpServers: [workerServer(this.dataDir, token)] });
        } finally { this.combineWorkspaces.delete(token); }
      } });
    this.dashboard = new Dashboard(this);
  }

  health() {
    return { ok: true, pid: process.pid, activeWorkers: this.running.size + this.combine.activeCount(),
      watching: [...this.sessions.values()].some(s => s.attached) };
  }

  async close() {
    this.closing = true;
    clearInterval(this.monitor);
    this.dashboard.close();
    const turns = [...this.running.values()];
    for (const run of turns) run.abort.abort();
    await Promise.allSettled([...turns.map(run => run.done), this.combine.close()]);
  }

  uiSnapshot({ swarmId, hostConversationId, threadId } = {}, { combineId, selectedSwarmId } = {}) {
    const { sessions } = this.sessionStatus({ hostConversationId });
    const projectRow = row => {
      const s = this.sessions.get(row.threadId);
      const prompt = s.history?.findLast(m => m.role === 'user' &&
        !m.text.startsWith('Unread swarm board messages.') && !m.text.startsWith('Answer to your question:'))?.text;
      return { ...row, taskSummary: s.reviewScope || prompt?.split('\n')[0].slice(0, 180),
        result: s.result?.slice(0, 500) };
    };
    if (threadId) return { sessions: sessions.filter(s => s.threadId === threadId).map(projectRow), swarms: [] };
    const { swarms } = this.swarmStatus({ hostConversationId });
    const visible = swarms.filter(s => !swarmId || s.swarmId === swarmId);
    const selected = visible.find(s => s.swarmId === selectedSwarmId);
    if (selected) selected.workers = selected.workers.map(row => {
      const s = this.sessions.get(row.threadId);
      const isReviewer = s.workflow === 'review' || ['reviewer', 'independent reviewer'].includes(s.role) || /^review-/.test(s.name || '');
      const result = s.result?.length > 16000 ? s.result.slice(0, 15999) + '…' : s.result;
      return { ...row, workflow: s.workflow, reviewScope: s.reviewScope,
        ...(s.assignment?.owns?.length && { owns: s.assignment.owns }),
        ...(s.diffStat && { diffStat: s.diffStat }),
        ...(s.filesChanged?.length && { filesChanged: s.filesChanged.slice(0, 80) }),
        taskSummary: projectRow(row).taskSummary,
        ...(isReviewer && result ? { review: parseReview(result) } : { result }),
        handoff: s.handoff, branch: s.checkout?.branchName };
    });
    return { sessions: sessions.filter(s => !swarmId || s.swarmId === swarmId).map(projectRow),
      swarms: visible, ...(!swarmId && this.combine.dashboard(hostConversationId, combineId)) };
  }

  openBoard(args) { return this.dashboard.open(args); }
  uiBoard(args) { return this.dashboard.invoke(args); }
  uiSettings({ token, args }) { return this.dashboard.settings(token, args); }
  uiPost(args) { return this.dashboard.invoke(args, true); }

  swarm(id, active = false) {
    const team = this.swarms.get(id);
    if (!team) throw new Error('Unknown swarm: ' + id);
    if (active && team.status !== 'active') throw new Error('Swarm is closed.');
    return team;
  }

  members(id) {
    return [...this.sessions.values()].filter(s => s.swarmId === id);
  }

  worker({ swarmId, name }) {
    this.swarm(swarmId);
    const key = sanitizeName(name);
    const s = this.members(swarmId).find(s => s.name === key);
    if (!s) throw new Error('Unknown worker: @' + key);
    return s;
  }

  saveTeam(team) {
    this.store.save('swarms', team.swarmId, team);
    this.notify();
  }

  swarmCreate({ workflow, workspace, title, goal, hostConversationId, background = false }) {
    const swarmId = randomUUID();
    const team = { swarmId, workflow, title, goal, workspace: project(workspace), hostConversationId, background,
      status: 'active', createdAt: now(), messages: [], wakes: 0 };
    this.swarms.set(swarmId, team);
    this.saveTeam(team);
    return this.swarmStatus({ swarmId });
  }

  swarmStatus({ swarmId, hostConversationId, close } = {}) {
    const describe = ({ messages, wakes, ...team }) => ({
      ...team, workers: this.members(team.swarmId).map(s => this.metadata(s)), headSeq: messages.length,
    });
    if (!swarmId) {
      if (close) throw new Error('Select a swarm to close.');
      return { swarms: [...this.swarms.values()].filter(t => !hostConversationId || t.hostConversationId === hostConversationId).map(describe) };
    }
    const team = this.swarm(swarmId);
    if (hostConversationId && hostConversationId !== team.hostConversationId) throw new Error('Wrong conversation.');
    if (close) {
      if (this.members(swarmId).some(s => busy(s) || s.question)) throw new Error('Workers are still active or have questions.');
      team.status = 'closed';
      this.saveTeam(team);
    }
    return describe(team);
  }

  swarmAddSession(args) {
    const s = this.session(args);
    checkTurn(s, args);
    const team = this.swarm(args.swarmId, true);
    if (s.swarmId || busy(s) || s.question || s.attached || !this.canSend(s)) throw new Error('Expected an idle independent worker.');
    if (s.projectWorkspace !== team.workspace || s.hostConversationId !== team.hostConversationId) throw new Error('Different project or conversation.');
    const name = sanitizeName(args.name);
    if (this.members(args.swarmId).some(member => member.name === name)) throw new Error('Worker name already taken.');
    Object.assign(s, { name, swarmId: args.swarmId, role: args.role || s.role });
    this.save(s);
    return { ...this.metadata(s), board: 'native' };
  }

  swarmRemoveSession(args) {
    const s = this.session(args);
    checkTurn(s, args);
    if (s.swarmId !== args.swarmId || busy(s) || s.question) throw new Error('Expected an idle member of this swarm.');
    delete s.swarmId;
    delete s.role;
    this.save(s);
    return this.metadata(s);
  }

  workerSpawn(args) {
    const swarmId = args.swarmId || this.swarmCreate({ ...args, title: args.name, goal: args.brief }).swarmId;
    if (args.forkFrom) return this.workerFork({ ...args, swarmId, sourceWorker: args.forkFrom, newName: args.name });
    return this.sessionCreate({ workflow: 'swarm', ...args, swarmId, message: args.brief });
  }

  workerFork({ swarmId, sourceWorker, newName, brief, ...args }) {
    const parent = this.worker({ swarmId, name: sourceWorker });
    return this.sessionFork({ ...args, swarmId, threadId: parent.threadId, name: newName, message: brief });
  }

  workerWait({ swarmId, workers, waitFor = 'all', timeoutSeconds, boardSince }) {
    const team = this.swarm(swarmId);
    const selected = workers?.length ? workers.map(name => this.worker({ swarmId, name })) : this.members(swarmId);
    if (!selected.length) throw new Error('No matching workers.');
    return this.wait(timedOut => {
      const ended = selected.filter(s => !busy(s));
      const ready = waitFor === 'all' ? ended.length === selected.length : ended.length > 0;
      const question = ended.some(s => s.question);
      const update = boardSince != null && boardSince < team.messages.length;
      if (!ready && !question && !update && !timedOut) return;
      return { swarmId, timedOut: !ready && timedOut, reason: question ? 'question' : ready ? 'finished' : update ? 'board' : 'timeout',
        workers: selected.map(s => this.metadata(s)), headSeq: team.messages.length };
    }, timeoutSeconds);
  }

  workerSteer(args) {
    const s = this.worker(args);
    return this.send({ threadId: s.threadId, message: args.message }, { queue: true, interrupt: busy(s) && args.interruptFirst });
  }

  async workerResult(args) {
    const s = this.worker(args);
    const result = await this.sessionResult({ threadId: s.threadId });
    if (args.logTailLines) result.logTail = s.log?.split('\n').slice(-args.logTailLines).join('\n');
    if (s.checkout) {
      const diff = await getWorktreeDiff({ ...s.checkout, maxBytes: args.includeDiff ? 150000 : 0 });
      result.changedFiles = diff.changedFiles;
      result.diffStat = diff.statText;
      if (args.includeDiff) result.diff = diff;
    }
    return result;
  }

  async workerCancel(args) {
    const s = this.worker(args);
    if (s.status === 'starting') throw new Error('Worker is starting. Retry once the checkout is ready.');
    s.queue = [];
    delete s.question;
    if (busy(s)) await this.interrupt(s, args.kill);
    else if (args.kill) s.status = 'killed';
    else if (s.status === 'question') s.status = 'interrupted';
    this.save(s);
    if (args.cleanupWorktree && s.checkout) await this.sessionWorktree({ threadId: s.threadId, action: 'cleanup' });
    return this.metadata(s);
  }

  workerWorktree(args) {
    return this.sessionWorktree({ ...args, threadId: this.worker(args).threadId });
  }

  boardRead({ swarmId, sinceSeq = 0, limit = 100 }) {
    const { messages } = this.swarm(swarmId);
    const roster = this.members(swarmId).map(s => this.metadata(s));
    return { swarmId, messages: messages.slice(sinceSeq, sinceSeq + limit), headSeq: messages.length,
      roster, graph: buildMentionGraph(messages, roster) };
  }

  boardPost({ swarmId, text, kind = 'message' }, from = 'coordinator') {
    const team = this.swarm(swarmId, true);
    if (!text.trim() || text.length > 8000) throw new Error('Expected 1–8000 characters.');
    const roster = this.members(swarmId);
    const { mentions, addressesAll, workerTargets } = parseMentions(text, roster);
    const message = { seq: team.messages.length + 1, at: now(), from, text, kind, mentions };
    team.messages.push(message);
    // Bound autonomous peer-to-peer wakeups. A coordinator post reopens the budget.
    if (from === 'coordinator') team.wakes = 0;
    const delivered = [], relayTo = [];
    for (const s of roster) {
      if (s.name === from || !addressesAll && !workerTargets.includes(s.name)) continue;
      if (team.wakes >= 16 || !this.canSend(s) || s.question || s.queue.length >= 16 || s.status === 'interrupting') {
        relayTo.push(s.name);
        continue;
      }
      try {
        this.send({ threadId: s.threadId, message: formatMessagesForWorker([message]) }, { queue: true });
        delivered.push(s.name);
        team.wakes++;
      } catch { relayTo.push(s.name); }
    }
    this.saveTeam(team);
    return { message, delivered, relayTo };
  }

  workerTool({ token, name, args }) {
    validateTool(name, args, WORKER_TOOLS);
    const entry = [...this.running].find(([, run]) => run.token === token && !run.abort.signal.aborted);
    if (name === 'workspace_search') {
      const workspace = entry ? this.session({ threadId: entry[0] }).workspace : this.combineWorkspaces.get(token);
      if (workspace) return searchWorkspace(workspace, args);
    }
    if (!entry) throw new Error('Expired worker credentials.');
    const s = this.session({ threadId: entry[0] });
    const { swarmId } = s;
    if (name === 'worker_report') {
      s.handoff = args;
      this.save(s);
      return { recorded: true };
    }
    if (name === 'worker_question') {
      if (s.question) throw new Error('An answer is already pending.');
      s.question = { ...args, questionId: randomUUID() };
      this.save(s);
      return { recorded: true, instruction: 'End your turn now. Wait for the answer in a new turn.' };
    }
    if (!swarmId) throw new Error('This session is independent. No team board is available.');
    if (name === 'board_post') return this.boardPost({ ...args, swarmId }, s.name);
    if (name === 'worker_status') return { workers: this.members(swarmId).map(({ name, role, status }) => ({ name, role, status })) };
    const { messages, headSeq } = this.boardRead({ ...args, swarmId });
    return { messages, headSeq };
  }

  async codeReview(args) {
    const workspace = project(args.workspace);
    if (args.swarmId && this.swarm(args.swarmId, true).workspace !== workspace) throw new Error('Review workspace differs from swarm.');
    const brief = await reviewBrief({ ...args, workspace });
    const scope = reviewScope(args);
    const swarmId = args.swarmId || this.swarmCreate({ ...args, workspace, title: 'Code review', goal: scope, workflow: 'review' }).swarmId;
    const name = 'review-' + randomUUID().slice(0, 8);
    await this.workerSpawn({ swarmId, workspace, name, mode: 'readonly', role: 'reviewer', workflow: 'review', reviewScope: scope, brief, provider: args.provider ?? this.settings.get('providers.review'),
      effort: args.effort, model: args.model, hostConversationId: args.hostConversationId });
    const { timedOut } = await this.workerWait({ swarmId, workers: [name], timeoutSeconds: args.timeoutSeconds ?? 45 });
    const result = await this.workerResult({ swarmId, name });
    return { ...result, workerName: name, timedOut, review: result.result };
  }
}
