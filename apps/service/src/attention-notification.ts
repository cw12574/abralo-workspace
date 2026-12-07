import { builtInServices } from './connection-discovery.js';
import type { Store } from './store.js';

const parse = (value: any): any => {
  try {
    return (typeof value === 'string' ? JSON.parse(value) : value) || {};
  } catch {
    return {};
  }
};
const text = (value: unknown, max = 110): string => {
  const line = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return line.length > max ? line.slice(0, max - 1).trimEnd() + '…' : line;
};
const bare = (value: unknown) => text(value).replace(/\.$/, '');
const fileName = (value: unknown) =>
  text(typeof value === 'string' ? value.split(/[\\/]/).pop() : '', 60);

function serviceLabel(connection: any): string {
  if (!connection) return 'a connected service';
  if (connection.service === 'gmail') return 'Gmail';
  return text(
    builtInServices[connection.service]?.label ||
      parse(connection.data).server?.label ||
      connection.label ||
      connection.service,
    60,
  );
}
function toolTitle(tool: unknown): string {
  return text(
    String(tool || '')
      .replace(/^mcp__[^_]+__/, '')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/[-_\s]+/g, ' ')
      .trim()
      .toLowerCase()
      .replace(/^./, (c) => c.toUpperCase()),
    60,
  );
}

function decisionText(p: any): string {
  const detail = p.detail && typeof p.detail === 'object' ? p.detail : {};
  if (p.kind === 'question') {
    const questions = Array.isArray(p.questions) ? p.questions : [];
    const question = text(questions[0]?.question || questions[0]?.header, 130);
    const more = questions.length > 1 ? ` (+${questions.length - 1} more)` : '';
    return question ? `Asks: ${question}${more}` : 'Needs your input.';
  }
  const reason = bare(detail.reason);
  const because = reason ? `: ${reason}` : '';
  if (p.actionType === 'desktop_control')
    return `Wants to control your desktop${because}. Needs your approval.`;
  if (p.actionType === 'workspace_access') {
    const github = detail.type === 'github_repo';
    const target = github ? text(detail.target, 60) : fileName(String(detail.target || '').replace(/[\\/]+$/, ''));
    return `Wants to use ${target || (github ? 'a GitHub repository' : 'a folder')}${because}. Needs your approval.`;
  }
  // These titles are written by the workspace, so they are safe to show as they are.
  if (['maintenance', 'browser_form'].includes(p.actionType) && p.title)
    return `${bare(p.title)}. Needs your approval.`;
  // Commands and tool arguments can contain secrets. Describe the request with the
  // agent's own explanation, or the kind of action, and keep the rest in the card.
  const explained = bare(detail.description || detail.reason);
  const file = fileName(detail.file_path || detail.notebook_path);
  const isCommand =
    ['bash', 'powershell', 'shell'].includes(String(p.title || '').toLowerCase()) ||
    !!detail.command ||
    /commandExecution/i.test(p.method || '');
  const isFile = !!file || /fileChange/i.test(p.method || '') || p.title === 'edit';
  if (isCommand) return `Wants to run a command${explained ? `: ${explained}` : ''}. Needs your approval.`;
  if (isFile)
    return `Wants to ${['Read', 'Grep', 'Glob'].includes(p.title) ? 'read' : 'change'} ${file || 'files'}${explained ? `: ${explained}` : ''}. Needs your approval.`;
  if (explained) return `${explained}. Needs your approval.`;
  return /^[\w-]{1,60}$/.test(p.title || '')
    ? `Wants to use ${toolTitle(p.title)}. Needs your approval.`
    : 'Needs your approval.';
}

/** Who is asking and what for, for events that need the human. */
export function attentionNotification(
  s: Store,
  event: any,
): { authorName: string; text: string; threadId?: string } {
  const p = event.payload;
  let employeeId: string | undefined;
  let runId: string | undefined = p.runId;
  let body = 'Needs your approval.';
  if (event.type === 'decision.created') body = decisionText(p);
  else if (event.type === 'proposal.created') {
    employeeId = p.chiefId;
    const names = (Array.isArray(p.employees) ? p.employees : [])
      .map((e: any) => text(e?.name, 40))
      .filter(Boolean);
    if (names.length) {
      const listed =
        names.length > 3
          ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`
          : names.length > 1
            ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
            : names[0];
      body = `Wants to add ${listed} to your team. Needs your approval.`;
    }
  } else if (event.type === 'connection.requested') {
    const row = s.one('SELECT * FROM connections WHERE id=? AND owner_id=?', p.id, event.userId);
    const data = parse(row?.data);
    employeeId = data.employeeId;
    runId = data.runId;
    if (row) {
      const reason = bare(data.reason);
      const label = serviceLabel(row);
      const article = data.anotherAccount ? 'a different ' : data.reuseId ? 'access to your ' : '';
      const noun = article ? ' account' : '';
      body = `Needs ${article}${label}${noun}${reason ? ` to ${reason}` : ''}. ${data.reuseId ? 'Needs your approval.' : 'Connect it to continue.'}`;
    }
  } else if (event.type === 'connection.action') {
    const row = s.one(
      'SELECT * FROM connection_actions WHERE id=? AND owner_id=?',
      p.id,
      event.userId,
    );
    employeeId = row?.employee_id;
    runId = row?.run_id;
    if (row)
      body = `Wants to run “${toolTitle(row.tool)}” in ${serviceLabel(
        s.one('SELECT * FROM connections WHERE id=?', row.connection_id),
      )}. Needs your approval.`;
  }
  const run = runId && s.one('SELECT employee_id,thread_id FROM runs WHERE id=?', runId);
  employeeId ||=
    run?.employee_id ||
    s.one('SELECT employee_id FROM conversations WHERE id=?', event.conversationId)?.employee_id;
  return {
    authorName: (employeeId && s.employee(employeeId)?.name) || 'Abralo',
    text: body,
    threadId: run?.thread_id || undefined,
  };
}
