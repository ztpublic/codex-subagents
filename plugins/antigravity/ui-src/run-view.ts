import { providerLabel, type Session } from './session-panel';

export type Mode = 'swarm' | 'delegate' | 'review' | 'combine';
export type ModeFilter = 'all' | Mode;
type Finding = { severity?: string | null; title?: string; location?: string; body?: string; fix?: string };
type Review = { summary?: string; findings?: Finding[]; structured?: boolean };
type Report = {
  summary?: string; status?: string; verification?: string; approach?: string; caveats?: string;
  filesChanged?: string[]; files_changed?: string[]; blockers?: string[];
};
export type Worker = {
  name: string; provider?: string; isHost?: boolean; workflow?: Mode; status: string; role?: string; mode?: string;
  model?: string; effort?: string; threadId?: string; turnId?: string; owns?: string[];
  session?: Pick<Session, 'control' | 'question' | 'sandbox' | 'usage'>;
  taskSummary?: string; currentStep?: string; lastActivity?: string; cwd?: string;
  error?: string; warning?: string; questionId?: string;
  worktree?: { branchName: string; worktreeRoot: string } | null; branch?: string;
  killed?: boolean; worktreeRemoved?: boolean; diffStat?: string;
  hasSnapshot?: boolean; landed?: boolean;
  tokenUsage?: { total?: { totalTokens: number }; totalTokens?: number };
  handoff?: Report; result?: string; review?: Review; reviewScope?: string; filesChanged?: string[] | number;
};
type Run = {
  title: string; workflow?: Mode; goal?: string; status: string; workspace?: string;
  createdAt?: string; updatedAt?: string; workers?: Worker[];
};
export type Swarm = Run & { swarmId: string; relays?: { name: string }[] };
export type Combine = Run & {
  combineId: string; mode?: string; baseCommit?: string;
  landedProvider?: string; landedStrategy?: string; landedAt?: string;
};
export type Selection = Swarm | Combine;
export type Detail = {
  logTail?: string; truncated?: boolean; result?: string; finalMessage?: string;
  diff?: { statText?: string; diffText?: string; untrackedFiles?: string[]; truncated?: boolean };
  events?: { time: string; method: string; params?: {
    item?: { command?: string; tool?: string; type?: string }; turn?: { status: string };
    error?: { message: string }; delta?: string;
  } }[];
};

export const MODE_ORDER: Mode[] = ['swarm', 'delegate', 'review', 'combine'];
export const MODES: Record<Mode, { title: string; heading: string; color: string; symbol: string; desc: string }> = {
  swarm: { title: 'Swarm', heading: 'Team workers', color: 'info', symbol: 'team', desc: 'Parallel team' },
  delegate: { title: 'Delegate', heading: 'Deliverables', color: 'cyan', symbol: 'bolt', desc: 'Focused tasks' },
  review: { title: 'Review', heading: 'Findings', color: 'warning', symbol: 'shield', desc: 'Code review' },
  combine: { title: 'Combine', heading: 'Provider results', color: 'violet', symbol: 'merge', desc: 'Multi-model' },
};
const SEVERITIES = ['Critical', 'High', 'Medium', 'Low'] as const;

export const html = (value: unknown) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
export const icon = (id: string) => `<svg class="icon" aria-hidden="true"><use href="#${id}"/></svg>`;
export const blank = (title: string, hint: string) =>
  `<div class="blank"><h2>${html(title)}</h2><p>${html(hint)}</p></div>`;
export const shorten = (text: string, limit: number) => text.length > limit ? text.slice(0, limit - 1) + '…' : text;
const basename = (p?: string) => (p || '').split(/[\\/]/).filter(Boolean).at(-1) || p || '';

export const running = (w: { status: string }) => ['starting', 'working', 'running', 'interrupting'].includes(w.status);
export const runActive = (run: { status: string }) => ['active', 'running', 'ready'].includes(run.status);

