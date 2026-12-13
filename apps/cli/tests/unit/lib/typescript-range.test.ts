import { describe, expect, test } from 'bun:test';
import { generateAllPackageJsons } from '@/lib/package-json-generator';
import type { AppContext, TemplateContext } from '@/types/ctx';

const TYPESCRIPT_7 = '~7.0.2';
const TYPESCRIPT_6 = '~6.0.3';
const NODE_TYPES = '^26';
const NODE_TYPES_UNDER_SST = '^24';

// typescript-eslint peers `typescript <6.1.0`, and the Expo SDK expects `typescript ~6.0.3`.
const TYPESCRIPT_6_LINTERS = ['eslint', 'eslint-prettier', 'prettier'];
const TYPESCRIPT_7_LINTERS = [undefined, 'biome', 'oxc'];

const WEB: AppContext = { appName: 'web', stackName: 'nextjs', libraries: ['shadcn', 'better-auth', 'trpc'] };
const START: AppContext = { appName: 'admin', stackName: 'tanstack-start', libraries: ['shadcn'] };
const API: AppContext = { appName: 'api', stackName: 'hono', libraries: [] };
const WORKER: AppContext = { appName: 'worker', stackName: 'node', libraries: [] };
const MOBILE: AppContext = { appName: 'mobile', stackName: 'expo', libraries: ['nativewind'] };

const PROJECTS: { name: string; repo: TemplateContext['repo']; apps: AppContext[]; holdsExpo: boolean }[] = [
  { name: 'a single Next.js app', repo: 'single', apps: [{ ...WEB, libraries: [] }], holdsExpo: false },
  { name: 'a single Expo app', repo: 'single', apps: [{ ...MOBILE, libraries: [] }], holdsExpo: true },
  { name: 'a turborepo of every web and server stack', repo: 'turborepo', apps: [WEB, START, API, WORKER], holdsExpo: false },
  { name: 'a turborepo with an Expo app', repo: 'turborepo', apps: [WEB, API, MOBILE], holdsExpo: true },
];

function contextOf(
  project: (typeof PROJECTS)[number],
  linter: string | undefined,
  deployment?: string,
): TemplateContext {
  return {
    projectName: 'range-test',
    repo: project.repo,
    apps: project.apps,
    project: { database: 'postgres', orm: 'drizzle', linter, deployment, tooling: [] },
    git: false,
  };
}

function devDependencyRanges(ctx: TemplateContext, name: string): Map<string, string> {
  const ranges = new Map<string, string>();
  for (const { path, content } of generateAllPackageJsons(ctx)) {
    const range = content.devDependencies?.[name];
    if (range) ranges.set(path, range);
  }
  return ranges;
}

describe.each(PROJECTS)('TypeScript range of $name', (project) => {
  const cases = [
    ...TYPESCRIPT_6_LINTERS.map((linter) => ({ linter, range: TYPESCRIPT_6 })),
    ...TYPESCRIPT_7_LINTERS.map((linter) => ({ linter, range: project.holdsExpo ? TYPESCRIPT_6 : TYPESCRIPT_7 })),
  ].map((held) => ({ ...held, label: held.linter ?? 'no linter' }));

  test.each(cases)('$label: every workspace holds $range', ({ linter, range }) => {
    const ranges = devDependencyRanges(contextOf(project, linter), 'typescript');

    expect(ranges.size).toBeGreaterThan(0);
    expect([...ranges.values()].filter((held) => held !== range)).toEqual([]);
  });
});

const LINTERS = ['eslint', 'biome'];

describe.each([
  { deployment: undefined, types: NODE_TYPES, node: 'Node 26, the LTS' },
  { deployment: 'terraform-aws', types: NODE_TYPES, node: 'Node 26, the runtime of its Lambdas' },
  { deployment: 'sst', types: NODE_TYPES_UNDER_SST, node: 'Node 24, the newest runtime SST accepts' },
])('the Node types of a project deployed with $deployment', ({ deployment, types, node }) => {
  describe.each(PROJECTS)('$name', (project) => {
    test.each(LINTERS)(`%s: every workspace holds the types of ${node}`, (linter) => {
      const ranges = devDependencyRanges(contextOf(project, linter, deployment), '@types/node');

      expect(ranges.size).toBeGreaterThan(0);
      expect([...ranges.values()].filter((held) => held !== types)).toEqual([]);
    });
  });
});
