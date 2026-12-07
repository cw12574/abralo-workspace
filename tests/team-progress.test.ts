import { afterEach, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';
import { Goals } from '../apps/service/src/goals.js';
import { Work } from '../apps/service/src/work.js';
import { teamProgress, teamUpdatesSince } from '../apps/service/src/team-progress.js';

const stores: Store[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

function fixture() {
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-team-')));
  stores.push(s);
  const owner = s.createOwner('Jay');
  const hire = (name: string, canDelegate = false) =>
    s.createEmployee(owner.id, { name, role: name, harness: 'claude', model: '', cwd: '', instructions: '', canDelegate });
  const chief = hire('Chief of Staff', true);
  const reviewer = hire('Code Reviewer');
  const goals = new Goals(s);
  const run = (agent: any, state: string, request: string, reply: string, at = now()) => {
    const req = s.addMessage(agent.dmId, owner.id, 'Jay', 'human', request);
    const id = uid();
    const res = s.addMessage(agent.dmId, agent.id, agent.name, 'agent', reply, null, [], id);
    s.run(
      'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?)',
      id, agent.dmId, owner.id, agent.id, req.id, res.id, state, at, at, 'k' + id,
    );
    return { id, req };
  };
  return { s, owner, chief, reviewer, goals, run };
}

it("shows the Chief each teammate's latest result, open work and goals", () => {
  const f = fixture();
  const task = f.run(f.reviewer, 'completed', 'Review the login change', 'Found two issues: missing rate limit and an unchecked redirect.');
  new Work(f.s).start(
    { id: task.id, user_id: f.owner.id, conversation_id: f.reviewer.dmId, message_id: task.req.id },
    { title: 'Review login', doneWhen: ['Issues listed'], proofPlan: ['Read the diff'] },
  );
  const goal = f.goals.create(f.owner.id, { title: 'Harden auth', success: 'No open auth issues', nextStep: 'Fix rate limit', leadAgentId: f.reviewer.id });
  f.goals.addStep(goal.id, f.owner.id, { title: 'Review' });
  const team = teamProgress(f.s, f.goals, f.owner.id, f.chief.id);
  expect(team.map((e) => e.name)).toEqual(['Code Reviewer']);
  expect(team[0]).toMatchObject({
    status: 'idle',
    lastTask: { state: 'completed', request: 'Review the login change', result: expect.stringContaining('missing rate limit') },
    openWork: [{ title: 'Review login', checks: '0/0 passed' }],
    goals: [{ title: 'Harden auth', steps: '0/1 done', nextStep: 'Fix rate limit' }],
  });
  const detail = teamProgress(f.s, f.goals, f.owner.id, f.chief.id, f.reviewer.id)[0] as any;
  expect(detail.recentMessages.map((m: any) => m.from)).toEqual(['Jay', 'Code Reviewer']);
});

it('briefs the Chief on goals finished or blocked since its last turn, and only those', () => {
  const f = fixture();
  f.run(f.chief, 'completed', 'Plan the week', 'Done.', '2026-11-26T10:00:00.000Z');
  const old = f.goals.create(f.owner.id, { title: 'Old goal', leadAgentId: f.reviewer.id });
  f.s.run("UPDATE goals SET status='complete',current='Shipped',updated_at='2026-11-26T09:00:00.000Z' WHERE id=?", old.id);
  expect(teamUpdatesSince(f.s, f.owner.id, f.chief.id)).toBe('');
  const done = f.goals.create(f.owner.id, { title: 'Review auth', leadAgentId: f.reviewer.id });
  f.s.run("UPDATE goals SET status='complete',current='Two issues fixed and verified',updated_at=? WHERE id=?", now(), done.id);
  const asked = f.goals.create(f.owner.id, { title: 'Pick a database', leadAgentId: f.reviewer.id });
  f.goals.runner.start(asked.id);
  f.goals.runner.setState(asked.id, 'needs_input', 'Decision needed', null, 'Postgres or SQLite?');
  const brief = teamUpdatesSince(f.s, f.owner.id, f.chief.id);
  expect(brief).toContain('Code Reviewer completed "Review auth": Two issues fixed and verified');
  expect(brief).toContain('Code Reviewer needs an answer on "Pick a database": Postgres or SQLite?');
  expect(brief).not.toContain('Old goal');
});
