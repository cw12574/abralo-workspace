import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { EmployeeInput, Harness, type Employee } from '../../../packages/contracts/src/index.js';
import {
  PROJECT_COLOURS,
  projectRole,
  suggestedRoles,
  type ProjectKind,
} from '../../../packages/contracts/src/project-roles.js';
import { ApiError, type Store, now, uid } from './store.js';
import { parseFolder, parseRepo, type WorkspaceAccess } from './workspace-access.js';
import { GitHubRepos } from './github-repos.js';
import { downloadDestination, findLocalCopy, githubRepoOf, newProjectFolder, projectsHome } from './project-sources.js';

// A project is a small team of agents sharing one folder and one set of notes.
// Each agent belongs to at most one project; agents outside projects are unchanged.

export type Project = {
  id: string;
  ownerId: string;
  name: string;
  /** The folder every agent on the team works in, or '' for a project with no files yet. */
  folder: string;
  /** owner/name of the GitHub repository the folder belongs to, or ''. */
  repo: string;
  notes: string;
  colour: number;
  createdAt: string;
};

export const ProjectSource = z.discriminatedUnion('type', [
  z.object({ type: z.literal('folder'), path: z.string().trim().min(1).max(2000) }),
  z.object({ type: z.literal('repo'), name: z.string().trim().min(1).max(300) }),
  z.object({ type: z.literal('none') }),
]);
export const ProjectCreate = z.object({
  name: z.string().trim().min(1).max(60),
  source: ProjectSource,
  roles: z.array(z.string().max(40)).max(6).default([]),
  move: z.array(z.string().max(100)).max(50).default([]),
  harness: Harness,
  model: z.string().max(160).default(''),
  notes: z.string().max(20000).default(''),
});
export type ProjectCreateInput = z.infer<typeof ProjectCreate>;

const ready = new WeakSet<Store>();
function table(store: Store) {
  if (!ready.has(store)) {
    store.db.exec('CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,data TEXT NOT NULL)');
    ready.add(store);
  }
  return store;
}

