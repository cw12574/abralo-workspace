import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { createProject } from '../apps/service/src/projects.js';
import { projectRole } from '../packages/contracts/src/project-roles.js';

// A throwaway Abralo for looking at projects: one workspace already set up with
// sample projects, and one brand-new workspace to try setup. Nothing touches the
// real workspace. Usage: tsx scripts/projects-preview-server.ts [port]
process.env.WORKSPACE_HOST = 'fixture';
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const port = Number(process.argv[2] || 4390);
const staticRoot = process.env.PROJECTS_STATIC_ROOT;
const root = mkdtempSync(join(tmpdir(), 'abralo-projects-preview-'));
const folder = (name: string) => {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'package.json'), '{}');
  return path;
};

// 1. A workspace in use.
const store = new Store(join(root, 'workspace'));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
const agent = (name: string, role: string, harness = 'claude', instructions = '') =>
  store.createEmployee(owner.id, { name, role, harness, model: '', cwd: '', instructions, permissionMode: 'auto' });
const make = (name: string, roles: string[]) =>
  roles.map((id) => {
    const role = projectRole(id)!;
    return agent(`${name} ${role.label}`, role.summary, 'claude', role.instructions);
  });
const abraloTeam = [...make('Abralo', ['engineer', 'tester', 'designer']), agent('Abralo Marketing', 'Launch posts')];
const notebookAgents = [agent('Notebook', 'Relay', 'codex'), agent('Notebook 2', 'Sync', 'codex')];
const unused = () => {
  throw new Error('unused');
};
await createProject(store, undefined, owner.id, {
  name: 'Abralo', source: { type: 'folder', path: folder('agent-workspace') }, roles: [], move: abraloTeam.map((e) => e.id), harness: 'claude', model: '',
  notes: `Abralo is a local-first workspace where people work with a team of AI agents.

Right now: faster start-up and projects.
Keep it simple and frictionless. Nothing ships without a review.`,
}, unused);
await createProject(store, undefined, owner.id, {
  name: 'Notebook', source: { type: 'folder', path: folder('notebook') }, roles: [], move: notebookAgents.map((e) => e.id), harness: 'claude', model: '',
  notes: `A notes app that syncs between devices.

Focus: offline sync. Release notes are drafts only.`,
}, unused);
const team = abraloTeam;
const notebookTeam = notebookAgents;
agent('Running Engineer', 'Marathon plan');
agent('Video Maker', 'Weekly videos', 'codex');

// A short, realistic conversation so the chat screen isn't empty.
const lead = team[0];
store.addMessage(lead.dmId, owner.id, 'Chris', 'human', 'Can you pick up the next thing on the list?');
store.addMessage(
  lead.dmId,
  lead.id,
  lead.name,
  'agent',
  "I've read the project notes. Next on the list is faster start-up, so I'll take that.\n\nI'll hand the visual check to **Abralo Designer** once it's in, and ask **Abralo Tester** to time five cold starts.",
);
store.addMessage(notebookTeam[1].dmId, notebookTeam[1].id, notebookTeam[1].name, 'agent', 'The sync tests pass. Want me to open the pull request?');

// 2. A brand-new workspace, to try setup.
const fresh = new Store(join(root, 'fresh'));
fresh.createOwner('You');

const main = (await createApp(store, { staticRoot })).app;
const setup = (await createApp(fresh, { staticRoot })).app;
await main.listen({ host: '127.0.0.1', port });
await setup.listen({ host: '127.0.0.1', port: port + 1 });
console.log(
  JSON.stringify({
    workspace: `http://127.0.0.1:${port}/#setup=${store.bootstrapToken}`,
    setup: `http://127.0.0.1:${port + 1}/#setup=${fresh.bootstrapToken}`,
    sampleFolder: folder('strava-coach'),
    root,
  }),
);
