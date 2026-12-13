import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFile, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  cleanupTempDir,
  createTempDir,
  fileExists,
  getFreePort,
  type RunningServer,
  runCli,
  runCommand,
  startServer,
} from './helpers';
import {
  count,
  describeCronWorker,
  fillSecrets,
  firstRunScriptsOf,
  localBuckets,
  localDatabase,
  NO_CLOUDFLARE_ACCOUNT,
  PBKDF2_LIMIT,
  PREVIEW_SECRET,
  BACKUP_TOKEN,
  ADMIN_EMAIL,
  adminPasswordOf,
  pnpmEnvironment,
  TIMEOUT_COMMAND,
  TIMEOUT_INSTALL,
  TIMEOUT_PREVIEW,
  describeEditorApi,
  describeUploads,
  productionApi,
} from './payload-e2e';

/**
 * Generates the blueprint, installs it, follows the first-run steps and serves the production build in workerd under bun,
 * npm and pnpm. Everything runs on the local D1 and R2 state of the generated repository: nothing reaches a Cloudflare
 * account.
 *
 * Cloudflare refuses a PBKDF2 derivation above 100,000 iterations and Payload hashes with 600,000 unless
 * `auth.passwordHashIterations` says otherwise (payloadcms/payload#18274). Open-source workerd, which runs the preview here,
 * overrides its PBKDF2 check (`worker-factory.c++`, `test-fixture.c++`) and accepts any count (cloudflare/workerd#7550), so
 * neither the preview nor `wrangler dev` can show the cap. The Node processes that hash or check a password (`ensure-admin`,
 * the seed, the migration, `dev`) therefore always run with `pbkdf2-limit.mjs` preloaded, which refuses more than 100,000
 * iterations as Cloudflare does, and the sign-in in workerd first checks that the stored hash is the 100,000-iteration one
 * (the count of a derivation comes from the prefix of the stored hash). The blueprint was not signed into on a deployed Worker.
 */

const TIMEOUT_BUILD_CF = 600_000;

const PROJECT = 'payload-e2e';

const FIRST_RUN_SCRIPTS = firstRunScriptsOf('cloudflare-payload-nextjs');

