import { accessLabel, providerLabel, sessionPanel, type Session } from './session-panel';
import { settingsPanel, type SettingsSnapshot } from './settings-panel';
import {
  badge, blank, heading, html, icon, modeColor, modeIcon, modeLabel, modeOf, MODE_ORDER, MODES,
  renderDetail, renderReviewSection, runActive, runHeader, runId, running, shorten, workerCard,
  type Combine, type Detail, type Mode, type ModeFilter, type Selection, type Swarm, type Worker,
} from './run-view';

type Panel = 'projects' | 'multiplexers';
export type Snapshot = {
  dashboardView?: 'projects' | 'swarms';
  hostConversationId?: string; scopeFromSwarm?: boolean;
  archiveCount?: number; archiveWarning?: string;
  desktop?: { sidecarReady: boolean; sessions: Session[] };
  managedSessions?: Session[];
  sessionWarning?: string; sessionPage?: number; sessionPages?: number; sessionCount?: number;
  swarms?: Swarm[]; swarm?: Swarm | null; workers?: Worker[];
  combines?: Combine[]; combine?: Combine; truncated?: boolean;
};
type Args = Record<string, unknown>;
export type Host = {
  hostKind?: 'antigravity' | 'codex';
  call: <T>(name: string, args: Args) => Promise<T>;
  waitingForEntry?: boolean;
  openLink?: (url: string) => Promise<boolean>;
  openFile?: (uri: string) => Promise<boolean>;
  navigate?: (panel: Panel, id: string) => void;
  connect: (events: {
    input(args?: Args): void; result(data: Snapshot): void; ready(): void; error(error: unknown): void;
    route(panel: Panel, id: string): void; close(): void;
  }) => Promise<void>;
};

