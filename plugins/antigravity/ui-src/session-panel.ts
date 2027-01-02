export type Session = {
  readOnly?: boolean; mode?: string; model?: string; result?: string;
  provider?: string; board?: 'native' | 'relay' | 'none'; swarmId?: string; sandbox?: string;
  threadId: string; turnId?: string; title?: string; workspace: string; projectWorkspace?: string; status: string;
  parentThreadId?: string; allowQueue?: boolean; source: 'desktop' | 'worker'; name?: string;
  lastActivity?: string; issue?: string; taskSummary?: string; runStartedAt?: string; runEndedAt?: string;
  usage?: { inputTokens: number; outputTokens: number; averageTps: number; recentTps?: number;
    sessionInputTokens?: number; sessionOutputTokens?: number };
  dispatch?: { phase: string; resume?: string };
  question?: { kind: string; answerIn: 'antigravity' | 'desktop' | 'pending'; questionId: string; turnId: string };
  control?: { owner: string; token?: string; canSend: boolean; canOpen: boolean;
    canArchive?: boolean; archived?: boolean; nextFast?: boolean; speedPending?: boolean };
};

export const providerLabel = (id?: string) => id === 'codex' ? 'GPT · Codex'
  : id === 'antigravity' ? 'Gemini · Antigravity' : id === 'grok' ? 'Grok' : undefined;
export const accessLabel = (sandbox?: string) => sandbox === 'danger-full-access' ? 'Full access'
  : sandbox === 'workspace-write' ? 'Workspace write' : sandbox === 'read-only' ? 'Read only' : '';

type Chat = { messages: { role: string; text: string }[]; nextCursor?: string | null };
type Request = (args: Record<string, unknown>) => Promise<any>;
const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => get<HTMLButtonElement>('chat-' + id);