export function workerStatus(w: Worker) {
  if (w.killed) return 'killed';
  if (w.status !== 'waiting') return w.status;
  return w.handoff?.status || (w.result || w.review ? 'completed' : 'waiting');
}
const done = (w: Worker) => ['done', 'finished', 'completed'].includes(workerStatus(w));
const tokens = (w: Worker) => w.tokenUsage?.total?.totalTokens ?? w.tokenUsage?.totalTokens ?? 0;
const countFmt = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const problem = (state: string) => ['failed', 'blocked', 'error', 'killed', 'interrupted', 'cancelled'].includes(state);
const reviewWorker = (w: Worker) => w.workflow === 'review' || !!w.review ||
  (w.name.startsWith('review-') && ['reviewer', 'independent reviewer'].includes(w.role || ''));

export const runId = (run: Selection) => 'combineId' in run ? 'combine:' + run.combineId : run.swarmId;
export const modeOf = (run: Selection, workers = run.workers): Mode => {
  if ('combineId' in run) return 'combine';
  if (run.workflow === 'delegate' || run.workflow === 'review' || run.workflow === 'swarm') return run.workflow;
  if (workers?.length && workers.every(reviewWorker)) return 'review';
  if (workers?.some(w => w.workflow === 'delegate')) return 'delegate';
  if (/^code review\b/i.test(run.title || '')) return 'review';
  return 'swarm';
};
export const modeLabel = (run: Selection, workers?: Worker[]) => MODES[modeOf(run, workers)].title;
export const modeIcon = (run: Selection, workers?: Worker[]) => MODES[modeOf(run, workers)].symbol;
export const modeColor = (run: Selection, workers?: Worker[]) => MODES[modeOf(run, workers)].color;
export const heading = (mode: Mode) => MODES[mode].heading;

function toneOf(state: string) {
  const s = (state || '').toLowerCase();
  if (problem(s) || s === 'critical') return 'error';
  if (s === 'high') return 'high';
  if (running({ status: s }) || s === 'low' || s === 'reviewing') return 'info';
  if (['done', 'completed', 'ready', 'ready to combine', 'landed', 'finished', 'active', 'clean'].includes(s)) return 'success';
  if (['pending', 'needs_review', 'question', 'unknown', 'waiting', 'medium'].includes(s) || /^\d+ findings?$/.test(s)) return 'warning';
  return '';
}

function sentenceCase(label: string) {
  const clean = (label || 'Unknown').replaceAll('_', ' ');
  return clean ? clean[0].toUpperCase() + clean.slice(1) : 'Unknown';
}

export function badge(state: string, live = running({ status: state })) {
  const tone = toneOf(state);
  return `<span class="badge ${tone}"><i class="dot ${live ? 'pulse' : ''}"></i>${html(sentenceCase(state))}</span>`;
}

function providerShort(id?: string) {
  return id === 'codex' ? 'GPT' : id === 'antigravity' ? 'Gemini' : id === 'grok' ? 'Grok' : id || 'Agent';
}

function initials(name: string) {
  const [first = '', second] = name.replace(/^@/, '').split(/[-_ ]+/);
  return ((first[0] ?? '') + (second?.[0] ?? first[1] ?? '')).toUpperCase() || '?';
}

function avatar(name: string, index: number) {
  const color = ['info', 'violet', 'success', 'cyan', 'warning'][Math.max(index, 0) % 5];
  return `<span class="avatar ${color}" aria-hidden="true">${html(initials(name))}</span>`;
}

function expandableText(key: string, text: string, previewChars = 320, label = 'Show full text') {
  const clean = text.trim();
  if (!clean) return '';
  if (clean.length <= previewChars && clean.split('\n').length <= 6) {
    return `<p class="outcome-text">${html(clean)}</p>`;
  }
  const preview = shorten(clean.split('\n').slice(0, 5).join('\n'), previewChars);
  return `<p class="outcome-text">${html(preview)}</p>
    <details class="expandable" data-expand="${html(key)}">
      <summary>${html(label)}</summary>
      <div class="expandable-body">${html(clean)}</div>
    </details>`;
}

