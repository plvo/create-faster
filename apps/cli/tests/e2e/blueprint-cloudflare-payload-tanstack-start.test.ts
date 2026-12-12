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
  ADMIN_EMAIL,
  adminPasswordOf,
  BACKUP_TOKEN,
  count,
  describeCronWorker,
  fillSecrets,
  firstRunScriptsOf,
  NO_CLOUDFLARE_ACCOUNT,
  PBKDF2_LIMIT,
  PREVIEW_SECRET,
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
 * accepts any count (cloudflare/workerd#7550), so the Node processes that hash a password (`ensure-admin`, the seed) run
 * with `pbkdf2-limit.mjs` preloaded, which refuses more than 100,000 iterations as Cloudflare does, and the sign-in in
 * workerd first checks that the stored hash is the 100,000-iteration one. The blueprint was not signed into on a deployed Worker.
 *
 * The build is `payload build`, and Payload 4 is in beta: a failure after a bump of the pinned beta is the signal that the
 * bump procedure of the generated docs was not followed.
 */

const TIMEOUT_BUILD = 900_000;

const PROJECT = 'payload-e2e';
const BLUEPRINT = 'cloudflare-payload-tanstack-start';
const FIRST_RUN_SCRIPTS = firstRunScriptsOf(BLUEPRINT);

describe.each(['bun', 'npm', 'pnpm'])('blueprint-cloudflare-payload-tanstack-start under %s', (pm) => {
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
  const runScript = (script: string, cwd = projectDir, extra: Record<string, string> = {}) => run([pm, 'run', script], cwd, extra);
  const withFlags = (script: string, flags: string[]) => [pm, 'run', script, ...(pm === 'npm' ? ['--'] : []), ...flags];

  beforeAll(async () => {
    tempDir = await createTempDir();
    env = pm === 'pnpm' ? await pnpmEnvironment(join(tempDir, 'bin')) : {};
    const result = await runCli([PROJECT, '--blueprint', BLUEPRINT, '--linter', 'biome', '--no-git', '--no-install', '--pm', pm], tempDir);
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
      APP_URL: origin,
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

  test('the generated Payload files match what Payload writes (types, import map)', async () => {
    const files = ['src/payload-types.ts', 'src/routes/_payload/importMap.js'];
    const before = await Promise.all(files.map((file) => readFile(join(webDir, file), 'utf8')));
    for (const script of ['generate:types', 'generate:importmap']) {
      const result = await runScript(script, webDir);
      expect(result.exitCode, `${script}\n${result.stderr}`).toBe(0);
    }
    const after = await Promise.all(files.map((file) => readFile(join(webDir, file), 'utf8')));
    expect(after).toEqual(before);
  }, TIMEOUT_COMMAND * 2);

  test('the committed migrations are in step with the collections: migrate:create --skip-empty writes nothing', async () => {
    const migrations = join(webDir, 'src/migrations');
    const before = await readdir(migrations);
    const result = await run(withFlags('migrate:create', ['--skip-empty']), webDir);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    const added = (await readdir(migrations)).filter((file) => !before.includes(file));
    const sources = await Promise.all(added.map((file) => readFile(join(migrations, file), 'utf8')));
    expect(added, sources.join('\n')).toEqual([]);
  }, TIMEOUT_COMMAND);

  // `vite dev` compiles the admin and the Worker in one process and peaks above 4 GiB of memory on its first requests: it
  // does not depend on the package manager beyond starting the script, so only one of them runs it.
  test.if(pm === 'bun')('`dev` serves the seeded site and signs the admin in, over the local state', async () => {
    requireFirstRun();
    const dev = await startServer([pm, 'run', 'dev'], webDir, {
      port,
      readyTimeout: TIMEOUT_PREVIEW,
      env: { ...env, ...NO_CLOUDFLARE_ACCOUNT, ...PBKDF2_LIMIT, PORT: String(port) },
    });
    try {
      const home = await fetch(new URL('/', dev.url));
      expect(home.status).toBe(200);
      expect(await home.text()).toContain('A site you edit from an admin');
      expect((await fetch(new URL('/admin/login', dev.url))).status).toBe(200);

      const login = await fetch(new URL('/api/users/login', dev.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: ADMIN_EMAIL, password: await adminPasswordOf(webDir) }),
      });
      expect(login.status).toBe(200);
    } finally {
      await dev.stop();
    }
  }, TIMEOUT_PREVIEW * 3);

  test('type-checks and lints before the build, with no warning', async () => {
    const typecheck = await runScript('typecheck');
    expect(typecheck.exitCode, typecheck.stderr + typecheck.stdout).toBe(0);
    const lint = await run(withFlags('lint', ['--error-on-warnings']), projectDir);
    expect(lint.exitCode, lint.stderr + lint.stdout).toBe(0);
  }, TIMEOUT_COMMAND * 2);

  test('builds the Worker with payload build', async () => {
    const build = await run([pm, 'run', 'build'], webDir, NO_CLOUDFLARE_ACCOUNT);
    expect(build.exitCode, build.stderr + build.stdout).toBe(0);
    expect(await fileExists(join(webDir, '.wrangler/deploy/config.json'))).toBe(true);
  }, TIMEOUT_BUILD);

  test('lints with no warning after the build too', async () => {
    const lint = await run(withFlags('lint', ['--error-on-warnings']), projectDir);
    expect(lint.exitCode, lint.stderr + lint.stdout).toBe(0);
  }, TIMEOUT_COMMAND);

  describe('the production build in workerd', () => {
    const api = productionApi(() => origin);
    const { get } = api;

    beforeAll(async () => {
      requireFirstRun();
      server = await startServer(withFlags('preview', ['--host', '127.0.0.1']), webDir, {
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
      expect(postsHtml).toContain('/api/media/file/sample-cover.svg');

      const post = await get('/posts/hello-world');
      expect(post.status).toBe(200);
      const html = await post.text();
      expect(html).toContain('This is the first post');
      expect(html).toContain('/api/media/file/sample-cover.svg');
    });

    test('answers 404 inside the site for an unknown slug, an unknown post, an unknown path and /home', async () => {
      for (const path of ['/no-such-page', '/posts/no-such-post', '/no/such/path', '/home']) {
        const response = await get(path);
        expect(response.status, path).toBe(404);
        expect(await response.text(), path).toContain('Page not found');
      }
    });

    test('serves a robots.txt that disallows everything off the production origin, and a sitemap of the published content', async () => {
      const robots = await (await get('/robots.txt')).text();
      expect(robots).toContain('Disallow: /');
      expect(robots).not.toContain('Allow:');

      const sitemap = await (await get('/sitemap.xml')).text();
      expect(sitemap).toContain(`${origin}/about`);
      expect(sitemap).toContain(`${origin}/posts/hello-world`);
    });

    test('serves the admin, which only its own origin can frame, and an image of the seed from R2', async () => {
      const admin = await get('/admin/login');
      expect(admin.status).toBe(200);
      expect(admin.headers.get('content-security-policy')).toBe("frame-ancestors 'self'");
      expect((await get('/')).headers.get('content-security-policy')).toBeNull();

      const image = await get('/api/media/file/sample-cover.svg');
      expect(image.status).toBe(200);
      expect(image.headers.get('content-type')).toContain('image/svg+xml');
    });

    // A draft saved over a published page: the public site keeps the published version, the preview shows the draft.
    async function expectDraftOverPublishedOnlyInPreview(cookies: string, authorization: Record<string, string>) {
      const id = ((await (await get('/api/pages?where[slug][equals]=fresh-page')).json()) as { docs: { id: number }[] }).docs[0]?.id;
      const layout = [{ blockType: 'callToAction', heading: 'Fresh page, edited draft', label: 'Go', href: '/' }];
      const saved = await get(`/api/pages/${id}?draft=true`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...authorization },
        body: JSON.stringify({ layout, _status: 'draft' }),
      });
      expect(saved.status, await saved.text()).toBe(200);

      for (const [who, headers] of [
        ['anonymous', {}],
        ['signed in, without the cookie', authorization],
        ['the cookie, not signed in', { Cookie: cookies }],
      ] as const) {
        const html = await (await get('/fresh-page', { headers })).text();
        expect(html, who).toContain('Fresh page heading');
        expect(html, who).not.toContain('edited draft');
      }
      const preview = await (await get('/fresh-page', { headers: { Cookie: cookies, ...authorization } })).text();
      expect(preview).toContain('Fresh page, edited draft');
    }

    describeEditorApi({ projectDir: () => projectDir, webDir: () => webDir }, api);

    test('previews a draft for a signed-in editor who holds the preview secret, and for nobody else', async () => {
      const authorization = { Authorization: `JWT ${api.token()}` };
      const preview = (secret: string, headers: Record<string, string> = authorization) =>
        get(`/preview?path=/draft-only&previewSecret=${secret}`, { headers });

      expect((await get('/draft-only', { headers: authorization })).status, 'signed in, without the draft cookie').toBe(404);
      expect((await get('/sitemap.xml')).status).toBe(200);
      expect(await (await get('/sitemap.xml')).text()).not.toContain('draft-only');

      expect((await preview('wrong')).status).toBe(403);
      expect((await preview(PREVIEW_SECRET, {})).status).toBe(403);
      const hostile = await get(`/preview?path=https://evil.example/&previewSecret=${PREVIEW_SECRET}`, { headers: authorization });
      expect(hostile.status).toBeGreaterThanOrEqual(400);

      const allowed = await preview(PREVIEW_SECRET);
      expect(allowed.status).toBe(302);
      expect(allowed.headers.get('location')).toBe('/draft-only');
      const cookies = (allowed.headers.getSetCookie?.() ?? []).map((cookie) => cookie.split(';')[0]).join('; ');
      expect(cookies).toContain('site-draft=1');

      // The draft cookie says that someone asked for a preview; the draft is shown to the signed-in editor only.
      expect((await get('/draft-only', { headers: { Cookie: cookies } })).status).toBe(404);
      const page = await get('/draft-only', { headers: { Cookie: cookies, ...authorization } });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('Draft only heading');

      await expectDraftOverPublishedOnlyInPreview(cookies, authorization);

      const exit = await get('/exit-preview');
      expect(exit.status).toBe(302);
      expect(exit.headers.getSetCookie?.().join(';')).toContain('Max-Age=0');
    });

    describeUploads(
      {
        projectDir: () => projectDir,
        webDir: () => webDir,
        runPayloadScript: (script) => run(withFlags('payload', ['run', script]), webDir),
        largeMediaAccessOptions: '\n    overrideAccess: true,',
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
