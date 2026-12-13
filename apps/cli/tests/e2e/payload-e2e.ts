import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { META } from '@/__meta__';
import type { MetaBlueprint } from '@/types/meta';
import { type CommandResult, getFreePort, type RunningServer, startServer } from './helpers';

/** What the e2e tests of the two Payload blueprints share: the local state of the generated repository and the cron Worker. */

export const TIMEOUT_INSTALL = 400_000;
export const TIMEOUT_COMMAND = 300_000;
export const TIMEOUT_PREVIEW = 180_000;

export const ADMIN_EMAIL = 'admin@example.com';
export const PREVIEW_SECRET = 'e2e-preview-secret';
export const BACKUP_TOKEN = 'e2e-backup-token';

const STRICT_PNPM_MAJOR = 11;
const FALLBACK_PNPM = ['env', 'pnpm_config_manage_package_manager_versions=false', 'npx', '--yes', 'pnpm@12'];

const PBKDF2_LIMIT_PRELOAD = pathToFileURL(resolve(import.meta.dir, 'pbkdf2-limit.mjs')).href;
/** The Node processes that hash a password run with the limit of Cloudflare. */
export const PBKDF2_LIMIT: Record<string, string> = { NODE_OPTIONS: `--import=${PBKDF2_LIMIT_PRELOAD}` };
const PASSWORD_HASH_PREFIX_OF_100K_ITERATIONS = 'pbkdf2-sha256-100k-v1:';

/** Nothing here talks to an account: a token that no account accepts and no account id, in every command that could reach one. */
export const NO_CLOUDFLARE_ACCOUNT: Record<string, string> = {
  CLOUDFLARE_ACCOUNT_ID: '',
  CLOUDFLARE_API_TOKEN: 'invalid-token-so-that-nothing-reaches-an-account',
};

/** The scripts the README tells to run once, in order, after the install. */
export const firstRunScriptsOf = (blueprint: string): string[] =>
  ((META.blueprints[blueprint as keyof typeof META.blueprints] as MetaBlueprint).firstRun ?? []).flatMap((step) =>
    step.commands.flatMap((command) => ('script' in command ? [command.script] : [])),
  );

/** A `pnpm` on PATH: the installed one from pnpm 11, else `pnpm@12` fetched through npx, as install-scripts.test.ts does. */
export async function pnpmEnvironment(shimDir: string): Promise<Record<string, string>> {
  const installed = Bun.which('pnpm') ? Number.parseInt(Bun.spawnSync(['pnpm', '--version']).stdout.toString().trim(), 10) : 0;
  if (installed >= STRICT_PNPM_MAJOR) return {};
  await mkdir(shimDir, { recursive: true });
  const shim = join(shimDir, 'pnpm');
  await writeFile(shim, `#!/bin/sh\nexec ${FALLBACK_PNPM.join(' ')} "$@"\n`);
  await chmod(shim, 0o755);
  return { PATH: `${shimDir}:${process.env.PATH}` };
}

export function localDatabase(projectDir: string): Database {
  const directory = join(projectDir, '.wrangler/v3/d1/miniflare-D1DatabaseObject');
  const files = Bun.spawnSync(['ls', directory]).stdout.toString().split('\n').filter((file) => file.endsWith('.sqlite'));
  const file = files.find((candidate) => !candidate.startsWith('metadata'));
  if (!file) throw new Error(`no local D1 database under ${directory}`);
  return new Database(join(directory, file), { readonly: true });
}

function adminPasswordHash(projectDir: string): string {
  const database = localDatabase(projectDir);
  try {
    return (database.query('SELECT hash FROM users WHERE email = ?').get(ADMIN_EMAIL) as { hash: string }).hash;
  } finally {
    database.close();
  }
}