function fileChips(files: string[], keyPrefix: string, canOpen: boolean, limit = 6) {
  const list = [...new Set(files.filter(f => typeof f === 'string' && f.trim()))];
  if (!list.length) return '';
  const chip = (f: string) => canOpen
    ? `<button type="button" class="file-chip" data-file="${html(f)}" data-key="file-${html(keyPrefix)}-${html(f)}" title="Open ${html(f)}">${icon('file')}<span class="truncate">${html(f)}</span></button>`
    : `<span class="file-chip static" title="${html(f)}">${icon('file')}<span class="truncate">${html(f)}</span></span>`;
  const visible = list.slice(0, limit).map(chip).join('');
  if (list.length <= limit) return `<div class="file-chips">${visible}</div>`;
  return `<div class="file-chips">${visible}</div>
    <details class="expandable" data-expand="files-${html(keyPrefix)}">
      <summary>+${list.length - limit} more file${list.length - limit === 1 ? '' : 's'}</summary>
      <div class="file-chips" style="margin-top:6px">${list.slice(limit).map(chip).join('')}</div>
    </details>`;
}

function gitInfo(branch?: string, stat?: string) {
  if (!branch && !stat) return '';
  const added = stat?.match(/(\d+) insertions?\(\+\)/)?.[1];
  const removed = stat?.match(/(\d+) deletions?\(-\)/)?.[1];
  const summaryLine = stat?.trim().split('\n').at(-1) || '';
  const delta = added || removed
    ? `<span class="added">+${added || 0}</span> <span class="removed">−${removed || 0}</span>`
    : html(summaryLine);
  return `<div class="git row">${icon('branch')}<span class="truncate" title="${html(branch || 'Changes')}">${html(branch || 'Workspace changes')}</span>
    ${delta ? `<span class="delta" title="${html(stat || '')}">${delta}</span>` : ''}</div>`;
}

function metric(title: string, value: string | number, symbol: string, color: string, extra = '') {
  return `<div class="metric ${color} ${extra}"><span class="row">${icon(symbol)}${title}</span><strong>${value}</strong></div>`;
}

function extractReview(w: Worker): Review {
  let report = w.review;
  const raw = w.result || report?.summary || w.handoff?.summary || '';
  if (raw && !report?.findings?.length && !report?.structured) {
    try {
      const cleaned = raw.trim().replace(/^```(?:json)?\s*\n|\n```$/gi, '');
      const parsed = JSON.parse(cleaned);
      if (Array.isArray(parsed?.findings)) {
        return { summary: typeof parsed.summary === 'string' ? parsed.summary : '', findings: parsed.findings, structured: true };
      }
    } catch { /* Keep text as submitted. */ }
  }
  if (report) return { summary: report.summary || '', findings: report.findings || [], structured: report.structured ?? (report.findings?.length ?? 0) > 0 };
  return { summary: raw, findings: [], structured: false };
}

function reviewAggregate(workers: Worker[]) {
  const findings: (Finding & { reviewer: string })[] = [];
  const summaries: { reviewer: string; text: string }[] = [];
  let anyStructured = false;
  for (const w of workers) {
    const rev = extractReview(w);
    if (rev.structured) anyStructured = true;
    if (rev.summary) summaries.push({ reviewer: w.name, text: rev.summary });
    for (const f of rev.findings ?? []) {
      if (f && typeof f === 'object') findings.push({ ...f, reviewer: w.name });
    }
  }
  const rank = (sev?: string | null) => {
    const idx = SEVERITIES.indexOf((sev || '') as typeof SEVERITIES[number]);
    return idx < 0 ? 99 : idx;
  };
  findings.sort((a, b) => rank(a.severity) - rank(b.severity));
  const counts = Object.fromEntries(SEVERITIES.map(s => [s, findings.filter(f => f.severity === s).length])) as Record<typeof SEVERITIES[number], number>;
  return { findings, summaries, counts, anyStructured };
}

