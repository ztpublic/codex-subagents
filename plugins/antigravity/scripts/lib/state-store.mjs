import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, getConfig } from './config.mjs';

const now = () => new Date().toISOString();
const mkdir = dir => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const writeJson = (file, data) => atomicWrite(file, JSON.stringify(data, null, 2) + '\n');
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const asyncLocks = new Set();

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function readJson(file, fallback = null) {
  const data = readText(file);
  return data === null ? fallback : JSON.parse(data);
}

export function validateSwarmId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid swarm ID');
  return id;
}

export function sanitizeName(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(name)) {
    throw new Error('Invalid worker name. Use 1–32 letters, digits, underscores or hyphens.');
  }
  const normalized = name.toLowerCase();
  if (['all', 'coordinator'].includes(normalized)) throw new Error(`Reserved worker name: ${normalized}`);
  return normalized;
}

// Read backwards in blocks so checking the board head or the last few events
// does not load the whole history. Decode UTF-8 only after joining the blocks.
function tail(file, lines) {
  if (lines <= 0) return '';
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
  if (!size) return '';
  const fd = fs.openSync(file, 'r');
  const chunks = [];
  try {
    let end = size;
    let count = 0;
    while (end && count <= lines) {
      const length = Math.min(8192, end);
      end -= length;
      const block = Buffer.alloc(length);
      const n = fs.readSync(fd, block, 0, length, end);
      chunks.push(block.subarray(0, n));
      for (let i = n - 1; i >= 0; i--) if (block[i] === 10) count++;
    }
  } finally {
    fs.closeSync(fd);
  }
  return Buffer.concat(chunks.reverse()).toString('utf8').replace(/\n$/, '').split('\n').slice(-lines).join('\n');
}

function jsonLines(text) {
  if (!text) return [];
  const lines = text.split('\n');
  const rows = [];
  for (const [index, line] of lines.entries()) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch (error) {
      // A reader may see a writer's unfinished final line.
      if (index !== lines.length - 1) throw error;
    }
  }
  return rows;
}

export class StateStore {
  constructor(dataDir, config) {
    this.dataDir = path.resolve(dataDir);
    this.config = getConfig(config);
    this.index = path.join(this.dataDir, 'index.json');
    this.registry = path.join(this.dataDir, 'sessions', 'index.json');
    this.conversations = path.join(this.dataDir, 'active-conversations.json');
    for (const dir of ['', 'sessions', 'swarms', 'combine', 'worktrees', 'locks']) mkdir(path.join(this.dataDir, dir));
  }

  sanitizeName(name) {
    return sanitizeName(name);
  }