export function count(projectDir: string, table: string): number {
  const database = localDatabase(projectDir);
  try {
    return (database.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  } finally {
    database.close();
  }
}

/** The triggers of the local D1 database, which a migration of the project created. */
function triggers(projectDir: string): string[] {
  const database = localDatabase(projectDir);
  try {
    return (database.query("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as { name: string }[]).map(({ name }) => name);
  } finally {
    database.close();
  }
}

/** The keys of each local R2 bucket (one database file each) under the persisted state of the repository. */
export function localBuckets(projectDir: string): Record<string, string[]> {
  const directory = join(projectDir, '.wrangler/v3/r2/miniflare-R2BucketObject');
  const buckets: Record<string, string[]> = {};
  for (const file of Bun.spawnSync(['ls', directory]).stdout.toString().split('\n').filter((name) => name.endsWith('.sqlite'))) {
    const database = new Database(join(directory, file), { readonly: true });
    try {
      if (!database.query("SELECT 1 FROM sqlite_master WHERE name = '_mf_objects'").get()) continue;
      buckets[file] = (database.query('SELECT key FROM _mf_objects').all() as { key: string }[]).map(({ key }) => key);
    } finally {
      database.close();
    }
  }
  return buckets;
}

/** The password of the admin `ensure-admin` creates: the one of `.env.admin`, copied from the example the README names. */
export async function adminPasswordOf(webDir: string): Promise<string> {
  const found = (await readFile(join(webDir, '.env.admin'), 'utf8')).match(/^ADMIN_PASSWORD=(.+)$/m)?.[1];
  if (!found) throw new Error(`no ADMIN_PASSWORD in ${join(webDir, '.env.admin')}`);
  return found;
}

/** Replaces the blank secrets of a copied `.env` the way the first-run steps tell a developer to. */
export async function fillSecrets(file: string, values: Record<string, string>): Promise<void> {
  let content = await readFile(file, 'utf8');
  for (const [name, value] of Object.entries(values)) {
    content = content.replace(new RegExp(`^${name}=.*$`, 'm'), `${name}=${value}`);
  }
  await writeFile(file, content);
}

/** Run by `payload run`: the Local API takes a file without the multipart parser, so only the hook of the collection stops it. */
const largeMediaScript = (accessOptions: string): string => `import { getPayloadClient } from '@/lib/payload';

const payload = await getPayloadClient();
const padding = ' '.repeat(21 * 1024 * 1024);
const data = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><!--' + padding + '--></svg>');
try {
  await payload.create({
    collection: 'media',
    data: { alt: 'Too large' },
    file: { data, mimetype: 'image/svg+xml', name: 'local-api-large.svg', size: data.length },${accessOptions}
  });
  console.log('STORED');
} catch (error) {
  console.log('REFUSED', (error as { status?: number }).status);
}
process.exit(0);
`;

interface CronWorkerContext {
  pm: string;
  projectName: string;
  projectDir: () => string;
  cronDir: () => string;
  env: () => Record<string, string>;
  run: (args: string[], cwd: string, extra?: Record<string, string>) => Promise<CommandResult>;
  requireFirstRun: () => void;
}

/** The cron Worker of the blueprint: its token, its backup of every table to a bucket of its own, its schedule. */
export function describeCronWorker(context: CronWorkerContext): void {
  describe('the cron Worker', () => {
    let cron: RunningServer;
    let cronUrl: string;
    const backupManifests = () =>
      Object.values(localBuckets(context.projectDir()))
        .flat()
        .filter((key) => /^backups\/.+\/manifest\.json$/.test(key));

    beforeAll(async () => {
      context.requireFirstRun();
      const cronPort = await getFreePort();
      const inspectorPort = await getFreePort();
      cron = await startServer([context.pm, 'run', 'dev', '--', '--ip', '127.0.0.1', '--inspector-port', String(inspectorPort)], context.cronDir(), {
        port: cronPort,
        readyTimeout: TIMEOUT_PREVIEW,
        env: { ...context.env(), ...NO_CLOUDFLARE_ACCOUNT, PORT: String(cronPort) },
      });
      cronUrl = `http://127.0.0.1:${cronPort}`;
    }, TIMEOUT_PREVIEW + 30_000);

    afterAll(async () => {
      await cron?.stop();
    });

    test('refuses a backup request without the token or with another', async () => {
      const url = `${cronUrl}/backup/run`;
      expect((await fetch(url, { method: 'POST' })).status).toBe(401);
      expect((await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer another-token' } })).status).toBe(401);
      expect(backupManifests()).toEqual([]);
    });

    test('writes a backup with a manifest to its own bucket when asked, away from the media', async () => {
      const response = await fetch(`${cronUrl}/backup/run`, { method: 'POST', headers: { Authorization: `Bearer ${BACKUP_TOKEN}` } });
      expect(response.status).toBe(200);
      const { prefix, tables } = (await response.json()) as { prefix: string; tables: number };
      expect(tables).toBeGreaterThan(10);

      const buckets = Object.values(localBuckets(context.projectDir()));
      const withBackups = buckets.filter((keys) => keys.some((key) => key.startsWith('backups/')));
      expect(withBackups).toHaveLength(1);
      expect(withBackups[0]?.every((key) => key.startsWith('backups/'))).toBe(true);

      const manifest = await context.run(
        ['sh', '-c', `${context.pm === 'bun' ? 'bunx' : 'npx'} wrangler r2 object get ${context.projectName}-backups/${prefix}manifest.json --local --persist-to ../../.wrangler --pipe`],
        context.cronDir(),
        NO_CLOUDFLARE_ACCOUNT,
      );
      expect(manifest.exitCode, manifest.stderr).toBe(0);
      const parsed = JSON.parse(manifest.stdout.slice(manifest.stdout.indexOf('{'))) as { tables: { name: string; rows: number }[] };
      const pages = parsed.tables.find((table) => table.name === 'pages');
      expect(pages?.rows).toBeGreaterThanOrEqual(2);
      expect(parsed.tables.some((table) => table.name.startsWith('_cf_') || table.name.startsWith('sqlite_'))).toBe(false);
    });

    test('runs the backup when the schedule fires', async () => {
      const before = backupManifests().length;
      expect(before).toBeGreaterThan(0);
      // A backup is named after the second it starts: wait for the next one, or the scheduled run would rewrite the last.
      await Bun.sleep(1100);

      const fired = await fetch(`${cronUrl}/cdn-cgi/local/explorer/api/local/scheduled?worker=${context.projectName}-cron`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cron: '0 3 * * *' }),
      });
      expect(fired.status, await fired.text()).toBeLessThan(300);

      const deadline = Date.now() + 30_000;
      while (backupManifests().length === before && Date.now() < deadline) await Bun.sleep(500);
      expect(backupManifests()).toHaveLength(before + 1);
    }, TIMEOUT_PREVIEW);
  });
}

/** Requests to the production build, and the token of the editor who signs in. */
export function productionApi(origin: () => string) {
  let token = '';
  const get = (path: string, init?: RequestInit) => fetch(new URL(path, origin()), { redirect: 'manual', ...init });
  const json = (path: string, init: RequestInit = {}) =>
    get(path, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `JWT ${token}` } : {}), ...init.headers },
    });
  return { get, json, token: () => token, signIn: (value: string) => void (token = value) };
}