export function runHeader(run: Selection, workers: Worker[]) {
  const mode = modeOf(run, workers);
  const { title, color, symbol } = MODES[mode];
  const totalTokens = workers.reduce((sum, w) => sum + tokens(w), 0);
  const liveCount = workers.filter(running).length;
  const doneCount = workers.filter(done).length;
  const failCount = workers.filter(w => problem(workerStatus(w))).length;
  const waitingCount = workers.filter(w => w.status === 'waiting' && !done(w)).length;
  const date = new Date(run.createdAt || '');
  const stamp = Number.isFinite(+date)
    ? date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  const id = runId(run);

  const pills: string[] = [];
  let runState = run.status;
  let isLive = liveCount > 0 || run.status === 'running';
  let subStrip = '';

  if (mode === 'swarm') {
    pills.push(`<span class="tag">${workers.length} worker${workers.length === 1 ? '' : 's'}</span>`);
    if ('relays' in run && run.relays?.length) {
      pills.push(`<span class="tag">${run.relays.length} relay${run.relays.length === 1 ? '' : 's'}</span>`);
    }
    subStrip = `<div class="kpi-strip">
      ${metric('Working', liveCount, 'pulse', 'info')}
      ${metric('Waiting', waitingCount, 'clock', 'warning')}
      ${metric('Done', doneCount, 'check', 'success')}
      ${metric('Tokens', totalTokens ? countFmt.format(totalTokens) : '0', 'tokens', 'violet')}
    </div>`;
  } else if (mode === 'delegate') {
    const total = workers.length;
    const pct = (n: number) => total ? `${Math.round((n / total) * 100)}%` : '0%';
    pills.push(`<span class="tag">${total} task${total === 1 ? '' : 's'}</span>`);
    if (totalTokens) pills.push(`<span class="tag mono">${countFmt.format(totalTokens)} tokens</span>`);
    if (!isLive && doneCount === total && total > 0) runState = 'completed';
    subStrip = `<div class="progress-panel">
      <div class="row progress-head">
        <strong>${doneCount} of ${total} delegated task${total === 1 ? '' : 's'} completed</strong>
        <div class="row tags">
          ${liveCount ? `<span class="tag info">${liveCount} running</span>` : ''}
          ${failCount ? `<span class="tag error">${failCount} failed</span>` : ''}
          ${!isLive && doneCount === total && total > 0 ? '<span class="tag success">All delivered</span>' : ''}
        </div>
      </div>
      <div class="progress-track" role="progressbar" aria-valuenow="${doneCount}" aria-valuemin="0" aria-valuemax="${total}">
        ${doneCount ? `<div class="progress-seg done" style="width:${pct(doneCount)}"></div>` : ''}
        ${liveCount ? `<div class="progress-seg working" style="width:${pct(liveCount)}"></div>` : ''}
        ${failCount ? `<div class="progress-seg failed" style="width:${pct(failCount)}"></div>` : ''}
      </div>
    </div>`;
  } else if (mode === 'review') {
    const { findings, counts, anyStructured } = reviewAggregate(workers);
    const scope = workers.find(w => w.reviewScope)?.reviewScope || run.goal;
    if (scope) pills.push(`<span class="tag">${html(shorten(scope, 48))}</span>`);
    pills.push('<span class="tag cyan">Read-only</span>');
    if (totalTokens) pills.push(`<span class="tag mono">${countFmt.format(totalTokens)} tokens</span>`);
    if (isLive) runState = 'reviewing';
    else if (failCount) runState = 'failed';
    else if (workers.length) runState = findings.length ? `${findings.length} finding${findings.length === 1 ? '' : 's'}` : anyStructured ? 'clean' : 'completed';
    subStrip = `<div class="kpi-strip">
      ${metric('Critical', counts.Critical, 'alert', 'error', counts.Critical ? 'active-tone' : 'muted-zero')}
      ${metric('High', counts.High, 'alert', 'high', counts.High ? 'active-tone' : 'muted-zero')}
      ${metric('Medium', counts.Medium, 'alert', 'warning', counts.Medium ? 'active-tone' : 'muted-zero')}
      ${metric('Low', counts.Low, 'check', 'info', counts.Low ? 'active-tone' : 'muted-zero')}
    </div>`;
  } else if ('combineId' in run) {
    const modePill = run.mode === 'readonly'
      ? '<span class="tag cyan">Read-only analysis</span>'
      : `<span class="tag violet">Isolated worktrees${run.baseCommit ? ' · ' + html(run.baseCommit.slice(0, 8)) : ''}</span>`;
    pills.push(modePill, `<span class="tag">${doneCount}/${workers.length} completed</span>`);
    if (run.status === 'ready') runState = 'Ready to combine';
    const landed = run.landedProvider ? `<div class="landed-banner">
      ${icon('check')}
      <span>Landed base from <strong>${html(providerLabel(run.landedProvider) || run.landedProvider)}</strong>${run.landedStrategy ? ` via <code>${html(run.landedStrategy)}</code>` : ''}</span>
      ${run.landedAt ? `<span class="small">${html(new Date(run.landedAt).toLocaleString())}</span>` : ''}
    </div>` : '';
    const chips = workers.length ? `<div class="provider-strip">${workers.map(w => {
      const cLive = running(w) || w.status === 'pending';
      const isLanded = w.landed || run.landedProvider === w.provider;
      return `<div class="provider-chip${isLanded ? ' landed' : ''}">
        <i class="dot ${toneOf(w.status)} ${cLive ? 'pulse' : ''}"></i>
        <strong>${html(providerLabel(w.provider) || providerShort(w.provider))}</strong>
        <span class="small">${html(w.status)}</span>
        ${isLanded ? '<span class="tag success">Landed</span>' : ''}
      </div>`;
    }).join('')}</div>` : '';
    const taskCard = run.goal && run.goal.trim() && run.goal.trim() !== (run.title || '').trim()
      ? `<div class="review-summary-card"><h4>Shared task</h4>${expandableText('combine-task-' + run.combineId, run.goal, 280, 'Expand full task')}</div>` : '';
    subStrip = `${landed}${chips}${taskCard}`;
  }

  const reviewScopeText = mode === 'review' ? (workers.find(w => w.reviewScope)?.reviewScope || run.goal || '') : '';
  const showGoal = mode !== 'combine' && run.goal && run.title && run.title.trim() !== run.goal.trim()
    && (!reviewScopeText || run.goal.trim() !== reviewScopeText.trim());
  return `<div class="run-hero">
    <div class="row run-meta">
      <span class="tag mode-tag ${color}">${icon(symbol)}${title}</span>${badge(runState, isLive)}
      ${pills.join('')}
      ${stamp ? `<time>${html(stamp)}</time>` : ''}
    </div>
    <h1>${html(run.title || run.goal || title)}</h1>
    ${showGoal ? expandableText('goal-' + id, run.goal!, 260, 'Expand brief') : ''}
    ${run.workspace ? `<div class="row path">${icon('folder')}<strong class="truncate">${html(basename(run.workspace))}</strong><code class="truncate" title="${html(run.workspace)}">${html(run.workspace)}</code></div>` : ''}
  </div>${subStrip}`;
}