export function startDashboard(host: Host) {
  const { call } = host;
  const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const all = (selector: string) => document.querySelectorAll<HTMLElement>(selector);
  const selector = el<HTMLSelectElement>('picker');
  const search = el<HTMLInputElement>('search');
  const main = document.querySelector('main')!;
  const settingsButton = el<HTMLButtonElement>('open-settings');
  const refreshButton = el<HTMLButtonElement>('refresh-board');
  const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

  let panel: Panel = 'projects';
  let modeFilter: ModeFilter = 'all';
  let projectPosition = { page: 0, scroll: 0, archived: false };
  let restoreScroll: number | undefined;
  let legacyTools = false;
  let selectionId = '';
  let hostConversationId: string | undefined;
  let scopeFromSwarm = false;
  let entryReceived = false;
  let opening: { swarm: string; host?: string } | undefined;
  let sessionPage = 0;
  let snapshot: Snapshot = {};
  let workers: Worker[] = [];
  let connected = false;
  let noticeTimer: number;

  // Keep inputs, scroll containers, open disclosures and unchanged nodes alive across polls.
  const previous = new Map<string, string>();
  function update(id: string, markup: string) {
    if (previous.get(id) === markup) return;
    const node = el(id);
    if (!node) return;
    const active = document.activeElement as HTMLElement | null;
    const focus = active && node.contains(active) && node !== active ? active.dataset?.key : undefined;
    const openDetails = new Set(
      Array.from(node.querySelectorAll<HTMLDetailsElement>('details[data-expand][open]'))
        .map(d => d.dataset.expand!).filter(Boolean),
    );
    const offsets = new Map<string, [number, number]>();
    node.querySelectorAll<HTMLElement>('[data-scroll]').forEach(item => {
      if (item.scrollTop || item.scrollLeft) offsets.set(item.dataset.scroll!, [item.scrollTop, item.scrollLeft]);
    });
    node.innerHTML = markup;
    previous.set(id, markup);
    if (openDetails.size) node.querySelectorAll<HTMLDetailsElement>('details[data-expand]').forEach(d => {
      if (openDetails.has(d.dataset.expand!)) d.open = true;
    });
    if (offsets.size) node.querySelectorAll<HTMLElement>('[data-scroll]').forEach(item => {
      const pos = offsets.get(item.dataset.scroll!);
      if (pos) [item.scrollTop, item.scrollLeft] = pos;
    });
    if (focus) Array.from(node.querySelectorAll<HTMLElement>('[data-key]'))
      .find(item => item.dataset.key === focus)?.focus({ preventScroll: true });
  }

  function notify(text: string, error = false, persist = false) {
    clearTimeout(noticeTimer);
    el('notice').hidden = !text;
    el('notice').classList.toggle('error', error);
    el('notice').querySelector('span')!.textContent = text;
    if (!persist && text) noticeTimer = window.setTimeout(() => notify(''), error ? 9500 : 4000);
  }

  function elapsed(ms: number) {
    const seconds = Math.max(0, Math.round(ms / 1000));
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    return (hours ? hours + 'h ' : '') + (minutes ? minutes % 60 + 'm ' : '') + seconds % 60 + 's';
  }

  function updateTimers() {
    if (document.hidden) return;
    for (const timer of all('main [data-start]')) {
      timer.textContent = elapsed(Date.now() - Number(timer.dataset.start));
    }
  }
  const clock = window.setInterval(updateTimers, 1000);

  const sessionRows = () => [...(snapshot.desktop?.sessions ?? []), ...(snapshot.managedSessions ?? [])]
    .sort((a, b) => (Date.parse(b.lastActivity || '') || 0) - (Date.parse(a.lastActivity || '') || 0));
  const chat = sessionPanel(args => call('ui_session', { ...args, hostConversationId }), () => void refresh(), openSession);
  const settings = settingsPanel(args => call<SettingsSnapshot>('ui_settings', args), () => {
    ++revision;
    void refresh();
  });

  let openingSession = false;
  async function openSession(threadId: string) {
    if (openingSession || !snapshot.desktop?.sessions.some(s => s.threadId === threadId)) return;
    openingSession = true;
    try {
      const { openInHost } = await call<{ openInHost?: string }>('ui_open_session', { threadId, hostConversationId });
      if (openInHost) {
        if (!await host.openLink?.(openInHost)) notify('Could not open Codex Desktop. Thread link — ' + openInHost, true, true);
      }
    } catch (error) {
      notify(errorText(error), true, true);
    } finally {
      openingSession = false;
    }
  }

  const archiveLimit = 100;
  let archived = false;
  let selecting = false;
  let archiving = false;
  const selection = new Map<string, string>();

  function clearSelection() {
    selecting = false;
    selection.clear();
  }

  // Preserve the scope of unbound links even on the Projects tab.
  // Keep wire value 'swarms' for installed daemons and archive API compatibility.
  function dashboardArgs() {
    const current = panel === 'multiplexers' || scopeFromSwarm ? selectionId : '';
    return { hostConversationId, scopeFromSwarm, sessionPage,
      ...(current.startsWith('combine:') ? { combineId: current.slice(8) } : { swarmId: current || undefined }),
      ...(!legacyTools && { dashboardView: panel === 'multiplexers' ? 'swarms' : 'projects' }) };
  }

  function matchesSearch(s: Session) {
    const query = panel === 'projects' ? search.value.trim().toLowerCase() : '';
    if (!query) return true;
    const run = s.swarmId && snapshot.swarms?.find(item => item.swarmId === s.swarmId);
    return [s.projectWorkspace || s.workspace, s.name, s.title, s.threadId, s.status, s.mode,
      providerLabel(s.provider), s.taskSummary, s.swarmId, run && modeLabel(run), run && run.title]
      .join(' ').toLowerCase().includes(query);
  }

  function archiveCandidates() {
    return sessionRows().filter(s => matchesSearch(s) && s.control?.canArchive && s.control.token && s.turnId &&
      !!s.control.archived === archived);
  }

  function archiveControls() {
    const rows = archiveCandidates();
    for (const [id, turn] of selection) {
      if (!rows.some(s => s.threadId === id && s.turnId === turn)) selection.delete(id);
    }
    const count = snapshot.archiveCount ?? 0;
    const verb = archived ? 'Restore' : 'Archive';
    if (selecting && !rows.length) clearSelection();
    if (selecting) return `<div class="archive-actions row">
      <button data-batch="all">${selection.size === Math.min(rows.length, archiveLimit) ? 'Clear' : rows.length > archiveLimit ? 'Select first 100' : 'Select all'}</button>
      <button data-batch="apply" class="primary" ${!selection.size || archiving ? 'disabled' : ''}>${verb} (${selection.size})</button>
      <button data-batch="clear">Done</button></div>`;
    return `<div class="archive-actions row">
      ${rows.length ? '<button data-batch="select">Select</button>' : ''}
      ${count || archived ? `<button data-batch="view">${icon(archived ? 'restore' : 'archive')}${archived ? 'Back to sessions' : 'Archived (' + count + ')'}</button>` : ''}
    </div>`;
  }

  function archiveAction(s?: Session) {
    if (!s?.control?.canArchive || !s.control.token || !s.turnId) return '';
    const checked = selection.get(s.threadId) === s.turnId;
    const action = selecting ? checked ? 'Selected' : 'Select' : archived ? 'Restore' : 'Archive';
    const hint = selecting ? action : archived ? 'Restore to the dashboard' : 'Hide from this dashboard until the next turn. Keep chat, worktree and notifications.';
    return `<button class="archive-action" type="button" data-archive="${html(s.threadId)}" data-key="archive-${html(s.threadId)}"
      title="${hint}" aria-label="${action} ${html(s.title || s.name)}" ${selecting ? `aria-pressed="${checked}"` : ''} ${archiving ? 'disabled' : ''}>
      ${selecting ? '<i aria-hidden="true">' + (checked ? '✓' : '') + '</i>' : icon(archived ? 'restore' : 'archive')}${action}</button>`;
  }

  async function saveArchive(rows: Session[]) {
    if (archiving || !rows.length) return;
    const archive = !archived;
    const items = rows.map(s => ({ threadId: s.threadId, turnId: s.turnId, token: s.control?.token }));
    archiving = true;
    render();
    try {
      const result = await call<{ count: number }>('ui_archive', { ...dashboardArgs(), archive, items });
      notify(`${archive ? 'Archived' : 'Restored'} ${result.count} session${result.count === 1 ? '' : 's'}.`);
      clearSelection();
      if (!archive && result.count === snapshot.archiveCount) { archived = false; sessionPage = 0; reorderSessions = true; }
    } catch (error) { notify(errorText(error), true); }
    finally {
      archiving = false;
      ++revision;
      void refresh();
    }
  }

  function archiveClick(target: HTMLElement) {
    if (archiving) return;
    const rows = archiveCandidates();
    const action = target.dataset.batch;
    if (action === 'view') {
      clearSelection();
      search.value = '';
      archived = !archived;
      sessionPage = 0;
      main.scrollTop = 0;
      return reloadSessions();
    }
    if (action === 'select') selecting = true;
    else if (action === 'clear') clearSelection();
    else if (action === 'all') {
      const clear = selection.size === Math.min(rows.length, archiveLimit);
      selection.clear();
      if (!clear) for (const s of rows.slice(0, archiveLimit)) selection.set(s.threadId, s.turnId!);
    } else if (action === 'apply') {
      return void saveArchive(rows.filter(s => selection.get(s.threadId) === s.turnId));
    } else {
      const s = rows.find(row => row.threadId === target.dataset.archive);
      if (!s) return;
      if (!selecting) return void saveArchive([s]);
      if (!selection.delete(s.threadId)) {
        if (selection.size >= archiveLimit) return notify('Select up to 100 sessions at a time.', true);
        selection.set(s.threadId, s.turnId!);
      }
    }
    render();
  }

  const savingSpeed = new Set<string>();

  function speedSwitch(session: Session) {
    if (session.readOnly) return '';
    if (session.source === 'desktop') {
      return '<span class="desktop-speed" title="Change speed in Codex Desktop">Speed in Desktop</span>';
    }
    const fast = session.control?.nextFast;
    if (fast == null) return '';
    const id = session.threadId;
    const saving = savingSpeed.has(id);
    const pending = session.control?.speedPending;
    const scope = 'from the next turn of this session';
    const hint = 'Use ' + (fast ? 'Standard' : 'Fast') + ' ' + scope + '. Fast uses more credits.';
    const disabled = !session.turnId || session.status === 'starting';
    return `<button type="button" role="switch" class="speed" data-speed="${html(id)}" data-key="speed-${html(id)}"
      aria-label="Fast ${scope}" aria-checked="${fast}" aria-busy="${saving}" ${disabled ? 'disabled' : ''}
      title="${disabled ? 'Wait for this turn to start.' : hint}">
      ${pending ? '<span>Next</span>' : ''}${icon('bolt')}${fast ? 'Fast' : 'Standard'}<i aria-hidden="true"></i></button>`;
  }

  async function changeSpeed(threadId: string) {
    if (!threadId || savingSpeed.has(threadId)) return;
    const session = snapshot.managedSessions?.find(s => s.threadId === threadId);
    const item = session?.control;
    const fast = item?.nextFast;
    if (!session || !item?.token || fast == null) return;
    savingSpeed.add(threadId);
    render();
    try {
      await call('ui_session', { action: 'speed', threadId, expectedTurnId: session.turnId, hostConversationId, token: item.token, fast: !fast });
      ++revision;
      notify((fast ? 'Standard' : 'Fast') + ' starting next turn.');
    } catch (error) {
      notify(errorText(error), true);
    } finally {
      savingSpeed.delete(threadId);
      await refresh();
    }
  }

  function sessionRate(s: Session) {
    const usage = s.usage;
    const live = usage ? usage.recentTps != null : s.status === 'working';
    const label = live ? 'TPS' : 'Avg TPS';
    const rate = usage?.recentTps ?? usage?.averageTps;
    const value = rate?.toFixed(1) ?? '—';
    const details = usage ? [
      ...(live ? [['Last 30 seconds', value + ' TPS']] : []),
      ['Turn average', usage.averageTps.toFixed(1) + ' TPS'],
      ['Turn input', usage.inputTokens.toLocaleString()],
      ['Turn output', usage.outputTokens.toLocaleString()],
      ...(usage.sessionInputTokens != null && usage.sessionOutputTokens != null ? [
        ['Session input', usage.sessionInputTokens.toLocaleString()],
        ['Session output', usage.sessionOutputTokens.toLocaleString()],
      ] : []),
    ] : [];
    const description = usage ? details.map(pair => pair.join(' ')).join(', ') : 'Turn usage unavailable';
    return `<div class="session-rate" tabindex="0" role="group" data-key="rate-${html(s.threadId)}"
        aria-label="${html(description)}">
      <div class="row">${icon('tokens')}${label}</div>
      <strong>${html(value)}</strong>
      <div class="rate-detail" aria-hidden="true">${details.length
        ? details.map(([title, text]) => `<span>${title}</span><b>${html(text)}</b>`).join('')
        : '<span>Turn usage unavailable</span>'}</div>
    </div>`;
  }

  function sessionTiming(s: Session, state: string) {
    const started = Date.parse(s.runStartedAt || '');
    const ended = Date.parse(s.runEndedAt || '');
    const live = Number.isFinite(started) && state === 'working' && !s.runEndedAt;
    const duration = Number.isFinite(ended - started) ? elapsed(ended - started) : '—';
    const last = new Date(s.lastActivity || '');
    const lastText = Number.isFinite(last.getTime()) ? last.toLocaleString(undefined, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }) : '—';
    return `<div><div class="row">${icon('clock')}Run time</div><time${live ? ' data-start="' + started + '"' : ''}>${duration}</time></div>
        ${s.readOnly ? '' : sessionRate(s)}
        <div><div class="row">${icon('pulse')}Last active</div><time title="${html(s.lastActivity)}">${html(lastText)}</time></div>`;
  }

  function desktopCard(s: Session, online: boolean) {
    const c = s.control;
    const plugin = s.source === 'worker' || c?.owner === 'plugin';
    const state = online || plugin ? s.status : 'unknown';
    const route = plugin ? (providerLabel(s.provider) || 'Plugin') : c?.owner === 'desktop' ? 'Codex Desktop' : s.allowQueue ? 'Desktop · Queue enabled' : 'Desktop · Read only';
    const access = accessLabel(s.sandbox);
    const kind = s.mode === 'readonly' ? (!access && 'Read only') : s.mode;
    const metadata = [route, s.model, kind, access].filter(Boolean).join(' · ');
    const openLabel = c?.canOpen ? 'Open in Codex Desktop' : 'View conversation';
    const group = panel === 'projects' && s.swarmId
      ? snapshot.swarms?.find(swarm => swarm.swarmId === s.swarmId) : undefined;
    const title = group && s.name && s.title === `@${s.name} · ${group.title}` ? '@' + s.name : s.title || s.threadId;
    const dispatch = s.dispatch && !['ended', 'aborted'].includes(s.dispatch.phase) ? s.dispatch : undefined;
    const question = s.question?.answerIn === 'desktop' ? 'Answer in Codex Desktop'
      : s.question?.answerIn === 'pending' ? 'Answer submitted' : 'Question received';
    return `<article class="card session-card" data-thread="${html(s.threadId)}">
      <div class="row"><div class="identity"><h3>
        <button type="button" class="session-link" data-key="open-${html(s.threadId)}"
          title="${openLabel} · ${html(title)}" aria-label="${openLabel} · ${html(title)}">
          <span>${html(title)}</span>${icon(c?.canOpen ? 'open' : 'chat')}</button></h3>
        <p class="small">${s.parentThreadId ? 'Subagent · ' : ''}${html(metadata)}
          ${s.board === 'relay' ? ' · @' + html(s.name) + ' · Bot relay' : ''}
          · <code title="${html(s.threadId)}">${html(s.threadId.slice(-8))}</code> ${speedSwitch(s)}</p>
        ${group ? `<button class="swarm-link ${modeColor(group)}" data-swarm="${html(group.swarmId)}" data-key="group-${html(s.threadId)}"
          title="Open ${modeLabel(group)} · ${html(group.title)}">${icon(modeIcon(group))}<span class="truncate">${modeLabel(group)} · ${html(group.title)}</span>${icon('open')}</button>` : ''}</div>
        ${badge(state)}</div>
      <div class="task-summary"><span class="small">Latest task</span>
        <p title="${html(s.taskSummary)}">${html(s.taskSummary || (s.dispatch ? 'Summary unavailable' : 'No task dispatched'))}</p></div>
      ${s.result ? `<div class="task-summary"><span class="small">Latest response</span><p>${html(s.result)}</p></div>` : ''}
      ${s.question ? `<div class="inline-banner info">${icon('chat')}<p>${question}</p></div>` : ''}
      ${dispatch ? '<p class="small">Dispatch · ' + html(dispatch.phase) + (dispatch.resume ? ' · ' + html(dispatch.resume) : '') + '</p>' : ''}
      ${s.issue ? `<div class="inline-banner error">${icon('alert')}<p>${html(s.issue)}</p></div>` : ''}
      <div class="footer row">
        ${sessionTiming(s, state)}
      </div>
      <div class="session-actions row">
        ${archiveAction(s)}
        <button type="button" class="chat-button${s.question?.answerIn === 'antigravity' ? ' primary' : ''}" data-chat data-key="chat-${html(s.threadId)}" ${c?.token || s.readOnly ? '' : 'disabled'}>
          ${icon('chat')}${s.question?.answerIn === 'antigravity' ? 'Answer question' : 'Conversation'}</button>
      </div></article>`;
  }

  // Map#set updates a live row without changing its position. The input is already
  // newest first, so new projects and new threads append in activity order.
  const projectGroups = new Map<string, Map<string, Session>>();
  function groupSessions(rows: Session[], projects: boolean) {
    const groups = projects ? projectGroups : new Map<string, Map<string, Session>>();
    for (const row of rows) {
      const path = row.projectWorkspace || row.workspace;
      const group = groups.get(path) ?? new Map<string, Session>();
      group.set(row.threadId, row);
      groups.set(path, group);
    }
    const current = new Set(rows);
    for (const [path, group] of groups) {
      for (const [id, row] of group) if (!current.has(row)) group.delete(id);
      if (!group.size) groups.delete(path);
    }
    return groups;
  }

  let listPress: { pointerId: number; row?: Session } | undefined;
  let pressTimer: number;
  let listDeferred = false;
  function releaseList() {
    if (!listPress) return;
    clearTimeout(pressTimer);
    listPress = undefined;
    if (listDeferred) {
      listDeferred = false;
      render();
    }
  }

  function desktopSessions() {
    if (listPress) { listDeferred = true; return; }
    const projects = panel === 'projects';
    const desktop = { sessions: sessionRows().filter(s => archived ? s.control?.archived :
        !s.control?.archived && (projects || s.board === 'relay')),
      sidecarReady: snapshot.desktop?.sidecarReady ?? true };
    search.hidden = !projects || loading || !desktop.sessions.length;
    const query = projects ? search.value.trim().toLowerCase() : '';
    const show = !loading && (!!desktop.sessions.length || archived ||
      !!snapshot.archiveCount && projects || (snapshot.sessionPages ?? 1) > 1);
    const groups = groupSessions(desktop.sessions, projects);
    el('desktop').hidden = !show;
    if (!show) {
      if (!desktop?.sessions.length) update('desktop', '');
      return;
    }
    let matched = 0;
    const sections = Array.from(groups, ([path, group]) => {
      const sessions = Array.from(group.values()).filter(matchesSearch);
      if (!sessions.length) return '';
      matched += sessions.length;
      const folder = path.split('/').filter(Boolean).at(-1) || path;
      return `<div class="workspace-group">
        <div class="workspace-heading row" title="${html(path)}">${icon('folder')}
          <strong class="truncate">${html(folder)}</strong><span class="pill-count">${sessions.length}</span>
          <span class="small truncate">${html(path)}</span></div>
        <div class="card-grid">${sessions.map(s => desktopCard(s, desktop.sidecarReady)).join('')}</div></div>`;
    });
    const pages = snapshot.sessionPages ?? 1;
    const pager = pages > 1 ? `<div class="row session-pages">
      <button data-page="${sessionPage - 1}" ${!sessionPage ? 'disabled' : ''}>Previous</button>
      <span class="small">Page ${sessionPage + 1} of ${pages}</span>
      <button data-page="${sessionPage + 1}" ${sessionPage + 1 >= pages ? 'disabled' : ''}>Next</button></div>` : '';
    const label = archived ? 'Archived' : projects ? 'Sessions' : 'Relay sessions';
    const empty = query ? blank('No matching sessions', 'Try another filter or clear the search.')
      : blank(archived ? 'No archived sessions' : 'No active cards', archived ? 'New turns return to Sessions automatically.' : 'Open Archived to restore sessions.');
    const count = query ? matched + ' of ' + desktop.sessions.length
      : archived ? snapshot.archiveCount : snapshot.sessionCount ?? desktop.sessions.length;
    update('desktop', `<div class="section-title row"><h2>${label}</h2><span class="pill-count">${html(count)}</span>
      ${snapshot.desktop && !desktop.sidecarReady ? '<span class="tag warning">Sidecar offline</span>' : ''}${archiveControls()}</div>${pager}
      ${sections.join('') || empty}`);
  }

  async function openFile(rawPath: string, worker?: Worker) {
    const path = rawPath.replace(/:\d+(?:-\d+)?$/, '');
    const root = worker?.worktree?.worktreeRoot || worker?.cwd || snapshot.combine?.workspace || snapshot.swarm?.workspace;
    if (!root || path.startsWith('/') || path.split(/[\\/]/).includes('..')) return notify(rawPath, false, true);
    const absolute = root.replace(/[\\/]$/, '') + '/' + path;
    const uri = 'file://' + absolute.replaceAll('\\', '/').replace(/^([A-Za-z]:)/, '/$1')
      .split('/').map(part => /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)).join('/');
    try {
      if (await host.openFile?.(uri)) return;
    } catch { /* The host may not have an auxiliary pane. */ }
    notify('Open this path in your editor — ' + absolute, false, true);
  }

  // Large diffs and logs stay in the same document. Only read them while
  // their disclosure is open. Key responses to the exact worker and turn.
  type Output = { key: string; body?: string; pending?: boolean; updated: number; status: string };
  const expanded = new Map<string, Output>();
  const outputKey = (w: Worker) => JSON.stringify([selectionId, w.threadId, w.turnId]);
  async function loadOutput(w: Worker, entry: Output) {
    if (entry.pending || !snapshot.swarm || !connected || document.hidden) return;
    entry.pending = true;
    entry.status = w.status;
    try {
      const data = await call<Detail>('ui_worker_detail', { swarmId: snapshot.swarm.swarmId, name: w.name, tailLines: 40 });
      entry.body = renderDetail(w, data, !!host.openFile);
    } catch (error) {
      entry.body = `<p class="attention">${html(errorText(error))}</p>`;
    } finally {
      entry.pending = false;
      entry.updated = Date.now();
      if (expanded.get(w.name) === entry) render();
    }
  }

  el('cards').addEventListener('toggle', event => {
    const details = event.target as HTMLDetailsElement;
    if (!details.isConnected) return;
    const name = details.dataset.output;
    const worker = workers.find(w => w.name === name);
    if (!name || !worker) return;
    if (!details.open) expanded.delete(name);
    else if (!expanded.has(name)) {
      const entry = { key: outputKey(worker), status: worker.status, updated: 0 };
      expanded.set(name, entry);
      void loadOutput(worker, entry);
    }
  }, true);

  function outputDisclosure(w: Worker, labelPrefix = '') {
    const entry = expanded.get(w.name);
    if (entry && entry.key !== outputKey(w)) expanded.delete(w.name);
    const output = expanded.get(w.name);
    const summary = (labelPrefix ? labelPrefix + ' · ' : '') + (w.mode === 'worktree' ? 'Changes and logs' : 'Turn output');
    return `<details data-output="${html(w.name)}" ${output ? 'open' : ''}>
      <summary data-key="output-${html(w.name)}">${html(summary)}</summary>
      <div class="output">${output?.body || '<p class="small">Loading output…</p>'}</div></details>`;
  }

  function renderRun(run: Selection) {
    const mode = modeOf(run, workers);
    el('run').dataset.mode = mode;
    update('goal', runHeader(run, workers));
    el('worker-heading').textContent = heading(mode);
    const byThread = new Map(snapshot.managedSessions?.map(s => [s.threadId, s]));
    const visible = workers.filter(w => !w.threadId || !byThread.get(w.threadId)?.control?.archived);

    if (mode === 'review') {
      const findingTotal = visible.reduce((sum, w) => sum + (w.review?.findings?.length ?? 0), 0);
      el('worker-count').textContent = String(findingTotal);
      update('worker-archive-tools', el('desktop').hidden ? archiveControls() : '');
      const outputs = new Map<string, string>();
      for (const w of visible) outputs.set(w.name, outputDisclosure(w, '@' + w.name));
      update('cards', renderReviewSection(visible, outputs, !!host.openFile));
      return;
    }

    el('worker-count').textContent = String(visible.length);
    update('worker-archive-tools', el('desktop').hidden ? archiveControls() : '');
    const cards = visible.map((w, idx) => {
      const session = w.threadId && byThread.get(w.threadId);
      let extras = '';
      if (session) {
        w = { ...w, taskSummary: w.taskSummary || session.taskSummary };
        const question = session.question;
        const label = question?.answerIn === 'antigravity' ? 'Answer question' : 'View question';
        const actions = archiveAction(session) + speedSwitch(session)
          + (question && session.control?.token ? `<button class="chat-button primary" data-chat data-key="chat-${html(session.threadId)}">${icon('chat')}${label}</button>` : '');
        extras = `<div class="footer row">${sessionTiming(session, session.status)}</div>
          ${actions ? `<div class="row session-actions" data-thread="${html(session.threadId)}">${actions}</div>` : ''}`;
      }
      if (mode !== 'combine') extras += outputDisclosure(w);
      return workerCard(w, mode, extras, idx, !!host.openFile, run);
    });
    update('cards', cards.join('') || (workers.length
      ? blank('All workers archived', 'Open Archived to restore a card.')
      : blank('Waiting for workers', 'Assignments will appear here as they start.')));
  }

  function choices(data: Snapshot): Selection[] {
    const rows: Selection[] = [...(data.swarms ?? []), ...(data.combines ?? [])];
    const current = data.combine || data.swarm;
    if (current && !rows.some(item => runId(item) === runId(current))) rows.unshift(current);
    return rows.sort((a, b) => Number(runActive(b)) - Number(runActive(a)) ||
      (Date.parse(b.updatedAt || b.createdAt || '') || 0) - (Date.parse(a.updatedAt || a.createdAt || '') || 0));
  }

  function renderModeFilters(runs: Selection[]) {
    const bar = el('mode-filters');
    if (!bar) return;
    const counts = Object.fromEntries(MODE_ORDER.map(m => [m, runs.filter(r =>
      modeOf(r, runId(r) === selectionId ? workers : r.workers) === m).length])) as Record<Mode, number>;
    const present = MODE_ORDER.filter(m => counts[m] > 0);
    bar.hidden = present.length < 2 && modeFilter === 'all';
    if (bar.hidden) return;
    const pill = (id: ModeFilter, label: string, count: number, sym?: string, toneClass = '') =>
      `<button type="button" role="tab" class="mode-pill ${toneClass}" data-mode-filter="${id}" data-key="filter-${id}" aria-selected="${modeFilter === id}">
        ${sym ? icon(sym) : ''}${label}<span>${count}</span></button>`;
    update('mode-filters', [
      pill('all', 'All', runs.length),
      ...MODE_ORDER.filter(m => counts[m] > 0 || modeFilter === m).map(m =>
        pill(m, MODES[m].title, counts[m], MODES[m].symbol, MODES[m].color)),
    ].join(''));
  }

  function renderEmptyHints(kind: 'none' | 'mux' | 'resetFilter') {
    const hints = el('empty-hints');
    if (!hints) return;
    hints.hidden = kind === 'none';
    if (kind === 'none') return;
    if (kind === 'resetFilter') {
      update('empty-hints', '<button type="button" class="primary" data-mode-filter="all">Show all modes</button>');
      return;
    }
    const prefix = host.hostKind === 'codex' ? '$mux:' : '/mux-';
    update('empty-hints', MODE_ORDER.map(m => {
      const meta = MODES[m];
      return `<span class="hint-chip ${meta.color}">${icon(meta.symbol)}<code>${prefix}${m}</code><span>${meta.desc}</span></span>`;
    }).join(''));
  }

  let loading = true;
  function render() {
    const projects = panel === 'projects';
    const run = snapshot.combine || snapshot.swarm;
    const allRuns = choices(snapshot);
    const filteredRuns = projects ? [] : (modeFilter === 'all'
      ? allRuns
      : allRuns.filter(item => modeOf(item, runId(item) === selectionId ? workers : item.workers) === modeFilter));
    for (const button of all('[data-panel]')) {
      if (button.dataset.panel === panel) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    el('scope').textContent = host.navigate ? '' : hostConversationId ? 'This bot' : scopeFromSwarm ? 'This run' : 'All bots';

    // Nav tab count badges
    const projBadge = el('projects-badge');
    if (projBadge) {
      const projCount = snapshot.sessionCount ?? (projects ? sessionRows().filter(s => !s.control?.archived).length : 0);
      projBadge.hidden = !projCount;
      if (projCount) projBadge.textContent = String(projCount);
    }
    const muxBadge = el('mux-badge');
    if (muxBadge) {
      const activeRuns = allRuns.filter(runActive).length;
      muxBadge.hidden = !allRuns.length;
      if (allRuns.length) {
        muxBadge.className = 'nav-count' + (activeRuns ? ' live' : '');
        update('mux-badge', `${activeRuns ? '<i class="dot pulse"></i>' : ''}${allRuns.length}`);
      }
    }

    el('run-tools').hidden = projects || !allRuns.length;
    if (!projects) renderModeFilters(allRuns);
    update('picker', filteredRuns.map(item => {
      const id = runId(item);
      const label = modeLabel(item, id === selectionId ? workers : item.workers);
      const date = new Date(item.createdAt || '');
      const stamp = Number.isFinite(+date) ? date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
      const name = [label, shorten(item.title || id, 58), item.status, stamp].filter(Boolean).join(' · ');
      return `<option value="${html(id)}">${html(name)}</option>`;
    }).join('') || '<option value="">No matching runs</option>');
    selector.value = filteredRuns.some(item => runId(item) === selectionId) ? selectionId : '';
    selector.disabled = !filteredRuns.length || archiving;
    selector.title = run?.title || 'Select orchestration run';
    el('run-count').textContent = filteredRuns.length + (filteredRuns.length === 1 ? ' run' : ' runs');
    const live = workers.some(running) || run?.status === 'running' || (snapshot.combines ?? []).some(c => c.status === 'running') ||
      sessionRows().some(s => running(s) && (s.source === 'worker' || snapshot.desktop?.sidecarReady));
    const failed = !el('connection').hidden;
    el('live').className = 'badge ' + (failed ? 'error' : live ? 'success' : '');
    update('live', `<i class="dot ${live && !failed ? 'pulse' : ''}"></i>${failed ? 'Offline' : loading ? 'Loading' : live ? 'Live' : 'Idle'}`);
    const warning = el('session-warning');
    warning.textContent = snapshot.sessionWarning || snapshot.archiveWarning || (snapshot.truncated ? 'Some results were shortened.' : '');
    warning.hidden = !warning.textContent;
    desktopSessions();
    chat.sync(sessionRows());
    const runVisible = !projects && !!run && !archived && filteredRuns.some(item => runId(item) === runId(run));
    el('run').hidden = !runVisible;
    const empty = el('empty');
    empty.hidden = !el('run').hidden || !el('desktop').hidden;
    if (!empty.hidden) {
      const unavailable = !projects && !!selectionId && !allRuns.length;
      const filteredEmpty = !projects && !loading && modeFilter !== 'all' && allRuns.length > 0 && !filteredRuns.length;
      const [title, hint] = failed ? ['Unable to load dashboard', 'Use Refresh to try again.']
        : loading ? [projects ? 'Loading sessions…' : 'Loading run…', '']
        : projects ? ['No sessions yet', 'Start a Bot session or attach a conversation to see its progress here.']
        : filteredEmpty ? [`No ${MODES[modeFilter as Mode].title} runs`, 'Switch the mode filter to All to view other runs.']
        : unavailable ? ['Run unavailable', 'Choose another run or reopen the dashboard.']
        : ['No multiplexer runs yet', 'Start a Swarm, Delegate, Review or Combine workflow to follow it here.'];
      empty.querySelector('h2')!.textContent = title;
      empty.querySelector('p')!.textContent = hint;
      renderEmptyHints(failed || loading || projects || unavailable ? 'none' : filteredEmpty ? 'resetFilter' : 'mux');
    }
    if (runVisible && run) renderRun(run);
    else {
      update('cards', '');
      update('goal', '');
      update('worker-archive-tools', '');
    }
    updateTimers();
  }

  function splitLegacySnapshot(data: Snapshot) {
    const current = data.swarm?.swarmId;
    if (panel === 'projects') {
      const roster = data.managedSessions?.filter(s => current && s.swarmId === current &&
        s.board === 'native' && !!s.control?.archived === archived) ?? [];
      if (data.sessionCount != null) data.sessionCount += roster.length;
      data.swarm = null;
      data.workers = [];
      return;
    }
    const member = (s: Session) => !!current && s.swarmId === current;
    if (data.desktop) data.desktop.sessions = data.desktop.sessions.filter(member);
    data.managedSessions = data.managedSessions?.filter(member);
    const members = [...(data.desktop?.sessions ?? []), ...(data.managedSessions ?? [])];
    data.archiveCount = members.filter(s => s.control?.archived).length;
    data.sessionCount = members.filter(s => s.board === 'relay').length;
    data.sessionPage = 0;
    data.sessionPages = 1;
  }

  let reorderSessions = false;
  function reloadSessions() {
    ++revision;
    reorderSessions = true;
    void refresh();
  }

  function accept(data: Snapshot) {
    for (const w of data.workers ?? []) {
      if (w.session && w.threadId) {
        (data.managedSessions ??= []).push({ ...w.session, source: 'worker', name: w.name,
          threadId: w.threadId, turnId: w.turnId, status: w.status, lastActivity: w.lastActivity,
          board: 'native', swarmId: data.swarm?.swarmId, title: '@' + w.name, workspace: w.cwd || data.swarm?.workspace || '' });
      }
    }
    if (!data.dashboardView) splitLegacySnapshot(data);
    loading = false;
    if (panel === 'multiplexers' && !selectionId) {
      const runs = choices(data);
      const initial = runs.find(r => r.status === 'running') || (data.swarm?.status === 'active' && data.swarm)
        || runs.find(r => r.status === 'active') || runs[0];
      if (initial) {
        selectionId = runId(initial);
        if (!data.swarm || runId(data.swarm) !== selectionId) {
          snapshot = { swarms: data.swarms, combines: data.combines };
          loading = true;
          render();
          void refresh();
          return;
        }
      }
    }
    if (reorderSessions || (snapshot.sessionPage ?? 0) !== (data.sessionPage ?? 0)) projectGroups.clear();
    reorderSessions = false;
    snapshot = data;
    sessionPage = data.sessionPage ?? 0;
    const questions = new Map(data.managedSessions?.map(s => [s.threadId, s.question?.questionId]));
    workers = data.combine?.workers ?? (data.workers ?? []).map(w => {
      const questionId = w.threadId && questions.get(w.threadId);
      return questionId ? { ...w, questionId } : w;
    });
    for (const [name, entry] of expanded) {
      const worker = workers.find(w => w.name === name);
      if (!worker || outputKey(worker) !== entry.key) expanded.delete(name);
      else if (worker.status !== entry.status || (running(worker) && Date.now() - entry.updated > 4000)) void loadOutput(worker, entry);
    }
    el('connection').hidden = true;
    render();
    if (restoreScroll != null) {
      main.scrollTop = restoreScroll;
      restoreScroll = undefined;
    }
  }

  function showError(error: unknown) {
    el('connection').textContent = errorText(error);
    el('connection').hidden = false;
    render();
  }

  let revision = 0;
  let polling = false;
  let queued = false;
  let timer: number;
  async function refresh() {
    clearTimeout(timer);
    if (!connected || document.hidden || (!entryReceived && host.waitingForEntry)) return;
    if (polling) {
      queued = true;
      return;
    }
    polling = true;
    refreshButton.setAttribute('aria-busy', 'true');
    const generation = revision;
    try {
      const data = await call<Snapshot>('ui_snapshot', { ...dashboardArgs(), ...(archived && { archived }) });
      if (generation !== revision) return;
      if (scopeFromSwarm && data.hostConversationId) {
        hostConversationId = data.hostConversationId;
        scopeFromSwarm = false;
      }
      accept(data);
    } catch (error) {
      if (!legacyTools && errorText(error).includes('Unexpected argument: dashboardView')) {
        legacyTools = true;
        queued = true;
      } else if (generation === revision) showError(error);
    } finally {
      polling = false;
      refreshButton.setAttribute('aria-busy', 'false');
      const active = workers.some(running) || (snapshot.combines ?? []).some(c => c.status === 'running') ||
        sessionRows().some(s => s.status === 'working' ||
          (s.dispatch && !['ended', 'aborted'].includes(s.dispatch.phase)));
      if (connected && !document.hidden) timer = window.setTimeout(refresh, queued ? 0 : active ? 1500 : 2500);
      queued = false;
    }
  }

  function navigate(next: Panel, id = '') {
    if (archiving) return;
    if (host.navigate) host.navigate(next, id);
    else switchPanel(next, id);
  }

  function switchPanel(next: Panel, target = '') {
    if (archiving || (panel === next && (!target || selectionId === target))) return;
    projectGroups.clear();
    if (panel === 'projects') projectPosition = { page: sessionPage, scroll: main.scrollTop, archived };
    ++revision;
    opening = undefined;
    clearSelection();
    panel = next;
    const projects = next === 'projects';
    archived = projects && projectPosition.archived;
    sessionPage = projects ? projectPosition.page : 0;
    restoreScroll = projects ? projectPosition.scroll : undefined;
    main.scrollTop = 0;
    notify('');
    if (target) {
      modeFilter = 'all';
      selectionId = target;
    }
    expanded.clear();
    snapshot = { swarms: snapshot.swarms, combines: snapshot.combines };
    workers = [];
    loading = true;
    render();
    void refresh();
  }

  selector.onchange = () => { if (selector.value) navigate('multiplexers', selector.value); };
  search.oninput = () => { clearSelection(); render(); };
  settingsButton.onclick = () => settings.open();
  refreshButton.onclick = () => {
    if (!connected) void connect();
    else {
      for (const entry of expanded.values()) entry.status = '';
      reloadSessions();
    }
  };
  el('notice').querySelector('button')!.onclick = () => notify('');

  el('desktop').addEventListener('pointerdown', event => {
    if (panel !== 'projects' || !event.isPrimary || event.button !== 0) return;
    const id = (event.target as Element).closest<HTMLElement>('[data-thread]')?.dataset.thread;
    const row = id ? sessionRows().find(s => s.threadId === id) : undefined;
    clearTimeout(pressTimer);
    listPress = { pointerId: event.pointerId, row };
    pressTimer = window.setTimeout(releaseList, 10000);
  });
  window.addEventListener('click', releaseList);
  window.addEventListener('pointerup', event => {
    if (listPress?.pointerId !== event.pointerId) return;
    clearTimeout(pressTimer);
    pressTimer = window.setTimeout(releaseList, 400);
  }, true);
  window.addEventListener('pointercancel', event => {
    if (listPress?.pointerId === event.pointerId) releaseList();
  }, true);
  window.addEventListener('blur', releaseList);

  el('desktop').addEventListener('click', event => {
    const target = event.target as Element;
    const threadId = target.closest<HTMLElement>('[data-thread]')?.dataset.thread;
    const row = threadId ? sessionRows().find(s => s.threadId === threadId) : undefined;
    const pressed = listPress?.row;
    if (pressed && (!row || threadId !== pressed.threadId || row.control?.token !== pressed.control?.token ||
        (target.closest('[data-archive], [data-speed]') && row.turnId !== pressed.turnId) ||
        (target.closest('[data-speed]') && row.control?.nextFast !== pressed.control?.nextFast))) {
      event.stopPropagation();
      releaseList();
      return;
    }
    const group = target.closest<HTMLButtonElement>('[data-swarm]')?.dataset.swarm;
    if (group) return navigate('multiplexers', group);
    if (target.closest('.session-rate, [data-speed], [data-archive], [data-batch]')) return;
    const page = target.closest<HTMLButtonElement>('[data-page]')?.dataset.page;
    if (page !== undefined) {
      clearSelection();
      sessionPage = Number(page);
      main.scrollTop = 0;
      reloadSessions();
      return;
    }
    if (!threadId || !row || event.detail > 1) return;
    const sel = window.getSelection();
    if (!target.closest('button') && sel && !sel.isCollapsed && sel.containsNode(target, true)) return;
    if (target.closest('[data-chat]') || !row.control?.canOpen) chat.open(row);
    else void openSession(threadId);
  });

  document.addEventListener('click', event => {
    const target = (event.target as Element).closest<HTMLElement>('button');
    if (!target) return;
    if (target.dataset.panel) return navigate(target.dataset.panel as Panel);
    if (target.dataset.modeFilter) {
      const next = target.dataset.modeFilter as ModeFilter;
      if (modeFilter !== next) {
        modeFilter = next;
        archived = false;
        clearSelection();
        const allRuns = choices(snapshot);
        const matching = next === 'all' ? allRuns : allRuns.filter(r =>
          modeOf(r, runId(r) === selectionId ? workers : r.workers) === next);
        if (matching.length && !matching.some(r => runId(r) === selectionId)) {
          navigate('multiplexers', runId(matching[0]));
          return;
        }
        render();
      }
      return;
    }
    if (target.dataset.archive || target.dataset.batch) return archiveClick(target);
    if (target.dataset.speed !== undefined) return void changeSpeed(target.dataset.speed);
    if (target.dataset.chat !== undefined && target.closest('#cards')) {
      const threadId = target.closest<HTMLElement>('[data-thread]')?.dataset.thread;
      const session = snapshot.managedSessions?.find(s => s.threadId === threadId);
      if (session) chat.open(session);
    }
    if (target.dataset.file) {
      const name = target.closest<HTMLElement>('[data-output]')?.dataset.output
        || target.closest<HTMLElement>('[data-worker]')?.dataset.worker;
      const worker = name ? workers.find(w => w.name === name) : undefined;
      void openFile(target.dataset.file, worker);
    }
  });

  function input(args?: Args) {
    ++revision;
    projectGroups.clear();
    entryReceived = true;
    archived = false;
    clearSelection();
    sessionPage = 0;
    const nextHost = typeof args?.hostConversationId === 'string' ? args.hostConversationId : undefined;
    const nextSwarm = typeof args?.swarmId === 'string' ? args.swarmId : '';
    panel = nextSwarm ? 'multiplexers' : 'projects';
    modeFilter = 'all';
    projectPosition = { page: 0, scroll: 0, archived: false };
    restoreScroll = undefined;
    search.value = '';
    loading = true;
    main.scrollTop = 0;
    opening = { swarm: nextSwarm, host: nextHost };
    scopeFromSwarm = !!nextSwarm && nextHost === undefined;
    snapshot = {};
    workers = [];
    expanded.clear();
    hostConversationId = nextHost;
    selectionId = nextSwarm;
    if (connected) {
      render();
      void refresh();
    }
  }

  function result(data: Snapshot) {
    if (entryReceived && !opening) return;
    if ((opening?.swarm && data.swarm?.swarmId !== opening.swarm) ||
        (opening?.host && data.hostConversationId !== opening.host)) return;
    opening = undefined;
    if (entryReceived && snapshot.swarms) return;
    entryReceived = true;
    ++revision;
    hostConversationId = data.hostConversationId;
    scopeFromSwarm = !!data.scopeFromSwarm;
    accept(data);
    if (connected) void refresh();
  }

  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (document.hidden) releaseList();
    else void refresh();
  });

  async function connect() {
    refreshButton.disabled = true;
    try {
      await host.connect({
        input, result, route: switchPanel,
        ready() {
          connected = true;
          settingsButton.disabled = false;
          refreshButton.disabled = false;
          void refresh();
        },
        close() {
          ++revision;
          connected = false;
          clearTimeout(timer);
          window.clearInterval(clock);
        },
        error(error) { refreshButton.disabled = false; showError(error); },
      });
    } catch (error) {
      refreshButton.disabled = false;
      showError(error);
    }
  }
  void connect();
}
