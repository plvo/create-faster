import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { copyFile, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
  adminPasswordHash,
  BACKUP_TOKEN,
  count,
  describeCronWorker,
  fillSecrets,
  firstRunScriptsOf,
  largeMediaScript,
  NO_CLOUDFLARE_ACCOUNT,
  PASSWORD_HASH_PREFIX_OF_100K_ITERATIONS,
  PBKDF2_LIMIT,
  PREVIEW_SECRET,
  pnpmEnvironment,
  TIMEOUT_COMMAND,
  TIMEOUT_INSTALL,
  TIMEOUT_PREVIEW,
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
  let token = '';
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
    const get = (path: string, init?: RequestInit) => fetch(new URL(path, origin), { redirect: 'manual', ...init });
    const json = (path: string, init: RequestInit = {}) =>
      get(path, { ...init, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `JWT ${token}` } : {}), ...init.headers } });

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
      expect(sitemap).toContain(`${origin}/about</loc>`);
      expect(sitemap).toContain(`${origin}/posts/hello-world</loc>`);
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

    const expectRefused = async (response: Response) => {
      expect(response.status).toBe(403);
      const body = (await response.json()) as { errors?: { message?: string }[] };
      expect(body.errors?.[0]?.message).toBeTruthy();
    };
    const anonymousJson = (path: string, body: unknown) =>
      get(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    test('refuses an anonymous first-register once the admin exists', async () => {
      const intruderPassword = randomUUID();
      await expectRefused(
        await anonymousJson('/api/users/first-register', {
          email: 'intruder@example.com',
          password: intruderPassword,
          'confirm-password': intruderPassword,
        }),
      );
      expect(count(projectDir, 'users')).toBe(1);
    });

    test('refuses an anonymous request to read the users or to create a page', async () => {
      await expectRefused(await get('/api/users'));
      await expectRefused(await get('/api/users/1'));
      await expectRefused(await anonymousJson('/api/pages', { title: 'Anonymous page', _status: 'published' }));
      expect(count(projectDir, 'pages')).toBe(2);
    });

    test('refuses an anonymous upload and stores nothing', async () => {
      const form = new FormData();
      form.set('_payload', JSON.stringify({ alt: 'Anonymous' }));
      form.set('file', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/svg+xml' }), 'anonymous.svg');
      const before = count(projectDir, 'media');

      await expectRefused(await get('/api/media', { method: 'POST', body: form }));
      expect(count(projectDir, 'media')).toBe(before);
      expect((await get('/api/media/file/anonymous.svg')).status).toBe(404);
    });

    test('signs in with the seeded admin, whose password is stored with the iteration count Cloudflare accepts', async () => {
      expect(adminPasswordHash(projectDir).startsWith(PASSWORD_HASH_PREFIX_OF_100K_ITERATIONS)).toBe(true);
      const response = await json('/api/users/login', {
        method: 'POST',
        body: JSON.stringify({ email: ADMIN_EMAIL, password: await adminPasswordOf(webDir) }),
      });
      const body = (await response.json()) as { token?: string };
      expect(response.status, JSON.stringify(body)).toBe(200);
      token = body.token ?? '';
      expect(token).not.toBe('');
    });

    test('shows a change published through the REST API on the next request, without a rebuild', async () => {
      const title = `About edited ${Date.now()}`;
      const patch = await json('/api/pages/2', { method: 'PATCH', body: JSON.stringify({ meta: { title }, _status: 'published' }) });
      expect(patch.status, await patch.text()).toBe(200);

      const page = await get('/about');
      expect(await page.text()).toContain(`${title} | `);
    });

    test('shows a changed alt text on the pages and the list that embed the image', async () => {
      const found = await json('/api/media?where[filename][equals]=sample-cover.svg&limit=1');
      const id = ((await found.json()) as { docs: { id: number }[] }).docs[0]?.id;
      expect(id, 'the seeded cover').toBeDefined();
      const alt = `Cover edited ${Date.now()}`;
      const patch = await json(`/api/media/${id}`, { method: 'PATCH', body: JSON.stringify({ alt }) });
      expect(patch.status, await patch.text()).toBe(200);

      expect(await (await get('/posts/hello-world')).text()).toContain(`alt="${alt}"`);
      expect(await (await get('/posts')).text()).toContain(`alt="${alt}"`);
    });

    const pageBody = (title: string, slug: string, status = 'published') =>
      JSON.stringify({ title, slug, _status: status, layout: [{ blockType: 'callToAction', heading: `${title} heading`, label: 'Go', href: '/' }] });
    const postBody = (title: string, slug: string) =>
      JSON.stringify({
        title,
        slug,
        _status: 'published',
        content: {
          root: {
            type: 'root',
            format: '',
            indent: 0,
            version: 1,
            direction: 'ltr',
            children: [
              {
                type: 'paragraph',
                format: '',
                indent: 0,
                version: 1,
                direction: 'ltr',
                children: [{ type: 'text', text: `${title} body`, version: 1, detail: 0, format: 0, mode: 'normal', style: '' }],
              },
            ],
          },
        },
      });

    test('shows a page created after a 404, and hides a draft', async () => {
      expect((await get('/fresh-page')).status).toBe(404);

      const created = await json('/api/pages', { method: 'POST', body: pageBody('Fresh page', 'fresh-page') });
      expect(created.status, await created.text()).toBe(201);
      const fresh = await get('/fresh-page');
      expect(fresh.status).toBe(200);
      expect(await fresh.text()).toContain('Fresh page heading');

      const draft = await json('/api/pages', { method: 'POST', body: pageBody('Draft only', 'draft-only', 'draft') });
      expect(draft.status, await draft.text()).toBe(201);
      expect((await get('/draft-only')).status).toBe(404);
    });

    test('lists the published pages to an anonymous reader and never a draft', async () => {
      const list = async (query: string) =>
        (await (await get(`/api/pages?${query}`)).json()) as { docs: { slug: string; _status?: string }[]; totalDocs: number };

      const everything = await list('limit=100&depth=0');
      expect(everything.docs.length).toBeGreaterThan(0);
      expect(everything.docs.every((doc) => doc._status === 'published')).toBe(true);
      expect(everything.docs.some((doc) => doc.slug === 'draft-only')).toBe(false);
      expect((await list('where[slug][equals]=draft-only')).totalDocs).toBe(0);
      expect((await list('draft=true&where[slug][equals]=draft-only')).totalDocs).toBe(0);
    });

    test('moves a page to its new address when the slug changes, and the old one answers 404', async () => {
      const created = await json('/api/pages', { method: 'POST', body: pageBody('Before rename', 'before-rename') });
      expect(created.status, await created.text()).toBe(201);
      expect((await get('/before-rename')).status).toBe(200);
      const id = ((await (await json('/api/pages?where[slug][equals]=before-rename')).json()) as { docs: { id: number }[] }).docs[0]?.id;

      const renamed = await json(`/api/pages/${id}`, { method: 'PATCH', body: JSON.stringify({ slug: 'after-rename', _status: 'published' }) });
      expect(renamed.status, await renamed.text()).toBe(200);

      expect((await get('/before-rename')).status).toBe(404);
      expect((await get('/after-rename')).status).toBe(200);
      expect(await (await get('/sitemap.xml')).text()).toContain('/after-rename</loc>');
    });

    test('stops serving a page that is deleted, and drops it from the sitemap', async () => {
      const id = ((await (await json('/api/pages?where[slug][equals]=after-rename')).json()) as { docs: { id: number }[] }).docs[0]?.id;
      const deleted = await json(`/api/pages/${id}`, { method: 'DELETE' });
      expect(deleted.status, await deleted.text()).toBe(200);

      expect((await get('/after-rename')).status).toBe(404);
      expect(await (await get('/sitemap.xml')).text()).not.toContain('after-rename');
    });

    test('adds a new post to the list of posts and serves it', async () => {
      expect(await (await get('/posts')).text()).not.toContain('E2E post');

      const created = await json('/api/posts', { method: 'POST', body: postBody('E2E post', 'e2e-post') });
      expect(created.status, await created.text()).toBe(201);

      expect(await (await get('/posts')).text()).toContain('E2E post');
      const post = await get('/posts/e2e-post');
      expect(post.status).toBe(200);
      expect(await post.text()).toContain('E2E post body');
    });

    test('previews a draft for a signed-in editor who holds the preview secret, and for nobody else', async () => {
      const authorization = { Authorization: `JWT ${token}` };
      const preview = (secret: string, headers: Record<string, string> = authorization) =>
        get(`/preview?path=/draft-only&previewSecret=${secret}`, { headers });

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

      const exit = await get('/exit-preview');
      expect(exit.status).toBe(302);
      expect(exit.headers.getSetCookie?.().join(';')).toContain('Max-Age=0');
    });

    const upload = (bytes: Uint8Array, name: string) => {
      const form = new FormData();
      form.set('_payload', JSON.stringify({ alt: 'A test image' }));
      form.set('file', new Blob([bytes], { type: 'image/svg+xml' }), name);
      return get('/api/media', { method: 'POST', headers: { Authorization: `JWT ${token}` }, body: form });
    };

    test('uploads an image to R2 and serves it with a cache header', async () => {
      const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
      const small = await upload(svg, 'e2e-small.svg');
      expect(small.status, await small.text()).toBe(201);

      const served = await get('/api/media/file/e2e-small.svg');
      expect(served.status).toBe(200);
      expect(served.headers.get('cache-control')).toContain('max-age=604800');
    });

    test('refuses an upload over the limit before storing it', async () => {
      const before = count(projectDir, 'media');
      const tooLarge = await upload(new Uint8Array(21 * 1024 * 1024), 'e2e-large.svg');
      expect(tooLarge.status).toBe(413);
      expect(count(projectDir, 'media')).toBe(before);
      expect((await get('/api/media/file/e2e-large.svg')).status).toBe(404);
    });

    test('refuses a file over the limit that the Local API receives, which skips the multipart parser', async () => {
      await writeFile(join(webDir, 'scripts/e2e-large-media.ts'), largeMediaScript('\n    overrideAccess: true,'));
      const before = count(projectDir, 'media');
      const result = await run(withFlags('payload', ['run', 'scripts/e2e-large-media.ts']), webDir);
      await rm(join(webDir, 'scripts/e2e-large-media.ts'), { force: true });

      expect(result.stdout, result.stderr).toContain('REFUSED 413');
      expect(count(projectDir, 'media')).toBe(before);
    }, TIMEOUT_COMMAND);

    test('saves and reads an admin preference', async () => {
      const saved = await json('/api/payload-preferences/e2e-key', { method: 'POST', body: JSON.stringify({ value: { open: true } }) });
      expect(saved.status, await saved.text()).toBeLessThan(300);
      const read = await json('/api/payload-preferences/e2e-key');
      expect(((await read.json()) as { value?: { open?: boolean } }).value?.open).toBe(true);
    });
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