export function renderReviewSection(workers: Worker[], extrasByWorker: Map<string, string>, canOpen: boolean) {
  const { findings, summaries, anyStructured } = reviewAggregate(workers);
  const live = workers.some(running);
  const hasFailure = workers.some(w => problem(workerStatus(w)));
  const finished = workers.length > 0 && !live;

  const reviewerStrip = workers.length ? `<div class="reviewer-strip">${workers.map((w, idx) => {
    const meta = [providerLabel(w.provider), w.model, w.effort].filter(Boolean).join(' · ');
    return `<div class="reviewer-pill">
      <div class="row">
        ${avatar(w.name, idx)}
        <div class="identity">
          <strong class="truncate">@${html(w.name)}</strong>
          <div class="small truncate">${html(meta || 'Independent reviewer')}</div>
        </div>
      </div>
      ${badge(workerStatus(w), running(w))}
    </div>`;
  }).join('')}</div>` : '';

  const errors = workers.filter(w => w.error).map(w =>
    `<div class="inline-banner error">${icon('alert')}<p><strong>@${html(w.name)}:</strong> ${html(w.error)}</p></div>`).join('');

  let body = '';
  if (live && !findings.length) {
    const step = workers.find(running)?.currentStep || 'Auditing changes for regressions, security issues, and edge cases…';
    body = `<div class="inline-banner info">${icon('pulse')}<p><strong>Review in progress</strong> — ${html(step)}</p></div>`;
  } else if (findings.length) {
    const cards = findings.map((f, i) => {
      const sev = f.severity || 'Finding';
      const sevClass = toneOf(sev) || 'warning';
      const loc = f.location?.trim() || '';
      const fileTarget = loc ? loc.replace(/:\d+(?:-\d+)?$/, '') : '';
      return `<article class="finding-card ${sevClass}">
        <div class="row finding-head">
          <span class="badge ${sevClass}">${html(sev)}</span>
          ${loc ? (canOpen
            ? `<button type="button" class="file-chip" data-file="${html(fileTarget)}" data-key="finding-${i}" title="Open ${html(loc)}">${icon('open')}${html(loc)}</button>`
            : `<code class="file-chip static">${html(loc)}</code>`) : ''}
          ${workers.length > 1 ? `<span class="small" style="margin-left:auto">@${html(f.reviewer)}</span>` : ''}
        </div>
        ${f.title ? `<div class="finding-title">${html(f.title)}</div>` : ''}
        ${f.body ? `<p class="finding-body">${html(f.body)}</p>` : ''}
        ${f.fix ? `<div class="finding-fix"><strong>Suggested fix</strong><p>${html(f.fix)}</p></div>` : ''}
      </article>`;
    }).join('');
    body = `
      ${summaries.length ? `<div class="review-summary-card"><h4>Review summary</h4>${summaries.map(s => `<p>${html(s.text)}</p>`).join('')}</div>` : ''}
      <div class="findings-list">${cards}</div>`;
  } else if (finished && !hasFailure) {
    if (anyStructured) {
      body = `<div class="clean-review">
        ${icon('check')}
        <div>
          <h3>No actionable findings</h3>
          ${summaries.length ? summaries.map(s => `<p>${html(s.text)}</p>`).join('') : '<p>The independent review completed with no substantiated regressions.</p>'}
        </div>
      </div>`;
    } else {
      body = `<div class="review-summary-card">
        <h4>Review assessment</h4>
        ${summaries.length ? summaries.map(s => `<p>${html(s.text)}</p>`).join('') : '<p>Review completed without structured findings.</p>'}
      </div>`;
    }
  } else if (!workers.length) {
    body = blank('Waiting for reviewer', 'Findings will appear here as soon as the review finishes.');
  }

  const outputs = workers.map(w => extrasByWorker.get(w.name) || '').filter(Boolean).join('');
  return `<div class="review-stack">${reviewerStrip}${errors}${body}${outputs ? `<div class="review-outputs">${outputs}</div>` : ''}</div>`;
}

