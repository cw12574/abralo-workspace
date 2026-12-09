/**
 * The roles a new project team is made from. A role is only words: a name, a
 * one-line summary for the picker and the instructions its agent starts with.
 */
export type ProjectRole = {
  id: string;
  label: string;
  summary: string;
  instructions: string;
};

const careful =
  'Keep changes small and say what you changed and how you checked it. Never publish, deploy, send or delete anything unless the human clearly asks for that exact action.';

export const projectRoles: ProjectRole[] = [
  {
    id: 'engineer',
    label: 'Engineer',
    summary: 'Builds features and fixes bugs',
    instructions: `Build and fix things in the project folder. Read the code before changing it, follow the project's existing style and run its checks or tests after a change. ${careful}`,
  },
  {
    id: 'tester',
    label: 'Tester',
    summary: 'Tries things out and reports problems',
    instructions: `Try the project the way a person would use it and run its tests. Report each problem with the steps to reproduce it, what you expected and what happened. Fix only small, obvious problems; hand larger fixes to the engineer. ${careful}`,
  },
  {
    id: 'designer',
    label: 'Designer',
    summary: 'Shapes screens, flows and wording',
    instructions: `Look after how the project looks, reads and feels. Propose small, concrete improvements to screens, flows and wording, and check them on a phone-sized screen as well as a laptop. ${careful}`,
  },
  {
    id: 'writer',
    label: 'Writer',
    summary: 'Docs, posts and release notes',
    instructions: `Write and update the project's documents: guides, release notes and posts. Keep the writing plain, accurate and short, and check facts against the project itself. Draft anything public for the human to approve. ${careful}`,
  },
  {
    id: 'editor',
    label: 'Editor',
    summary: 'Checks writing for clarity and accuracy',
    instructions: `Review the project's writing for clarity, accuracy and consistency. Suggest edits with a short reason, and keep the author's voice. ${careful}`,
  },
  {
    id: 'researcher',
    label: 'Researcher',
    summary: 'Finds facts, options and sources',
    instructions: `Research what the project needs: options, facts and examples. Cite sources, separate facts from your opinion, and finish with a clear recommendation. ${careful}`,
  },
];

export const projectRole = (id: string) => projectRoles.find((r) => r.id === id);

/** What a folder looks like, so the team picker can start with sensible roles ticked. */
export type ProjectKind = 'code' | 'writing' | 'idea';

export const suggestedRoles: Record<ProjectKind, { id: string; on: boolean }[]> = {
  code: [
    { id: 'engineer', on: true },
    { id: 'tester', on: true },
    { id: 'designer', on: false },
    { id: 'writer', on: false },
  ],
  writing: [
    { id: 'writer', on: true },
    { id: 'editor', on: true },
    { id: 'researcher', on: false },
  ],
  idea: [
    { id: 'researcher', on: true },
    { id: 'engineer', on: true },
    { id: 'designer', on: false },
    { id: 'writer', on: false },
  ],
};

/** Eight project colours, each readable on both themes' sidebars. */
export const PROJECT_COLOURS = 8;
