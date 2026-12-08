import { afterEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';

const stores: Store[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

it('deletes goals, briefings, work cards and proposals once, keeps the old Chief as an ordinary employee', () => {
  const dir = mkdtempSync(join(tmpdir(), 'abralo-remove-goals-'));
  // A workspace from before 1.0.2.
  let s = new Store(dir);
  const owner = s.createOwner('Chris');
  const agent = s.createEmployee(owner.id, {
    name: 'Chief of Staff',
    harness: 'claude',
    model: '',
    cwd: '',
    role: 'Organizes the team and keeps work moving',
    instructions: 'You are the Chief of Staff, the first employee and owner of continuity. Help the human…',
    canDelegate: true,
  });
  const custom = s.createEmployee(owner.id, { name: 'Writer', harness: 'claude', role: 'Writes', instructions: 'Use British English.' });
  const keep = s.addMessage(agent.dmId, owner.id, owner.name, 'human', 'Draft the launch post');
  const prep = s.addMessage(agent.dmId, owner.id, 'Morning briefing', 'system', 'Prepare for morning briefing 1a2b. This is read-only preparation, ...');
  const run = uid();
  const reply = s.addMessage(agent.dmId, agent.id, agent.name, 'agent', 'My question for the briefing', null, [], run);
  s.run(
    'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?)',
    run, agent.dmId, owner.id, agent.id, prep.id, reply.id, 'completed', now(), now(), 'k',
  );
  s.set('briefing.message.' + prep.id, 'briefing-1');
  s.set('briefings.voice', { model: 'x' });
  s.set('goal.signal.g1', { at: now() });
  s.set('workspace.objectives.' + owner.id, ['Grow to 100 users']);
  s.set('workspace.chiefOfStaff.' + owner.id, agent.id);
  s.set('proposals.' + owner.id, [{ id: 'p1' }]);
  s.set('proposal.declinedNotes.' + agent.id, [{ id: 'p1' }]);
  s.set('workspace.name', 'Acme');
  s.close();
  const raw = new Database(join(dir, 'workspace.db'));
  raw.exec(`
    CREATE TABLE goals(id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE goal_steps(id TEXT PRIMARY KEY, goal_id TEXT);
    CREATE TABLE goal_updates(id TEXT PRIMARY KEY);
    CREATE TABLE goal_execution(goal_id TEXT PRIMARY KEY);
    CREATE TABLE goal_cycles(message_id TEXT PRIMARY KEY);
    CREATE TABLE plans(id TEXT PRIMARY KEY);
    INSERT INTO goals VALUES('g1','Launch');
  `);
  raw.exec(`CREATE TABLE IF NOT EXISTS work_items(id TEXT PRIMARY KEY, title TEXT); INSERT INTO work_items VALUES('w1','Card')`);
  raw.exec("DELETE FROM settings WHERE key='migration.simplify-workspace'");
  raw.close();

  // Upgrading runs the clean-up.
  s = new Store(dir);
  stores.push(s);
  const tables = s.all("SELECT name FROM sqlite_master WHERE type='table'").map((t) => t.name);
  for (const gone of ['goals', 'goal_steps', 'goal_updates', 'goal_execution', 'goal_cycles', 'plans', 'work_items'])
    expect(tables).not.toContain(gone);
  expect(s.setting('briefings.voice')).toBeNull();
  expect(s.setting('goal.signal.g1')).toBeNull();
  for (const key of ['workspace.objectives.' + owner.id, 'workspace.chiefOfStaff.' + owner.id, 'proposals.' + owner.id, 'proposal.declinedNotes.' + agent.id])
    expect(s.setting(key)).toBeNull();
  expect(s.setting('workspace.name')).toBe('Acme');
  // Briefing preparation and its reply no longer show; ordinary messages and settings stay.
  const shown = s.messages(agent.dmId).map((m) => m.text);
  expect(shown).toEqual(['Draft the launch post']);
  expect(s.one('SELECT 1 FROM messages WHERE id=?', keep.id)).toBeTruthy();
  // The old Chief keeps its name, history and delegation choice, but not the default Chief text.
  expect(s.employee(agent.id)).toMatchObject({ name: 'Chief of Staff', role: '', instructions: '', canDelegate: true });
  expect(s.employee(custom.id)).toMatchObject({ role: 'Writes', instructions: 'Use British English.' });
  // It runs once: a later table of the same name is left alone.
  s.db.exec('CREATE TABLE goals(id TEXT)');
  s.close();
  stores.pop();
  s = new Store(dir);
  stores.push(s);
  expect(s.all("SELECT name FROM sqlite_master WHERE name='goals'")).toHaveLength(1);
});