function workerFiles(w: Worker): string[] {
  const h = w.handoff;
  if (Array.isArray(h?.filesChanged) && h.filesChanged.length) return h.filesChanged;
  if (Array.isArray(h?.files_changed) && h.files_changed.length) return h.files_changed;
  if (Array.isArray(w.filesChanged) && w.filesChanged.length) return w.filesChanged;
  return [];
}

export function workerCard(w: Worker, mode: Mode, extras: string, index: number, canOpen: boolean, run?: Selection) {
  const st = workerStatus(w);
  const live = running(w);
  const isCombine = mode === 'combine';
  const h = w.handoff;
  const files = workerFiles(w);

  if (isCombine) {
    const label = providerLabel(w.provider) || providerShort(w.provider);
    const modelLine = [w.model, w.effort].filter(Boolean).join(' · ');
    const isLanded = !!w.landed || (run && 'combineId' in run && run.landedProvider === w.provider);
    const runRunning = run?.status === 'running';
    let body = '';
    if (runRunning || live || w.status === 'pending') {
      const msg = w.status === 'pending' ? 'Waiting for the host subagent…'
        : w.status === 'completed' ? 'Report held until all selected providers finish.'
        : (run && 'combineId' in run && run.mode === 'readonly') ? 'Analyzing task independently…'
        : 'Working independently in an isolated worktree…';
      body = `<div class="candidate-state"><i class="dot ${toneOf(w.status)} ${w.status !== 'completed' ? 'pulse' : ''}"></i><span>${html(msg)}</span></div>`;
    } else if (problem(st)) {
      body = `<div class="inline-banner error">${icon('alert')}<p>${html(w.error || `Worker ${st}.`)}</p></div>`;
    } else if (h || files.length) {
      body = `
        ${h?.summary ? `<div class="report-section"><h4>Summary</h4>${expandableText(`combine-${w.provider}-sum`, h.summary, 420, 'Expand full summary')}</div>` : ''}
        ${h?.approach ? `<div class="report-section"><h4>Approach</h4>${expandableText(`combine-${w.provider}-app`, h.approach, 280, 'Expand approach')}</div>` : ''}
        ${h?.verification ? `<div class="meta-callout"><strong>Verification</strong><p>${html(h.verification)}</p></div>` : ''}
        ${files.length ? `<div class="report-section"><h4>Files changed (${files.length})</h4>${fileChips(files, 'c-' + w.provider, canOpen, 8)}</div>` : ''}
        ${h?.caveats ? `<div class="meta-callout caveat"><strong>Caveats</strong><p>${html(h.caveats)}</p></div>` : ''}
      `;
    } else {
      body = '<p class="small">No report submitted.</p>';
    }
    return `<article class="card candidate-card${isLanded ? ' landed' : ''}" data-worker="${html(w.name)}">
      <div class="row card-title">
        ${avatar(providerShort(w.provider), index)}
        <div class="identity">
          <h3 class="truncate">${html(label)}</h3>
          ${modelLine ? `<p class="small truncate">${html(modelLine)}</p>` : ''}
        </div>
        ${badge(st, live)}
      </div>
      <div class="tags row">
        ${w.isHost ? '<span class="tag info">Host</span>' : '<span class="tag">External</span>'}
        ${isLanded ? '<span class="tag success">Landed base</span>' : ''}
        ${w.hasSnapshot ? '<span class="tag violet">Sealed snapshot</span>' : ''}
      </div>
      ${body}
      ${gitInfo(w.branch, w.diffStat)}
    </article>`;
  }

  const meta = [providerLabel(w.provider), w.model, w.effort].filter(Boolean).join(' · ');
  const branch = w.worktree?.branchName || w.branch;
  const summary = h?.summary || w.result || '';
  const previewLimit = mode === 'delegate' ? 460 : 300;
  const showAssignment = mode === 'delegate' || (mode === 'swarm' && live);

  return `<article class="card worker" data-worker="${html(w.name)}">
    <div class="row card-title">
      ${avatar(w.name, index)}
      <div class="identity">
        <h3 class="truncate" title="@${html(w.name)}">@${html(w.name)}</h3>
        <p class="truncate" title="${html(w.role || '')}">${html(w.role && w.role !== 'worker' ? w.role : mode === 'delegate' ? 'Delegated task' : 'Worker')}</p>
      </div>
      ${badge(st, live)}
    </div>
    <div class="tags row">
      ${w.mode ? `<span class="tag ${w.mode === 'worktree' ? 'violet' : 'cyan'}">${html(w.mode === 'readonly' ? 'Read only' : w.mode)}</span>` : ''}
      ${meta ? `<span class="tag">${html(meta)}</span>` : ''}
    </div>
    ${w.owns?.length ? `<div class="owns-row"><span class="small">Owns</span>${w.owns.slice(0, 6).map(o => `<span class="owns-chip" title="${html(o)}">${html(o)}</span>`).join('')}</div>` : ''}
    ${w.error ? `<div class="inline-banner error">${icon('alert')}<p>${html(w.error)}</p></div>` : ''}
    ${w.warning ? `<div class="inline-banner warning">${icon('alert')}<p>${html(w.warning)}</p></div>` : ''}
    ${w.questionId ? `<div class="inline-banner info">${icon('chat')}<p>Question pending</p></div>` : ''}
    <div class="outcome-block">
      ${showAssignment && w.taskSummary ? `<div class="report-section"><h4>Assignment</h4><p>${html(w.taskSummary)}</p></div>` : ''}
      ${live ? `<div class="row activity">${icon('terminal')}<p>${html(w.currentStep || 'Working…')}</p></div>` : ''}
      ${summary ? `<div class="report-section"><h4>${mode === 'delegate' ? 'Result' : 'Handoff'}</h4>${expandableText('worker-' + w.name, summary, previewLimit, 'Read full output')}</div>` : (!live && !w.error ? `<p class="small">${html(w.currentStep || 'Waiting for output')}</p>` : '')}
      ${h?.verification ? `<div class="meta-callout"><strong>Verification</strong><p>${html(h.verification)}</p></div>` : ''}
      ${h?.blockers?.length ? `<div class="inline-banner error">${icon('alert')}<p><strong>Blockers:</strong> ${html(h.blockers.join(' · '))}</p></div>` : ''}
      ${h?.caveats ? `<div class="meta-callout caveat"><strong>Caveats</strong><p>${html(h.caveats)}</p></div>` : ''}
      ${files.length ? `<div class="report-section"><h4>Files changed</h4>${fileChips(files, 'w-' + w.name, canOpen, 6)}</div>` : ''}
    </div>
    ${gitInfo(branch, w.diffStat)}
    ${extras}
  </article>`;
}