  withLock(lockName, fn, { timeoutMs = 5000, staleMs = 30000 } = {}) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(lockName)) throw new Error('Invalid lock name');
    const dir = path.join(this.dataDir, 'locks', lockName + '.lock');
    const deadline = Date.now() + timeoutMs;
    // A local async owner needs the event loop to run its finally handler.
    if (asyncLocks.has(dir)) {
      if (timeoutMs <= 0) throw new Error(`Timed out acquiring lock: ${lockName}`);
      return new Promise(resolve => setTimeout(resolve, Math.min(10, timeoutMs))).then(() =>
        this.withLock(lockName, fn, { timeoutMs: deadline - Date.now(), staleMs }));
    }
    const stat = () => fs.statSync(dir, { throwIfNoEntry: false });
    for (;;) {
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const existing = stat();
        if (existing && Date.now() - existing.mtimeMs > staleMs && stat()?.ino === existing.ino) {
          fs.rmSync(dir, { recursive: true, force: true });
          continue;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`Timed out acquiring lock: ${lockName}`);
        Atomics.wait(sleeper, 0, 0, Math.min(15, remaining));
      }
    }
    const owner = stat();
    const release = () => {
      asyncLocks.delete(dir);
      if (owner && stat()?.ino === owner.ino) fs.rmSync(dir, { recursive: true, force: true });
    };
    let deferred = false;
    try {
      const result = fn();
      if (typeof result?.then === 'function') {
        deferred = true;
        asyncLocks.add(dir);
        return Promise.resolve(result).finally(release);
      }
      return result;
    } finally {
      if (!deferred) release();
    }
  }

  swarmPath(id, ...parts) {
    return path.join(this.dataDir, 'swarms', validateSwarmId(id), ...parts);
  }

  workerPath(id, name, file) {
    if (id == null) return this.sessionPath(name, file);
    return this.swarmPath(id, 'workers', sanitizeName(name), file);
  }

  // The index lock serializes all changes to the swarm and its worker map.
  #saveSwarm(swarm) {
    const { swarmId, title, goal, workspace, hostConversationId, status, createdAt, updatedAt, workerCount } = swarm;
    writeJson(this.swarmPath(swarmId, 'swarm.json'), swarm);
    const summary = { swarmId, title, goal, workspace, hostConversationId, status, createdAt, updatedAt, workerCount };
    if (swarm.workflow) summary.workflow = swarm.workflow;
    summary.background = !!swarm.background;
    if (swarm.sessionGroup) summary.sessionGroup = true;
    if (swarm.relays?.length) summary.hasRelays = true;
    const rows = this.listSwarms().filter(row => row.swarmId !== swarmId);
    rows.unshift(summary);
    let closed = 0;
    const swarms = rows.filter(row => row.status !== 'closed' || ++closed <= this.config.maxTerminalSwarms);
    writeJson(this.index, { swarms });
    return swarm;
  }

  createSwarm({ swarmId, workflow, title, goal = '', workspace, hostConversationId = null, background = false, sessionGroup = false }) {
    return this.withLock('index', () => {
      if (this.getSwarm(swarmId)) throw new Error(`Swarm already exists: ${swarmId}`);
      mkdir(this.swarmPath(swarmId, 'workers'));
      writeJson(this.swarmPath(swarmId, 'workers.json'), {});
      atomicWrite(this.swarmPath(swarmId, 'board.jsonl'), '');
      const createdAt = now();
      return this.#saveSwarm({
        swarmId, workflow, title, goal, workspace, hostConversationId, background, status: 'active',
        createdAt, updatedAt: createdAt, workerCount: 0, ...(sessionGroup && { sessionGroup }),
      });
    });
  }

  getSwarm(swarmId) {
    return readJson(this.swarmPath(swarmId, 'swarm.json'));
  }

  updateSwarm(swarmId, patch) {
    return this.withLock('index', () => {
      const swarm = this.getSwarm(swarmId);
      if (!swarm) throw new Error(`Unknown swarm: ${swarmId}`);
      return this.#saveSwarm({ ...swarm, ...patch, swarmId, updatedAt: now() });
    });
  }

  listSwarms({ hostConversationId, status } = {}) {
    return readJson(this.index, { swarms: [] }).swarms.filter(swarm =>
      (hostConversationId == null || swarm.hostConversationId === hostConversationId) &&
      (status == null || swarm.status === status));
  }

  // A session has an identity even before thread/start returns. Its runtime,
  // logs and checkout survive role changes. The small registry owns the
  // optional (swarmId, name) binding, never a second copy of the runtime.
  sessionPath(id, file) {
    return path.join(this.dataDir, 'sessions', validateSwarmId(id), file);
  }

  getSession(sessionId, registry = readJson(this.registry, {})) {
    if (!Object.hasOwn(registry, sessionId)) return null;
    const state = readJson(this.sessionPath(sessionId, 'session.json'));
    if (!state) throw new Error('Missing session state: ' + sessionId);
    return { ...state, ...registry[sessionId], sessionId };
  }

  listSessions({ hostConversationId, swarmId } = {}) {
    const registry = readJson(this.registry, {});
    return Object.keys(registry).filter(id => {
      const entry = registry[id];
      return (hostConversationId === undefined || entry.hostConversationId === hostConversationId) &&
        (swarmId === undefined || entry.swarmId === swarmId);
    }).map(id => this.getSession(id, registry));
  }

  saveSession(session, { rebind = false, legacy } = {}) {
    const { sessionId, hostConversationId, swarmId = null, name, ...state } = session;
    const binding = { hostConversationId, swarmId, name: sanitizeName(name) };
    return this.withLock('index', () => {
      const registry = readJson(this.registry, {});
      const old = registry[sessionId];
      if (old && (old.hostConversationId !== hostConversationId ||
          (!rebind && (old.swarmId !== swarmId || old.name !== name)))) throw new Error('Session membership changed');
      const swarm = swarmId && this.getSwarm(swarmId);
      if (swarmId && !swarm) throw new Error('Unknown swarm: ' + swarmId);
      const updatedAt = now();
      const changed = !old || old.swarmId !== swarmId || old.name !== name;
      if (changed && swarm && this.getWorker(swarmId, name)) throw new Error('Worker already exists: @' + name);
      mkdir(this.sessionPath(sessionId, ''));
      if (legacy) {
        for (const file of ['events.jsonl', 'output.log']) {
          const source = this.workerPath(legacy.swarmId, legacy.name, file);
          if (fs.existsSync(source)) fs.copyFileSync(source, this.sessionPath(sessionId, file));
        }
      }
      writeJson(this.sessionPath(sessionId, 'session.json'), { ...state, updatedAt });
      if (changed) {
        registry[sessionId] = binding;
        writeJson(this.registry, registry);
      }
      // Upgrade old worker maps only when the user explicitly changes a role.
      if (legacy) {
        const file = this.swarmPath(legacy.swarmId, 'workers.json');
        const rows = readJson(file, {});
        delete rows[legacy.name];
        writeJson(file, rows);
      }
      const previous = old?.swarmId || legacy?.swarmId;
      if (previous && previous !== swarmId) {
        this.#saveSwarm({ ...this.getSwarm(previous), updatedAt, workerCount: Object.keys(this.getWorkers(previous)).length });
      }
      // Pin the first assignment's workflow for clients that omit it at creation.
      if (swarm && !swarm.workerCount && !rebind) swarm.workflow ??= state.workflow;
      if (swarm) this.#saveSwarm({ ...swarm, updatedAt,
        workerCount: changed ? Object.keys(this.getWorkers(swarmId)).length : swarm.workerCount });
      return { ...session, ...binding, updatedAt };
    });
  }

  getWorkers(swarmId) {
    const legacy = readJson(this.swarmPath(swarmId, 'workers.json'), {});
    const sessions = this.listSessions({ swarmId });
    return { ...legacy, ...Object.fromEntries(sessions.map(s => [s.name, s])) };
  }

  getWorker(swarmId, name) {
    const key = sanitizeName(name);
    const registry = readJson(this.registry, {});
    const id = Object.keys(registry).find(id => registry[id].swarmId === swarmId && registry[id].name === key);
    if (id) return this.getSession(id, registry);
    const legacy = readJson(this.swarmPath(swarmId, 'workers.json'), {});
    return Object.hasOwn(legacy, key) ? legacy[key] : null;
  }

  saveWorker(swarmId, worker) {
    if (worker.sessionId) {
      if (swarmId !== worker.swarmId) throw new Error('Session membership changed');
      return this.saveSession(worker);
    }
    const name = sanitizeName(worker.name);
    return this.withLock('index', () => {
      const swarm = this.getSwarm(swarmId);
      if (!swarm) throw new Error(`Unknown swarm: ${swarmId}`);
      const updatedAt = now();
      const record = { ...worker, name, updatedAt };
      const file = this.swarmPath(swarmId, 'workers.json');
      const workers = { ...readJson(file, {}), [name]: record };
      mkdir(this.workerPath(swarmId, name, ''));
      writeJson(file, workers);
      this.#saveSwarm({ ...swarm, updatedAt, workerCount: Object.keys(this.getWorkers(swarmId)).length });
      return record;
    });
  }

  appendBoardMessage(swarmId, { from, to = [], kind = 'message', text, meta = {} }) {
    const file = this.swarmPath(swarmId, 'board.jsonl');
    return this.withLock('board-' + swarmId, () => {
      const last = tail(file, 1);
      const seq = last ? JSON.parse(last).seq + 1 : 1;
      const message = { seq, time: now(), from, to, kind, text, meta };
      fs.appendFileSync(file, JSON.stringify(message) + '\n', { mode: 0o600 });
      return message;
    });
  }

  readBoardMessages(swarmId, { sinceSeq = 0, limit = 100 } = {}) {
    const rows = jsonLines(readText(this.swarmPath(swarmId, 'board.jsonl')));
    const messages = rows.filter(row => row.seq > sinceSeq).slice(0, Math.max(0, limit));
    return { messages, headSeq: rows.at(-1)?.seq ?? 0 };
  }

  appendWorkerEvent(swarmId, workerName, event) {
    const file = this.workerPath(swarmId, workerName, 'events.jsonl');
    fs.appendFileSync(file, JSON.stringify(event) + '\n', { mode: 0o600 });
  }

  appendWorkerLog(swarmId, workerName, text) {
    const file = this.workerPath(swarmId, workerName, 'output.log');
    const limit = this.config.maxWorkerLogBytes;
    const bytes = Buffer.from(text);
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    if (size + bytes.length <= limit) {
      fs.appendFileSync(file, bytes, { mode: 0o600 });
      return;
    }
    // Leave room for streaming deltas after rotation.
    const all = bytes.length >= limit ? bytes : Buffer.concat([fs.readFileSync(file), bytes]);
    let start = all.length - Math.min(limit, Math.max(bytes.length, Math.floor(limit * 0.75)));
    while ((all[start] & 0xc0) === 0x80) start++;
    atomicWrite(file, all.subarray(start));
  }

  readWorkerLogTail(swarmId, workerName, tailLines = 80) {
    return tail(this.workerPath(swarmId, workerName, 'output.log'), tailLines);
  }

  readWorkerEvents(swarmId, workerName, limit = 100) {
    return jsonLines(tail(this.workerPath(swarmId, workerName, 'events.jsonl'), limit));
  }

  setConversationActive(conversationId, { swarmId, title, activeWorkers }) {
    if (!conversationId) return;
    return this.withLock('conversations', () => {
      const record = { swarmId, title, updatedAt: now(), activeWorkers };
      writeJson(this.conversations, { ...readJson(this.conversations, {}), [conversationId]: record });
      return record;
    });
  }

  clearConversationActive(conversationId, swarmId) {
    if (!conversationId) return;
    this.withLock('conversations', () => {
      const records = readJson(this.conversations, {});
      if (records[conversationId]?.swarmId === swarmId) {
        delete records[conversationId];
        writeJson(this.conversations, records);
      }
    });
  }

  // Previously a background swarm could replace the foreground selection.
  // Recover old bindings from the index without rewriting state in a hook.
  foregroundSwarm(hostConversationId) {
    for (const row of this.listSwarms({ hostConversationId, status: 'active' })) {
      if (row.sessionGroup) continue;
      const swarm = this.getSwarm(row.swarmId);
      if (swarm && !swarm.background) return swarm;
    }
  }

  foregroundActive(conversationId) {
    const active = this.getConversationActive(conversationId);
    if (!active || !this.getSwarm(active.swarmId)?.background) return active;
    return this.foregroundSwarm(conversationId);
  }

  getConversationActive(conversationId) {
    const records = readJson(this.conversations, {});
    return Object.hasOwn(records, conversationId) ? records[conversationId] : null;
  }
}
