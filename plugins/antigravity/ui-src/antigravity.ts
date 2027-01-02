import { startDashboard, type Host } from './app';
import {
  App, applyDocumentTheme, applyHostStyleVariables, McpUiOpenLinkResultSchema,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
const app = new App({ name: 'agent-mux', version: '0.1.0' }, {}, { autoResize: false });
async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await app.callServerTool({ name, arguments: args }, { timeout: 30000 });
  if (result.isError || !result.structuredContent) {
    const text = result.content?.find(block => block.type === 'text');
    throw new Error(text?.text || `${name} failed`);
  }
  return result.structuredContent as T;
}

function applyContext(context?: McpUiHostContext) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
}

const host: Host = {
  hostKind: 'antigravity',
  call,
  get waitingForEntry() { return !!app.getHostContext()?.toolInfo; },
  async connect(events) {
    app.ontoolinput = ({ arguments: args }) => events.input(args);
    app.ontoolresult = result => {
      if (result.isError) {
        const block = result.content?.find(item => item.type === 'text');
        events.error(block?.text || 'Unable to open this run.');
      } else if (result.structuredContent) events.result(result.structuredContent);
    };
    app.onhostcontextchanged = applyContext;
    await app.connect();
    applyContext(app.getHostContext());
    events.ready();
  },
  async openLink(url) {
    return !(await app.openLink({ url }, { timeout: 5000 }).catch(() => ({ isError: true }))).isError;
  },
  async openFile(uri) {
    const result = await app.request({
      method: 'com.google.antigravity/toggle-aux-pane',
      params: { tabType: 'fileView', uri },
    } as unknown as Parameters<typeof app.request>[0], McpUiOpenLinkResultSchema, { timeout: 5000 });
    return !result.isError;
  },
};
startDashboard(host);