export function sessionPanel(request: Request, refresh: () => void, openDesktop: (id: string) => void) {
  const dialog = get<HTMLDialogElement>('session-dialog');
  const input = get<HTMLTextAreaElement>('chat-input');
  const feed = get('chat-feed'), messages = get('chat-messages'), questions = get('chat-questions');
  const send = button('send'), desktop = button('desktop'), older = button('older');
  const hint = get('chat-hint'), notice = get('chat-notice');
  let session: Session | undefined;
  let epoch = 0, pending = false, reading = false, lastRead = 0;
  let questionId: string | undefined;
  let cursor: string | null | undefined, previous = '', paging = false;
  const atBottom = () => feed.scrollHeight - feed.scrollTop - feed.clientHeight < 30;

  function report(text: string, error = false) {
    notice.hidden = !text;
    notice.textContent = text;
    notice.classList.toggle('error', error);
  }

  function controls() {
    if (!session) return;
    const { control: c, status, question: q } = session;
    const answering = q?.answerIn === 'antigravity' && !questions.hidden;
    const action = answering ? 'Answer' : !q && !session.swarmId && c?.canSend ? 'Send' : '';
    const inDesktop = c?.owner === 'desktop';
    get('session-title').textContent = session.title || session.threadId;
    const project = session.projectWorkspace || session.workspace;
    get('session-subtitle').title = session.workspace;
    const checkout = get('session-checkout');
    checkout.hidden = session.source !== 'worker' || project === session.workspace;
    checkout.textContent = checkout.hidden ? '' : 'Worktree · ' + session.workspace;
    get('session-subtitle').textContent = [project.split('/').at(-1), providerLabel(session.provider), accessLabel(session.sandbox), status, session.threadId.slice(-8)].filter(Boolean).join(' · ');
    desktop.hidden = !c?.canOpen;
    desktop.textContent = q?.answerIn === 'desktop' ? 'Answer in Codex' : 'Open in Codex';
    input.hidden = !action || answering;
    input.disabled = pending;
    input.placeholder = 'Send a follow-up…';
    send.hidden = !action;
    send.textContent = action;
    send.disabled = pending || (!answering && !input.value.trim());
    hint.textContent = session.readOnly ? 'Conversation history'
      : q?.answerIn === 'desktop' ? 'Open the original question in Codex Desktop to answer it.'
      : q?.answerIn === 'pending' ? 'Answer submitted. Waiting for Codex to record it.'
      : answering ? 'Your response goes to the question shown above.'
      : q ? 'Checking the question…'
      : inDesktop ? 'Codex Desktop is running this turn.'
      : action ? 'Send starts or queues the next turn.'
      : c?.canOpen ? 'Continue this conversation in Codex Desktop.'
      : 'Conversation history';
  }

  function rpc(action: string, params = {}) {
    if (!session || (!session.readOnly && !session.control?.token)) throw new Error('Session changed. Reopen the conversation.');
    return request({ action, token: session.control?.token, threadId: session.threadId, ...params });
  }

  async function read(earlier = false) {
    if (!session || reading || (!earlier && paging)) return;
    const generation = epoch;
    reading = true;
    older.disabled = true;
    lastRead = Date.now();
    try {
      const data: Chat = await rpc('history', earlier ? { cursor } : {});
      if (generation !== epoch) return;
      const key = JSON.stringify([data.messages, data.nextCursor]);
      // An unchanged live page must not rewind the cursor of an expanded history.
      if (earlier || previous !== key) {
        const top = feed.scrollTop, before = feed.scrollHeight;
        const stick = before - top - feed.clientHeight < 36 || !previous;
        cursor = data.nextCursor;
        older.hidden = !cursor;
        const list = document.createDocumentFragment();
        for (const { role, text } of data.messages) {
          if (!text || (role === 'user' && text.startsWith('Unread swarm board messages.'))) continue;
          const row = document.createElement('div');
          row.className = role === 'user' ? 'user' : 'assistant';
          const name = document.createElement('strong');
          name.textContent = role === 'user' ? 'You' : providerLabel(session.provider) || 'Codex';
          row.append(name, text);
          list.append(row);
        }
        if (earlier) {
          messages.prepend(list);
          // A short page has no scroll anchor. Applying the height delta there
          // lands at the bottom and the resulting scroll event discards history.
          feed.scrollTop = stick ? 0 : top + feed.scrollHeight - before;
          paging = !atBottom();
        } else {
          messages.replaceChildren(list);
          if (stick) feed.scrollTop = feed.scrollHeight;
          previous = key;
        }
        if (!cursor && !messages.childElementCount) messages.textContent = 'No messages yet.';
      }
    } catch (err) {
      if (generation === epoch) report(String(err), true);
    } finally {
      if (generation === epoch) { reading = false; older.disabled = false; }
    }
  }

  async function prompt(q: NonNullable<Session['question']>) {
    const generation = epoch;
    try {
      const res = await rpc('question', { questionId: q.questionId, turnId: q.turnId });
      if (generation !== epoch || session?.question?.questionId !== q.questionId ||
          session.question.answerIn !== 'antigravity') return;
      if (res.answerIn !== 'antigravity') { refresh(); return; }
      questions.replaceChildren();
      for (const [i, question] of res.questions.entries()) {
        const label = document.createElement('label');
        const answer = document.createElement('input');
        const choices = document.createElement('datalist');
        choices.id = 'choices-' + i;
        for (const option of question.options || []) choices.append(new Option(option, option));
        answer.setAttribute('list', choices.id);
        answer.placeholder = 'Your answer';
        label.append(question.title, answer, choices);
        questions.append(label);
      }
      questions.hidden = !questions.childElementCount;
      controls();
    } catch (err) {
      if (generation === epoch) report(String(err), true);
    }
  }

  function sync(rows: Session[]) {
    if (!session) return;
    const next = rows.find(row => row.threadId === session!.threadId && row.control?.token === session!.control?.token);
    if (!next) { dialog.close(); return; }
    if (next.turnId !== session.turnId) {
      if (input.value && !pending) report('The turn changed. Review your draft before sending.', true);
    }
    session = next;
    const q = next.question;
    const showQuestion = q?.answerIn === 'antigravity';
    if (questionId !== (showQuestion ? q?.questionId : undefined)) {
      questionId = showQuestion ? q?.questionId : undefined;
      questions.hidden = true;
      questions.replaceChildren();
      if (showQuestion && q) void prompt(q);
    }
    controls();
    if (Date.now() - lastRead >= 2400) void read();
  }

  function open(row: Session) {
    if (!row.readOnly && !row.control?.token) { refresh(); return; }
    ++epoch;
    session = row;
    input.value = previous = '';
    cursor = questionId = undefined;
    lastRead = 0;
    pending = reading = paging = false;
    questions.hidden = older.hidden = true;
    messages.textContent = 'Loading conversation…';
    report('');
    dialog.showModal();
    sync([row]);
  }

  async function submit(action: 'send' | 'answer') {
    if (pending || !session || session.readOnly) return;
    if (action === 'send' && (session.swarmId || !session.control?.canSend || session.question)) return;
    const generation = epoch;
    const { turnId: expectedTurnId, question } = session;
    const payload: Record<string, unknown> = { expectedTurnId };
    if (action === 'answer' && question) {
      const answers = Array.from(questions.querySelectorAll('input'), el => el.value.trim());
      if (!answers.length || answers.some(a => !a)) return report('Answer each question before submitting.', true);
      Object.assign(payload, { questionId: question.questionId, turnId: question.turnId, answers });
    } else {
      if (!input.value.trim()) return;
      payload.message = input.value;
    }
    pending = true;
    controls();
    report('Sending…');
    try {
      const result = await rpc(action, payload);
      if (generation !== epoch) return;
      if (action === 'send') input.value = '';
      if (action === 'answer' && question?.questionId === session?.question?.questionId) {
        questions.hidden = true;
        questions.replaceChildren();
      }
      report(action === 'answer' ? (result.status === 'answered' ? 'Answer sent to Codex.' : 'Answer submitted to Codex.')
        : result.status === 'queued' ? 'Message queued.' : 'Message sent.');
      paging = false;
      lastRead = 0;
    } catch (err) {
      if (generation === epoch) report(String(err), true);
    } finally {
      if (generation === epoch) { pending = false; controls(); refresh(); }
    }
  }

  button('close').onclick = () => dialog.close();
  dialog.onclose = () => {
    ++epoch;
    session = undefined;
    messages.replaceChildren();
    questions.replaceChildren();
    input.value = '';
  };
  desktop.onclick = () => { if (session) openDesktop(session.threadId); };
  older.onclick = () => void read(true);
  feed.onscroll = () => {
    if (paging && atBottom()) { paging = false; void read(); }
  };
  input.oninput = controls;
  send.onclick = () => void submit(!questions.hidden ? 'answer' : 'send');
  return { open, sync };
}