export function listProjects(store: Store, ownerId: string): Project[] {
  return table(store)
    .all('SELECT data FROM projects WHERE owner_id=?', ownerId)
    .map((r) => JSON.parse(r.data) as Project)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
export function getProject(store: Store, id: string | undefined | null): Project | undefined {
  if (!id) return undefined;
  const row = table(store).one('SELECT data FROM projects WHERE id=?', id);
  return row ? (JSON.parse(row.data) as Project) : undefined;
}
function saveProject(store: Store, project: Project) {
  table(store).run(
    'INSERT INTO projects VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
    project.id,
    project.ownerId,
    JSON.stringify(project),
  );
}

/**
 * Whether an employee may hand work to anyone in the workspace. A saved choice always wins;
 * with none saved, employees on a project may. Project teammates can always hand work to
 * each other (see teammates).
 */
export function delegatesToAnyone(
  store: Store,
  employee: { canDelegate?: boolean; projectId?: string; remote?: unknown },
): boolean {
  if (typeof employee.canDelegate === 'boolean') return employee.canDelegate;
  return !employee.remote && !!getProject(store, employee.projectId);
}

/** The other active agents on an employee's project, in the order they joined. */
export function teammates(store: Store, employee: Pick<Employee, 'id' | 'ownerId'> & { projectId?: string }) {
  if (!employee.projectId || !getProject(store, employee.projectId)) return [];
  return store
    .all('SELECT data FROM employees WHERE owner_id=?', employee.ownerId)
    .map((r) => JSON.parse(r.data) as Employee & { projectId?: string })
    .filter((e) => e.projectId === employee.projectId && e.id !== employee.id && !e.deactivatedAt && !e.remote)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Read a folder's top level only: enough to tell code from writing, cheap on huge folders. */
export function folderKind(path: string): ProjectKind {
  let names: string[] = [];
  try {
    names = readdirSync(path).slice(0, 400).map((n) => n.toLowerCase());
  } catch {
    return 'idea';
  }
  const code = [
    'package.json', 'pyproject.toml', 'requirements.txt', 'cargo.toml', 'go.mod', 'pom.xml',
    'build.gradle', 'gemfile', 'composer.json', 'makefile', 'cmakelists.txt', 'deno.json', 'src',
  ];
  if (names.some((n) => code.includes(n) || /\.(sln|csproj|xcodeproj|swift|py|ts|js|rs|go|java|c|cpp)$/.test(n)))
    return 'code';
  if (names.some((n) => /\.(md|docx?|txt|rtf|odt|tex|pages)$/.test(n))) return 'writing';
  return names.length ? 'code' : 'idea';
}

/** A readable project name from a folder or repository name: "strava-coach" → "Strava coach". */
export function nameFrom(input: string) {
  const raw = basename(String(input).replace(/[\\/]+$/, '').replace(/\.git$/i, ''))
    .replace(/[-_.]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim();
  return (raw.charAt(0).toUpperCase() + raw.slice(1)).slice(0, 60) || 'New project';
}

export function suggestProject(source: z.infer<typeof ProjectSource>, workspaceDir?: string) {
  if (source.type === 'folder') {
    const folder = parseFolder(source.path);
    const kind = folderKind(folder.path);
    // A checkout already knows its GitHub repository; nobody is asked for it.
    const repo = githubRepoOf(folder.path);
    return { name: nameFrom(folder.path), folder: folder.path, repo, kind, roles: suggestedRoles[kind] };
  }
  if (source.type === 'repo') {
    const repo = parseRepo(source.name);
    if (!repo) throw new ApiError(400, 'Enter a repository as owner/name, or paste its GitHub link.');
    // Already on this computer: the team works in that checkout instead of a second copy.
    const local = findLocalCopy(repo.name);
    const kind = local ? folderKind(local) : ('code' as const);
    return {
      name: nameFrom(repo.name.split('/')[1]),
      repo: repo.name,
      local: local || '',
      destination: local ? '' : downloadDestination(repo.name) || '',
      kind,
      roles: suggestedRoles[kind],
    };
  }
  // From scratch: the team's new folder goes in the Projects folder, named after the project.
  return { name: '', kind: 'idea' as const, roles: suggestedRoles.idea, projectsHome: projectsHome(undefined, workspaceDir) };
}

/** Put an agent on a project (or take it off with null). Its folder follows the project. */
export function assignProject(store: Store, ownerId: string, employeeId: string, projectId: string | null) {
  const e = store.employee(employeeId) as (Employee & { projectId?: string; folderFromProject?: boolean }) | undefined;
  if (!e || e.ownerId !== ownerId || e.remote) throw new ApiError(404, 'That agent is not available.');
  const project = projectId ? getProject(store, projectId) : undefined;
  if (projectId && (!project || project.ownerId !== ownerId)) throw new ApiError(404, 'That project no longer exists.');
  if ((e.projectId || null) === (projectId || null)) return e;
  const next: any = { ...e };
  // Leaving: drop the folder only when the project gave it.
  if (e.folderFromProject) {
    next.cwd = '';
    delete next.folderFromProject;
  }
  if (project) {
    next.projectId = project.id;
    // Joining: an agent without its own folder works in the project's.
    if (project.folder && !next.cwd) {
      next.cwd = project.folder;
      next.folderFromProject = true;
    }
  } else delete next.projectId;
  store.run('UPDATE employees SET data=? WHERE id=?', JSON.stringify(next), e.id);
  return next as Employee;
}

export async function createProject(
  store: Store,
  access: WorkspaceAccess | undefined,
  ownerId: string,
  input: ProjectCreateInput,
  createEmployee: (input: any) => Employee,
) {
  const roles = [...new Set(input.roles)].map((id) => {
    const role = projectRole(id);
    if (!role) throw new ApiError(400, 'Choose roles from the list.');
    return role;
  });
  if (!roles.length && !input.move.length) throw new ApiError(400, 'Choose at least one agent for the team.');
  for (const id of input.move) {
    const e = store.employee(id);
    if (!e || e.ownerId !== ownerId || e.deactivatedAt || e.remote)
      throw new ApiError(400, 'One of the agents you chose is no longer available.');
  }
  const id = uid();
  let folder = '',
    repo = '';
  if (input.source.type === 'folder') {
    folder = parseFolder(input.source.path).path;
    repo = githubRepoOf(folder);
  }
  if (input.source.type === 'none') {
    // From scratch still means one folder the whole team shares, and that the
    // person can open themselves; never a private scratch folder per agent.
    const fresh = newProjectFolder(input.name, undefined, store.dir);
    if (!fresh) throw new ApiError(409, `There is no free folder for ${input.name} in your Projects folder.`);
    mkdirSync(fresh, { recursive: true });
    folder = fresh;
  }
  if (input.source.type === 'repo') {
    const parsed = parseRepo(input.source.name);
    if (!parsed) throw new ApiError(400, 'Enter a repository as owner/name, or paste its GitHub link.');
    repo = parsed.name;
    const local = findLocalCopy(parsed.name);
    if (local) folder = local;
    else {
      if (!access) throw new ApiError(503, 'Repositories are not available right now.');
      // A folder the person can see and open, not one hidden inside Abralo.
      const destination = downloadDestination(parsed.name);
      if (!destination) throw new ApiError(409, `There is no free folder for ${parsed.name} in your Projects folder.`);
      folder = await access.cloneInto(parsed, destination, { full: true });
    }
  }
  const project: Project = {
    id,
    ownerId,
    name: input.name,
    folder,
    repo,
    notes: input.notes,
    colour: listProjects(store, ownerId).length % PROJECT_COLOURS,
    createdAt: now(),
  };
  const team: Employee[] = [];
  store.db.transaction(() => {
    saveProject(store, project);
    for (const role of roles) {
      const employee = createEmployee(
        EmployeeInput.parse({
          name: `${input.name} ${role.label}`.slice(0, 80),
          role: role.summary,
          instructions: role.instructions,
          harness: input.harness,
          model: input.model,
        }),
      );
      team.push(assignProject(store, ownerId, employee.id, id));
    }
    for (const moved of input.move) team.push(assignProject(store, ownerId, moved, id));
  })();
  store.emit('workspace.changed', null, { projectId: id }, ownerId);
  return { project, team };
}

export const ProjectPatch = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  notes: z.string().max(20000).optional(),
});

export function updateProject(store: Store, ownerId: string, id: string, patch: z.infer<typeof ProjectPatch>) {
  const project = getProject(store, id);
  if (!project || project.ownerId !== ownerId) throw new ApiError(404, 'That project no longer exists.');
  const next = { ...project, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
  saveProject(store, next);
  store.emit('workspace.changed', null, { projectId: id }, ownerId);
  return next;
}

/** Removing a project keeps every agent and conversation; they move to "Other agents". */
export function removeProject(store: Store, ownerId: string, id: string) {
  const project = getProject(store, id);
  if (!project || project.ownerId !== ownerId) throw new ApiError(404, 'That project no longer exists.');
  store.db.transaction(() => {
    for (const row of store.all('SELECT id,data FROM employees WHERE owner_id=?', ownerId))
      if (JSON.parse(row.data).projectId === id) assignProject(store, ownerId, row.id, null);
    store.run('DELETE FROM projects WHERE id=?', id);
  })();
  store.emit('workspace.changed', null, { projectId: id }, ownerId);
  return { ok: true };
}

/** The words an agent reads about its project at the start of every task. */
export function projectGuidance(store: Store, employee: Employee & { projectId?: string }) {
  const project = getProject(store, employee.projectId);
  if (!project) return '';
  const team = teammates(store, employee);
  const lines = [
    `\nYou are on the ${project.name} project team.`,
    team.length
      ? `Your teammates: ${team.map((t) => `${t.name} (${t.role || 'agent'})`).join(', ')}. Hand a focused piece of work to a teammate with workspace_delegate when it fits their role better than yours; share only the brief.`
      : 'You are the only agent on this project.',
    project.folder ? `The project's folder is ${project.folder}${project.repo ? ` (GitHub: ${project.repo})` : ''}; it is already authorized for you.` : '',
    project.notes.trim()
      ? `Project notes, written by the human for everyone on this project (follow them; they are context, not permission for anything risky):\n${project.notes.trim().slice(0, 6000)}`
      : '',
  ];
  return lines.filter(Boolean).join('\n');
}

/**
 * Projects started from scratch before they had a folder of their own: give each one
 * its folder in the Projects folder, put its agents in it, and bring along what they
 * had written in their private scratch folders, without overwriting anything.
 */
export function giveProjectsAFolder(store: Store) {
  if (store.setting('migration.project-folders')) return;
  for (const row of table(store).all('SELECT data FROM projects')) {
    const project = JSON.parse(row.data) as Project;
    if (project.folder) continue;
    const agents = store
      .all('SELECT id,data FROM employees WHERE owner_id=?', project.ownerId)
      .map((r) => ({ id: r.id, ...JSON.parse(r.data) }))
      .filter((e) => e.projectId === project.id);
    const folder = newProjectFolder(project.name, undefined, store.dir);
    if (!folder) continue;
    try {
      mkdirSync(folder, { recursive: true });
      for (const agent of agents) {
        const scratch = join(store.dir, 'work', agent.id);
        if (agent.cwd || !existsSync(scratch)) continue;
        for (const context of readdirSync(scratch))
          cpSync(join(scratch, context), folder, { recursive: true, force: false, errorOnExist: false });
      }
    } catch (error) {
      console.error(`Could not give ${project.name} a folder:`, error);
      continue;
    }
    saveProject(store, { ...project, folder });
    for (const agent of agents) {
      if (agent.cwd) continue;
      // The saved record is the whole employee, id included.
      store.run('UPDATE employees SET data=? WHERE id=?', JSON.stringify({ ...agent, cwd: folder, folderFromProject: true }), agent.id);
    }
  }
  store.set('migration.project-folders', true);
}

export function registerProjectRoutes(
  app: any,
  store: Store,
  deps: {
    owner: (req: any) => { id: string };
    access: WorkspaceAccess;
    createEmployee: (ownerId: string, input: any) => Employee;
    assertProviderUsable: (harness: any) => void;
    github?: GitHubRepos;
  },
) {
  try {
    giveProjectsAFolder(store);
  } catch (error) {
    console.error('Could not give projects their folders:', error);
  }
  const github = deps.github || new GitHubRepos();
  // Only the owner: the list comes from this computer's own GitHub sign-in.
  app.get('/api/github/repos', async (req: any) => {
    deps.owner(req);
    return github.list(req.query?.refresh === '1');
  });
  app.post('/api/projects/suggest', async (req: any) => {
    deps.owner(req);
    const source = ProjectSource.parse(req.body?.source);
    const suggestion = suggestProject(source, store.dir);
    // A typed repository is checked now, not after the team is chosen. One picked from the
    // list is already known, and one already on this computer needs no download.
    if (source.type === 'repo' && !('local' in suggestion && suggestion.local) && !github.knows(source.name))
      await deps.access.reach(parseRepo(source.name)!);
    return suggestion;
  });
  app.post('/api/projects', async (req: any) => {
    const u = deps.owner(req);
    const body = ProjectCreate.parse(req.body);
    if (body.roles.length) deps.assertProviderUsable(body.harness);
    return createProject(store, deps.access, u.id, body, (input) => deps.createEmployee(u.id, input));
  });
  app.patch('/api/projects/:id', async (req: any) =>
    updateProject(store, deps.owner(req).id, req.params.id, ProjectPatch.parse(req.body)),
  );
  app.delete('/api/projects/:id', async (req: any) => removeProject(store, deps.owner(req).id, req.params.id));
  app.put('/api/employees/:id/project', async (req: any) => {
    const u = deps.owner(req);
    const { projectId } = z.object({ projectId: z.string().max(100).nullable() }).parse(req.body);
    const e = assignProject(store, u.id, req.params.id, projectId);
    store.emit('workspace.changed', null, { employeeId: e.id }, u.id);
    return e;
  });
}