function fileButton(path: string, canOpen: boolean) {
  if (!canOpen) return `<code class="path">${html(path)}</code>`;
  return `<button class="file" data-file="${html(path)}" data-key="file-${html(path)}">${icon('open')}${html(path)}</button>`;
}

function diffPath(header: string) {
  const quoted = header.match(/ "b\/(.+)"$/);
  if (!quoted) return header.match(/ b\/(.+)$/)?.[1] ?? '';
  // Git quotes non-ASCII paths as runs of octal UTF-8 bytes.
  return quoted[1].replace(/(?:\\[0-7]{3})+|\\["\\tnr]/g, part => {
    if (!/^\\[0-7]/.test(part)) return JSON.parse('"' + part + '"');
    const bytes = part.slice(1).split('\\').map(oct => parseInt(oct, 8));
    return new TextDecoder().decode(new Uint8Array(bytes));
  });
}

function renderDiff(diff: Detail['diff'], canOpen: boolean) {
  if (!diff?.diffText && !diff?.statText && !diff?.untrackedFiles?.length) {
    return '';
  }
  const sections = diff.diffText?.split(/^diff --git /m).slice(1) ?? [];
  const shown = new Set<string>();
  const patches = sections.map(chunk => {
    const [header, ...lines] = chunk.split('\n');
    const path = diffPath(header);
    if (path) shown.add(path);
    const body = lines.map(line => {
      const color = line.startsWith('+') ? 'success' : line.startsWith('-') ? 'error' : line.startsWith('@@') ? 'info' : '';
      return `<span class="${color}">${html(line) || ' '}</span>`;
    }).join('');
    return `${path ? fileButton(path, canOpen) : html(header)}<pre class="patch">${body}</pre>`;
  }).join('');
  return (diff.truncated ? '<p class="small">Showing a partial diff.</p>' : '')
    + (diff.statText ? `<pre>${html(diff.statText)}</pre>` : '')
    + (patches || (diff.diffText ? `<pre>${html(diff.diffText)}</pre>` : ''))
    + (diff.untrackedFiles ?? []).filter(file => !shown.has(file)).map(path => fileButton(path, canOpen)).join('<br>');
}