describe.each(['bun', 'npm', 'pnpm'])('blueprint-cloudflare-payload-nextjs under %s', (pm) => {
  let tempDir: string;
  let projectDir: string;
  let webDir: string;
  let cronDir: string;
  let env: Record<string, string>;
  let port: number;
  let origin: string;
  let server: RunningServer | undefined;
  let firstRunDone = false;
  const requireFirstRun = () => expect(firstRunDone, 'the first-run steps did not complete, so there is no admin and no content to serve').toBe(true);

  const run = (args: string[], cwd: string, extra: Record<string, string> = {}) => runCommand(args, cwd, { ...env, ...extra });
  const runScript = (script: string, cwd = projectDir, extra: Record<string, string> = {}) =>
    run([pm, 'run', script], cwd, extra);

  beforeAll(async () => {
    tempDir = await createTempDir();
    env = pm === 'pnpm' ? await pnpmEnvironment(join(tempDir, 'bin')) : {};
    const result = await runCli([PROJECT, '--blueprint', 'cloudflare-payload-nextjs', '--linter', 'biome', '--no-git', '--no-install', '--pm', pm], tempDir);
    expect(result.exitCode, result.stderr).toBe(0);
    projectDir = join(tempDir, PROJECT);
    webDir = join(projectDir, 'apps/web');
    cronDir = join(projectDir, 'apps/cron');
    port = await getFreePort();
    origin = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await server?.stop();
    if (tempDir) await cleanupTempDir(tempDir);
  });

  test('installs', async () => {
    const install = await run([pm, 'install'], projectDir);
    expect(install.exitCode, install.stderr + install.stdout).toBe(0);
  }, TIMEOUT_INSTALL);

  test('follows the first-run steps: env files, migrate, create the admin, seed', async () => {
    for (const [directory, example] of [
      [webDir, '.env.example'],
      [webDir, '.env.admin.example'],
      [cronDir, '.env.example'],
    ] as const) {
      await copyFile(join(directory, example), join(directory, example.replace('.example', '')));
    }
    await fillSecrets(join(webDir, '.env'), {
      PAYLOAD_SECRET: 'e2e-payload-secret-not-for-production',
      PREVIEW_SECRET,
      NEXT_PUBLIC_APP_URL: origin,
    });
    await fillSecrets(join(cronDir, '.env'), { BACKUP_TRIGGER_TOKEN: BACKUP_TOKEN });

    expect(FIRST_RUN_SCRIPTS.length).toBeGreaterThan(0);
    for (const script of FIRST_RUN_SCRIPTS) {
      const result = await runScript(script, projectDir, PBKDF2_LIMIT);
      expect(result.exitCode, `${script}\n${result.stderr}\n${result.stdout}`).toBe(0);
    }
    expect({
      users: count(projectDir, 'users'),
      pages: count(projectDir, 'pages'),
      posts: count(projectDir, 'posts'),
      media: count(projectDir, 'media'),
    }).toEqual({ users: 1, pages: 2, posts: 2, media: 1 });
    firstRunDone = true;
  }, TIMEOUT_COMMAND * 3);

  test('the first-run steps run again and change nothing', async () => {
    for (const script of FIRST_RUN_SCRIPTS) {
      const result = await runScript(script, projectDir, PBKDF2_LIMIT);
      expect(result.exitCode, `${script}\n${result.stderr}`).toBe(0);
    }
    expect({
      users: count(projectDir, 'users'),
      pages: count(projectDir, 'pages'),
      posts: count(projectDir, 'posts'),
      media: count(projectDir, 'media'),
    }).toEqual({ users: 1, pages: 2, posts: 2, media: 1 });
  }, TIMEOUT_COMMAND * FIRST_RUN_SCRIPTS.length);

  test('the revalidations table has the columns the installed OpenNext reads and writes', async () => {
    const populate = await readFile(
      Bun.spawnSync(['find', projectDir, '-path', '*@opennextjs/cloudflare/dist/cli/commands/populate-cache.js', '-not', '-path', '*/.bun/*/.bun/*'])
        .stdout.toString()
        .split('\n')
        .filter(Boolean)[0] ?? '',
      'utf8',
    );
    const create = populate.match(/CREATE TABLE IF NOT EXISTS revalidations \((.*)\);/)?.[1] ?? '';
    const expected = create
      .split(',')
      .map((column) => column.trim().split(/\s+/)[0] ?? '')
      .filter((name) => name !== '' && !name.startsWith('UNIQUE'));
    expect(expected).toEqual(['tag', 'revalidatedAt', 'stale', 'expire']);

    const database = localDatabase(projectDir);
    try {
      const columns = (database.query("SELECT name FROM pragma_table_info('revalidations')").all() as { name: string }[]).map((c) => c.name);
      expect(columns).toEqual(expected);
    } finally {
      database.close();
    }
  });

  test('the generated Payload files match what Payload writes (types, import map)', async () => {
    const files = ['src/payload-types.ts', 'src/app/(payload)/admin/importMap.js'];
    const before = await Promise.all(files.map((file) => readFile(join(webDir, file), 'utf8')));
    for (const script of ['generate:types', 'generate:importmap']) {
      const result = await runScript(script, webDir);
      expect(result.exitCode, `${script}\n${result.stderr}`).toBe(0);
    }
    const after = await Promise.all(files.map((file) => readFile(join(webDir, file), 'utf8')));
    expect(after).toEqual(before);
  }, TIMEOUT_COMMAND * 2);

  test('the committed migrations are in step with the collections: migrate:create adds none', async () => {
    const migrations = join(webDir, 'src/migrations');
    const before = await readdir(migrations);
    const result = await run([pm, 'run', 'migrate:create', ...(pm === 'npm' ? ['--'] : []), '--skip-empty'], webDir);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    const added = (await readdir(migrations)).filter((file) => !before.includes(file) && file.endsWith('.ts'));
    const sources = await Promise.all(added.map((file) => readFile(join(migrations, file), 'utf8')));
    expect(added, sources.join('\n')).toEqual([]);
  }, TIMEOUT_COMMAND);

  test('the remote commands refuse to run while the database id is still the placeholder, and leave nothing behind', async () => {
    for (const script of ['db:migrate:remote', 'ensure-admin:remote']) {
      const result = await runScript(script, webDir);
      expect(result.exitCode, script).toBe(1);
      expect(result.stderr, script).toContain('is still the placeholder');
    }
    expect(await fileExists(join(webDir, '.wrangler/remote-bindings.jsonc'))).toBe(false);
  }, TIMEOUT_COMMAND);

  test('`dev` serves the seeded site and signs the admin in, over the local state', async () => {
    requireFirstRun();
    const devPort = await getFreePort();
    const dev = await startServer([pm, 'run', 'dev'], webDir, {
      port: devPort,
      readyTimeout: TIMEOUT_PREVIEW,
      env: { ...env, ...NO_CLOUDFLARE_ACCOUNT, ...PBKDF2_LIMIT, PORT: String(devPort), NEXT_PUBLIC_APP_URL: `http://127.0.0.1:${devPort}` },
    });
    try {
      const home = await fetch(new URL('/', dev.url));
      expect(home.status).toBe(200);
      expect(await home.text()).toContain('A site you edit from an admin');
      expect((await fetch(new URL('/admin', dev.url))).status).toBe(200);

      const login = await fetch(new URL('/api/users/login', dev.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: ADMIN_EMAIL, password: await adminPasswordOf(webDir) }),
      });
      expect(login.status).toBe(200);
    } finally {
      await dev.stop();
    }
  }, TIMEOUT_PREVIEW * 2);

  test('type-checks and lints before the build, with no warning', async () => {
    const typecheck = await runScript('typecheck');
    expect(typecheck.exitCode, typecheck.stderr + typecheck.stdout).toBe(0);
    const lint = await run([pm, 'run', 'lint', ...(pm === 'npm' ? ['--'] : []), '--error-on-warnings'], projectDir);
    expect(lint.exitCode, lint.stderr + lint.stdout).toBe(0);
  }, TIMEOUT_COMMAND * 2);

  test('builds the Worker for the origin it is served from', async () => {
    const build = await run([pm, 'run', 'build:cf'], webDir, { ...NO_CLOUDFLARE_ACCOUNT, NEXT_PUBLIC_APP_URL: origin });
    expect(build.exitCode, build.stderr + build.stdout).toBe(0);
    expect(await fileExists(join(webDir, '.open-next/worker.js'))).toBe(true);
  }, TIMEOUT_BUILD_CF);

  test('lints with no warning after the build too', async () => {
    const lint = await run([pm, 'run', 'lint', ...(pm === 'npm' ? ['--'] : []), '--error-on-warnings'], projectDir);
    expect(lint.exitCode, lint.stderr + lint.stdout).toBe(0);
  }, TIMEOUT_COMMAND);

  describe('the production build in workerd', () => {
    const api = productionApi(() => origin);
    const { get } = api;

    beforeAll(async () => {
      requireFirstRun();
      const inspectorPort = await getFreePort();
      server = await startServer([pm, 'run', 'preview', '--', '--ip', '127.0.0.1', '--inspector-port', String(inspectorPort)], webDir, {
        port,
        readyTimeout: TIMEOUT_PREVIEW,
        env: { ...env, ...NO_CLOUDFLARE_ACCOUNT, PORT: String(port) },
      });
    }, TIMEOUT_PREVIEW + 30_000);

    test('serves the home page, the posts and a post with their content', async () => {
      const home = await get('/');
      expect(home.status).toBe(200);
      expect(await home.text()).toContain('A site you edit from an admin');

      const posts = await get('/posts');
      expect(posts.status).toBe(200);
      const postsHtml = await posts.text();
      expect(postsHtml).toContain('Hello, world');
      // The card's cover keeps the computed url through the populate select.
      expect(postsHtml).toContain('src="/api/media/file/sample-cover.svg"');

      const post = await get('/posts/hello-world');
      expect(post.status).toBe(200);
      const html = await post.text();
      expect(html).toContain('This is the first post');
      expect(html).toContain('src="/api/media/file/sample-cover.svg"');
    });

    test('serves a page from the cache after the first request', async () => {
      for (const path of ['/', '/about']) {
        await get(path);
        const second = await get(path);
        expect(second.headers.get('x-nextjs-cache'), path).toBe('HIT');
      }
    });

    const cachedPages = () =>
      Object.values(localBuckets(projectDir))
        .flat()
        .filter((key) => key.startsWith('incremental-cache/')).length;

    test('answers 404 for an unknown slug and an unknown path, and caches nothing for them', async () => {
      const before = cachedPages();
      expect(before).toBeGreaterThan(0);

      for (const path of ['/no-such-page', '/posts/no-such-post', '/no/such/path', '/made-up-1', '/made-up-2']) {
        expect((await get(path)).status, path).toBe(404);
      }
      await Bun.sleep(1000);
      expect(cachedPages()).toBe(before);
    });

    test('serves a robots.txt that disallows everything off the production origin, and a sitemap of the published content', async () => {
      const robots = await (await get('/robots.txt')).text();
      expect(robots).toContain('Disallow: /');
      expect(robots).not.toContain('Allow:');

      const sitemap = await (await get('/sitemap.xml')).text();
      expect(sitemap).toContain('/about</loc>');
      expect(sitemap).toContain('/posts/hello-world</loc>');
    });

    test('serves the admin and an image of the seed from R2', async () => {
      expect((await get('/admin')).status).toBe(200);
      const image = await get('/api/media/file/sample-cover.svg');
      expect(image.status).toBe(200);
      expect(image.headers.get('content-type')).toContain('image/svg+xml');
    });

    describeEditorApi({ projectDir: () => projectDir, webDir: () => webDir }, api);

    test('previews a draft for a signed-in editor who holds the preview secret, and for nobody else', async () => {
      const authorization = { Authorization: `JWT ${api.token()}` };
      const preview = (secret: string, headers: Record<string, string> = authorization) =>
        get(`/next/preview?path=/draft-only&previewSecret=${secret}`, { headers });

      expect((await preview('wrong')).status).toBe(403);
      expect((await preview(PREVIEW_SECRET, {})).status).toBe(403);
      const hostile = await get(`/next/preview?path=https://evil.example/&previewSecret=${PREVIEW_SECRET}`, { headers: authorization });
      expect(hostile.status).toBeGreaterThanOrEqual(400);

      const allowed = await preview(PREVIEW_SECRET);
      expect(allowed.status).toBeGreaterThanOrEqual(300);
      expect(allowed.headers.get('location')).toContain('/draft-only');
      const cookies = (allowed.headers.getSetCookie?.() ?? []).map((cookie) => cookie.split(';')[0]).join('; ');
      expect(cookies).toContain('__prerender_bypass');

      // The draft cookie says that someone asked for a preview; the draft is shown to the signed-in editor only.
      expect((await get('/draft-only', { headers: { Cookie: cookies } })).status).toBe(404);
      const page = await get('/draft-only', { headers: { Cookie: cookies, ...authorization } });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('Draft only heading');
    });

    describeUploads(
      {
        projectDir: () => projectDir,
        webDir: () => webDir,
        runPayloadScript: (script) => run([pm, 'run', 'payload', ...(pm === 'npm' ? ['--'] : []), 'run', script], webDir),
        largeMediaAccessOptions: '',
      },
      api,
    );
  });

  describeCronWorker({
    pm,
    projectName: PROJECT,
    projectDir: () => projectDir,
    cronDir: () => cronDir,
    env: () => env,
    run,
    requireFirstRun,
  });
});