type ProductionApi = ReturnType<typeof productionApi>;

interface ApiContext {
  projectDir: () => string;
  webDir: () => string;
}

const pageBody = (title: string, slug: string, status = 'published') =>
  JSON.stringify({ title, slug, _status: status, layout: [{ blockType: 'callToAction', heading: `${title} heading`, label: 'Go', href: '/' }] });

const textNode = (text: string) => ({ type: 'text', text, version: 1, detail: 0, format: 0, mode: 'normal', style: '' });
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
          { type: 'paragraph', format: '', indent: 0, version: 1, direction: 'ltr', children: [textNode(`${title} body`)] },
        ],
      },
    },
  });

const idOf = async (response: Response) => ((await response.json()) as { docs: { id: number }[] }).docs[0]?.id;

/** What anyone, then the signed-in editor, can do to the content of the site through the REST API of the production build. */
export function describeEditorApi(context: ApiContext, { get, json, signIn }: ProductionApi): void {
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
    expect(count(context.projectDir(), 'users')).toBe(1);
  });

  test('refuses an anonymous request to read the users or to create a page', async () => {
    await expectRefused(await get('/api/users'));
    await expectRefused(await get('/api/users/1'));
    await expectRefused(await anonymousJson('/api/pages', { title: 'Anonymous page', _status: 'published' }));
    expect(count(context.projectDir(), 'pages')).toBe(2);
  });

  test('refuses an anonymous upload and stores nothing', async () => {
    const form = new FormData();
    form.set('_payload', JSON.stringify({ alt: 'Anonymous' }));
    form.set('file', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/svg+xml' }), 'anonymous.svg');
    const before = count(context.projectDir(), 'media');

    await expectRefused(await get('/api/media', { method: 'POST', body: form }));
    expect(count(context.projectDir(), 'media')).toBe(before);
    expect((await get('/api/media/file/anonymous.svg')).status).toBe(404);
  });

  test('signs in with the seeded admin, whose password is stored with the iteration count Cloudflare accepts', async () => {
    expect(adminPasswordHash(context.projectDir()).startsWith(PASSWORD_HASH_PREFIX_OF_100K_ITERATIONS)).toBe(true);
    const response = await json('/api/users/login', {
      method: 'POST',
      body: JSON.stringify({ email: ADMIN_EMAIL, password: await adminPasswordOf(context.webDir()) }),
    });
    const body = (await response.json()) as { token?: string };
    expect(response.status, JSON.stringify(body)).toBe(200);
    signIn(body.token ?? '');
    expect(body.token ?? '').not.toBe('');
  });

  test('shows a change published through the REST API on the next request, without a rebuild', async () => {
    const title = `About edited ${Date.now()}`;
    const patch = await json('/api/pages/2', { method: 'PATCH', body: JSON.stringify({ meta: { title }, _status: 'published' }) });
    expect(patch.status, await patch.text()).toBe(200);

    expect(await (await get('/about')).text()).toContain(`${title} | `);
  });

  test('shows a changed alt text on the pages and the list that embed the image', async () => {
    await get('/posts/hello-world');
    await get('/posts');
    const id = await idOf(await json('/api/media?where[filename][equals]=sample-cover.svg&limit=1'));
    expect(id, 'the seeded cover').toBeDefined();
    const alt = `Cover edited ${Date.now()}`;
    const patch = await json(`/api/media/${id}`, { method: 'PATCH', body: JSON.stringify({ alt }) });
    expect(patch.status, await patch.text()).toBe(200);

    expect(await (await get('/posts/hello-world')).text()).toContain(`alt="${alt}"`);
    expect(await (await get('/posts')).text()).toContain(`alt="${alt}"`);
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
    const id = await idOf(await json('/api/pages?where[slug][equals]=before-rename'));

    const renamed = await json(`/api/pages/${id}`, { method: 'PATCH', body: JSON.stringify({ slug: 'after-rename', _status: 'published' }) });
    expect(renamed.status, await renamed.text()).toBe(200);

    expect((await get('/before-rename')).status).toBe(404);
    expect((await get('/after-rename')).status).toBe(200);
    expect(await (await get('/sitemap.xml')).text()).toContain('/after-rename</loc>');
  });

  test('stops serving a page that is deleted, and drops it from the sitemap', async () => {
    const id = await idOf(await json('/api/pages?where[slug][equals]=after-rename'));
    const deleted = await json(`/api/pages/${id}`, { method: 'DELETE' });
    expect(deleted.status, await deleted.text()).toBe(200);

    expect((await get('/after-rename')).status).toBe(404);
    expect(await (await get('/sitemap.xml')).text()).not.toContain('after-rename');
  });

  test('keeps the last user, and tells a caller nothing about the users a delete would remove', async () => {
    const adminId = await idOf(await json(`/api/users?where[email][equals]=${ADMIN_EMAIL}`));
    const everyUser = '/api/users?where[id][exists]=true';
    expect((await json(`/api/users/${adminId}`, { method: 'DELETE' })).status).toBe(403);
    expect((await json(everyUser, { method: 'DELETE' })).status).toBe(403);
    expect(count(context.projectDir(), 'users')).toBe(1);
    expect(triggers(context.projectDir())).toEqual(['users_keep_a_user']);

    const password = randomUUID();
    const second = await json('/api/users', { method: 'POST', body: JSON.stringify({ email: 'second@example.com', password }) });
    expect(second.status, await second.text()).toBe(201);
    expect((await json(everyUser, { method: 'DELETE' })).status).toBe(403);
    expect(count(context.projectDir(), 'users')).toBe(2);

    // The where matches both users when `hash` exists, and the second one alone when it does not.
    const onHash = (exists: boolean) =>
      `/api/users?where[or][0][hash][exists]=${exists}&where[or][1][email][equals]=second@example.com`;
    const asVisitor = await Promise.all([true, false].map((exists) => get(onHash(exists), { method: 'DELETE' })));
    expect(asVisitor.map((response) => response.status)).toEqual([403, 403]);
    expect(await asVisitor[0]?.text()).toBe(await asVisitor[1]?.text());
    const asEditor = await Promise.all([true, false].map((exists) => json(onHash(exists), { method: 'DELETE' })));
    expect(asEditor.map((response) => response.status)).toEqual([400, 400]);
    expect(await asEditor[0]?.text()).toBe(await asEditor[1]?.text());
    expect(count(context.projectDir(), 'users')).toBe(2);

    const secondId = await idOf(await json('/api/users?where[email][equals]=second@example.com'));
    const removed = await json(`/api/users/${secondId}`, { method: 'DELETE' });
    expect(removed.status, await removed.text()).toBe(200);
    expect(count(context.projectDir(), 'users')).toBe(1);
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
}

interface UploadContext extends ApiContext {
  /** Runs the script `payload run scripts/<name>` of the web app. */
  runPayloadScript: (script: string) => Promise<CommandResult>;
  /** What the Local API of the blueprint needs on top of the file to accept the call (access options of Payload 4). */
  largeMediaAccessOptions: string;
}

/** Uploads to R2: the cache header, the limit of the multipart parser and the one of the Local API, which skips it. */
export function describeUploads(context: UploadContext, { get, json, token }: ProductionApi): void {
  const upload = (bytes: Uint8Array, name: string) => {
    const form = new FormData();
    form.set('_payload', JSON.stringify({ alt: 'A test image' }));
    form.set('file', new Blob([bytes], { type: 'image/svg+xml' }), name);
    return get('/api/media', { method: 'POST', headers: { Authorization: `JWT ${token()}` }, body: form });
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
    const before = count(context.projectDir(), 'media');
    const tooLarge = await upload(new Uint8Array(21 * 1024 * 1024), 'e2e-large.svg');
    expect(tooLarge.status).toBe(413);
    expect(count(context.projectDir(), 'media')).toBe(before);
    expect((await get('/api/media/file/e2e-large.svg')).status).toBe(404);
  });

  test('refuses a file over the limit that the Local API receives, which skips the multipart parser', async () => {
    const script = join(context.webDir(), 'scripts/e2e-large-media.ts');
    await writeFile(script, largeMediaScript(context.largeMediaAccessOptions));
    const before = count(context.projectDir(), 'media');
    const result = await context.runPayloadScript('scripts/e2e-large-media.ts');
    await rm(script, { force: true });

    expect(result.stdout, result.stderr).toContain('REFUSED 413');
    expect(count(context.projectDir(), 'media')).toBe(before);
  }, TIMEOUT_COMMAND);

  test('saves and reads an admin preference', async () => {
    const saved = await json('/api/payload-preferences/e2e-key', { method: 'POST', body: JSON.stringify({ value: { open: true } }) });
    expect(saved.status, await saved.text()).toBeLessThan(300);
    const read = await json('/api/payload-preferences/e2e-key');
    expect(((await read.json()) as { value?: { open?: boolean } }).value?.open).toBe(true);
  });
}