function eventLine({ time, method, params }: NonNullable<Detail['events']>[number]) {
  const item = params?.item;
  const context = item?.command || item?.tool || item?.type || params?.turn?.status ||
    params?.error?.message || params?.delta;
  const stamp = new Date(time);
  return [Number.isNaN(+stamp) ? '' : stamp.toLocaleTimeString(), method,
    context && String(context).trim().slice(0, 200)].filter(Boolean).join('  ');
}

export function renderDetail(w: Worker, data: Detail, canOpen: boolean) {
  const result = data.finalMessage || data.result;
  const events = data.events?.map(eventLine).join('\n');
  const patch = renderDiff(data.diff, canOpen);
  const body = (data.truncated ? '<p class="small">Output shortened</p>' : '')
    + (result && result !== (w.handoff?.summary || w.result) ? `<div class="report-section"><h4>Final response</h4><p>${html(result)}</p></div>` : '')
    + (patch ? '<h4>Changes</h4>' + patch : '')
    + (events ? `<h4>Recent activity</h4><pre>${html(events)}</pre>` : '')
    + (data.logTail ? `<h4>Log tail</h4><pre>${html(data.logTail)}</pre>` : '');
  let i = 0;
  return body.replace(/<pre\b/g, () => `<pre data-scroll="${html(w.name)}-${i++}"`) || '<p class="small">No additional output yet.</p>';
}
