import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { cleanupTempDir, createTempDir, readJsonFile, readTextFile, runCli } from './helpers';
import { setIntegrationTimeout } from './timeout';

setIntegrationTimeout();

// SST runs its functions on the runtime `sst.config.ts` names, and the Node types and the esbuild target of the code it runs must name the same major.
const PINNED_RUNTIME = /\bruntime\s*[:=]\s*'nodejs(\d+)\.x'/g;
const ESBUILD_TARGET = /--target=node(\d+)\b/;

interface Manifest {
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

describe('SST functions, Node types and bundle target agree on the Node major', () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await createTempDir();
  });

  afterAll(async () => {
    await cleanupTempDir(tempDir);
  });

  async function generate(name: string, args: string[], pm: string): Promise<string> {
    const result = await runCli([name, ...args, '--no-git', '--no-install', '--pm', pm], tempDir);
    expect(result.exitCode).toBe(0);
    return join(tempDir, name);
  }

  const runtimeMajorsOf = async (project: string): Promise<string[]> =>
    [...(await readTextFile(join(project, 'sst.config.ts'))).matchAll(PINNED_RUNTIME)].map(([, major = '']) => major);

  test.each(['npm', 'pnpm'])('the lambda-sst-hono blueprint under %s', async (pm) => {
    const project = await generate(`sst-blueprint-${pm}`, ['--blueprint', 'lambda-sst-hono'], pm);
    const [runtimeMajor] = await runtimeMajorsOf(project);
    expect(runtimeMajor).toBeDefined();

    const apps = await Promise.all(
      ['api', 'cron', 'worker'].map(async (app) => {
        const { devDependencies, scripts } = await readJsonFile<Manifest>(join(project, 'apps', app, 'package.json'));
        return { app, nodeTypes: devDependencies?.['@types/node'], target: scripts?.build?.match(ESBUILD_TARGET)?.[1] };
      }),
    );

    expect(apps).toEqual(
      ['api', 'cron', 'worker'].map((app) => ({ app, nodeTypes: `^${runtimeMajor}`, target: runtimeMajor })),
    );
  });

  test('a Hono app deployed with SST', async () => {
    const project = await generate('sst-turbo-hono', ['--app', 'web:nextjs', '--app', 'api:hono', '--deployment', 'sst'], 'bun');
    const runtimeMajors = await runtimeMajorsOf(project);
    expect(runtimeMajors).toHaveLength(1);

    const { devDependencies } = await readJsonFile<Manifest>(join(project, 'apps/api/package.json'));

    expect(devDependencies?.['@types/node']).toBe(`^${runtimeMajors[0]}`);
  });

  test('AGENTS.md names the runtime SST pins and says Node 26 is not offered, with or without a secret', async () => {
    const withSecrets = await generate('sst-notes-secrets', ['--app', 'web:nextjs:better-auth', '--database', 'postgres', '--orm', 'drizzle', '--deployment', 'sst'], 'bun');
    const withoutSecrets = await generate('sst-notes-plain', ['--app', 'api:hono', '--deployment', 'sst'], 'bun');

    for (const project of [withSecrets, withoutSecrets]) {
      const agents = await readTextFile(join(project, 'AGENTS.md'));
      expect(agents).toContain('`nodejs24.x`');
      expect(agents).toContain('does not offer Node 26 yet');
      expect(agents).toContain('`@types/node` `^24`');
    }
  });
});
