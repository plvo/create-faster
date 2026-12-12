import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { cleanupTempDir, createTempDir, evaluateGeneratedModule, readTextFile, runCli } from './helpers';
import { expectDeletesToKeepAUser } from './payload-users';
import { setIntegrationTimeout } from './timeout';

setIntegrationTimeout();

const REPO_NODE_MODULES = resolve(import.meta.dir, '../../../../node_modules');
const PROJECT = 'payload-tanstack-logic';

const STUBS: Record<string, string> = {
  payload: `
export class APIError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}`,
};

describe('cloudflare-payload-tanstack-start generated logic', () => {
  let tempDir: string;
  let projectPath: string;
  let loads = 0;
  const web = (path: string) => join(projectPath, 'apps/web', path);

  /** A stand-in module, written once. */
  async function stub(name: string): Promise<string> {
    const path = join(tempDir, 'stubs', `${name}.mjs`);
    if (!(await Bun.file(path).exists())) await Bun.write(path, STUBS[name] as string);
    return path;
  }

  /**
   * The generated module, written to a directory of its own so that every load is fresh. `imports` maps the specifiers
   * it imports to stand-ins or to other evaluated modules (their path, from `path`).
   */
  async function path(source: string, imports: Record<string, string> = {}): Promise<string> {
    loads += 1;
    const directory = join(tempDir, `load-${loads}`);
    await mkdir(directory, { recursive: true });
    const target = join(directory, 'module.mjs');
    await evaluateGeneratedModule(await readTextFile(web(source)), target, imports);
    return target;
  }

  async function load<T>(source: string, imports: Record<string, string> = {}): Promise<T> {
    return import(await path(source, imports));
  }

  beforeAll(async () => {
    tempDir = await createTempDir();
    projectPath = join(tempDir, PROJECT);
    const result = await runCli(
      [PROJECT, '--blueprint', 'cloudflare-payload-tanstack-start', '--no-git', '--no-install', '--pm', 'bun'],
      tempDir,
    );
    expect(result.exitCode, result.stderr).toBe(0);
    await symlink(REPO_NODE_MODULES, join(projectPath, 'node_modules'));
  });

  afterAll(async () => {
    await cleanupTempDir(tempDir);
  });

  describe('the users', () => {
    test('no delete leaves the site without a user', async () => {
      const keepAUser = await path('src/hooks/keep-a-user.ts', { payload: await stub('payload') });
      const { Users } = await load<{ Users: { hooks: Parameters<typeof expectDeletesToKeepAUser>[0] } }>(
        'src/collections/Users.ts',
        { '@/access': await path('src/access/index.ts'), '@/hooks/keep-a-user': keepAUser, payload: await stub('payload') },
      );

      await expectDeletesToKeepAUser(Users.hooks);
    });
  });
});
