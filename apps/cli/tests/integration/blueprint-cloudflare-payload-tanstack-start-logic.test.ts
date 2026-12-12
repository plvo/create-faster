import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  cleanupTempDir,
  createTempDir,
  elementsOf,
  evaluateGeneratedModule,
  REACT_ELEMENT_STUB,
  readTextFile,
  renderElementTree,
  runCli,
} from './helpers';
import { expectDeletesToKeepAUser } from './payload-users';
import { setIntegrationTimeout } from './timeout';

setIntegrationTimeout();

const REPO_NODE_MODULES = resolve(import.meta.dir, '../../../../node_modules');
const PROJECT = 'payload-tanstack-logic';

interface FakePayload {
  auth: (args: { headers: Headers }) => Promise<{ user: { id: number } | null }>;
  find: (args: Record<string, unknown>) => Promise<{ docs: Record<string, unknown>[] }>;
  findGlobal: (args: unknown) => Promise<Record<string, unknown>>;
}

interface RequestState {
  cookies: Record<string, string>;
  payload: FakePayload;
}

/** The state the stand-ins of the generated modules read; the modules under test run in this process. */
const state = globalThis as typeof globalThis & { __request: RequestState };

const STUBS: Record<string, string> = {
  // createServerFn(options).validator(check).handler(run): the function a route calls with { data }.
  'start-functions': `
export const createServerFn = () => {
  const chain = { validator: () => chain, handler: (run) => (input) => run({ data: input?.data }) };
  return chain;
};`,
  // createFileRoute(path)(options): the options, which hold the handlers.
  'router-route': 'export const createFileRoute = () => (options) => ({ options });',
  'cloudflare-workers': "export const env = { PREVIEW_SECRET: 'the-secret' };",
  'start-server': `
export const getCookie = (name) => globalThis.__request.cookies[name];
export const getRequest = () => ({ headers: new Headers() });`,
  'payload-client': 'export const getPayloadClient = async () => globalThis.__request.payload;',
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

  describe('what a visitor reads', () => {
    interface Content {
      getLayout: () => Promise<{ draft: boolean }>;
      getPage: (input: { data: string }) => Promise<{ doc: Record<string, unknown> | null; draft: boolean }>;
    }
    let content: Content;
    let finds: Record<string, unknown>[];
    let authCalls: number;
    let signedIn: { id: number } | null;

    beforeAll(async () => {
      content = await load<Content>('src/lib/content.functions.ts', {
        '@/lib/draft-cookie': await path('src/lib/draft-cookie.ts'),
        '@/lib/payload': await stub('payload-client'),
        '@tanstack/react-start': await stub('start-functions'),
        '@tanstack/react-start/server': await stub('start-server'),
      });
    });

    beforeEach(() => {
      finds = [];
      authCalls = 0;
      signedIn = null;
      state.__request = {
        cookies: {},
        payload: {
          auth: async () => {
            authCalls += 1;
            return { user: signedIn };
          },
          find: async (args) => {
            finds.push(args);
            return { docs: [{ slug: 'about', title: args.draft ? 'About, draft' : 'About' }] };
          },
          findGlobal: async () => ({}),
        },
      };
    });

    test('a signed-in editor who asked for the drafts reads the draft, with their own access', async () => {
      state.__request.cookies = { 'site-draft': '1' };
      signedIn = { id: 7 };

      const page = await content.getPage({ data: 'about' });

      expect(page).toMatchObject({ draft: true, doc: { title: 'About, draft' } });
      expect(finds[0]).toMatchObject({ collection: 'pages', draft: true, overrideAccess: false, user: { id: 7 } });
    });

    test('a signed-in editor without the cookie reads the published version, and is not even asked who they are', async () => {
      signedIn = { id: 7 };

      const page = await content.getPage({ data: 'about' });

      expect(page).toMatchObject({ draft: false, doc: { title: 'About' } });
      expect(finds[0]).toMatchObject({ draft: false, overrideAccess: false, user: null });
      expect(authCalls).toBe(0);
    });

    test('a forged cookie without a signed-in user reads the published version', async () => {
      state.__request.cookies = { 'site-draft': '1' };

      const page = await content.getPage({ data: 'about' });

      expect(page).toMatchObject({ draft: false, doc: { title: 'About' } });
      expect(finds[0]).toMatchObject({ draft: false, overrideAccess: false, user: null });
      expect(authCalls).toBe(1);
    });

    test('any other value of the cookie is no request for the drafts', async () => {
      state.__request.cookies = { 'site-draft': 'true' };
      signedIn = { id: 7 };

      expect(await content.getPage({ data: 'about' })).toMatchObject({ draft: false });
      expect(authCalls).toBe(0);
    });

    test('the layout shows the draft banner to the editor who asked for the drafts, and to no one else', async () => {
      expect(await content.getLayout()).toMatchObject({ draft: false });

      state.__request.cookies = { 'site-draft': '1' };
      expect(await content.getLayout()).toMatchObject({ draft: false });

      signedIn = { id: 7 };
      expect(await content.getLayout()).toMatchObject({ draft: true });
    });
  });

  describe('the heading of a page', () => {
    type Layout = { blockType: string }[];
    let pageView: (props: { draft: boolean; page: { title: string; layout: Layout } }) => unknown;

    beforeAll(async () => {
      const reactStub = join(tempDir, 'stubs', 'react-elements.mjs');
      await Bun.write(reactStub, REACT_ELEMENT_STUB);
      // RenderBlocks and LivePreviewListener render nothing here: the hero block, which holds the h1, is not under test.
      const components = join(tempDir, 'stubs', 'page-components.mjs');
      await Bun.write(components, 'export const RenderBlocks = () => null; export const LivePreviewListener = () => null;');
      const directory = join(tempDir, 'page-view');
      await mkdir(directory, { recursive: true });
      ({ PageView: pageView } = await evaluateGeneratedModule<{ PageView: typeof pageView }>(
        await readTextFile(web('src/components/page-view.tsx')),
        join(directory, 'module.mjs'),
        { '@/components/live-preview-listener': components, '@/components/render-blocks': components, react: reactStub },
        'tsx',
      ));
    });

    const headingsOf = async (layout: Layout) =>
      elementsOf(await renderElementTree(pageView({ draft: false, page: { title: 'About us', layout } })))
        .filter((element) => element.tag === 'h1')
        .map((element) => ({ className: element.props.className, text: element.children }));

    test('is the title of the page, visible to screen readers only, when no block is a hero', async () => {
      for (const blockType of ['richText', 'callToAction', 'mediaBlock']) {
        expect(await headingsOf([{ blockType }]), blockType).toEqual([{ className: 'sr-only', text: ['About us'] }]);
      }
      expect(await headingsOf([])).toEqual([{ className: 'sr-only', text: ['About us'] }]);
    });

    test('is left to the hero block, wherever it stands, so the page has one h1', async () => {
      expect(await headingsOf([{ blockType: 'hero' }, { blockType: 'richText' }])).toEqual([]);
      expect(await headingsOf([{ blockType: 'richText' }, { blockType: 'hero' }])).toEqual([]);
    });
  });

  describe('the layout of the public site', () => {
    test('keeps the header and the footer for a while, so a navigation inside the site does not read them again', async () => {
      // The components, the server function and the stylesheet URLs of the layout: the test reads its route options only.
      const empty = join(tempDir, 'stubs', 'layout-imports.mjs');
      await Bun.write(empty, 'export const DraftBanner = null, Footer = null, Header = null, NotFound = null, getLayout = null; export default "";');
      const reactStub = join(tempDir, 'stubs', 'react.mjs');
      await Bun.write(reactStub, REACT_ELEMENT_STUB);
      const stubs = Object.fromEntries(
        [
          '@/components/draft-banner',
          '@/components/footer',
          '@/components/header',
          '@/components/not-found',
          '@/lib/content.functions',
          '../styles.css?url',
          '../styles/rich-text.css?url',
        ].map((specifier) => [specifier, empty]),
      );
      const routerStub = join(tempDir, 'stubs', 'router.mjs');
      await Bun.write(routerStub, 'export const createFileRoute = () => (options) => ({ options }); export const Outlet = () => null;');
      const directory = join(tempDir, 'layout');
      await mkdir(directory, { recursive: true });
      const { Route } = await evaluateGeneratedModule<{ Route: { options: { preloadStaleTime?: number; staleTime?: number } } }>(
        await readTextFile(web('src/routes/_frontend.tsx')),
        join(directory, 'module.mjs'),
        { ...stubs, '@tanstack/react-router': routerStub, react: reactStub },
        'tsx',
      );

      expect(Route.options.staleTime).toBeGreaterThanOrEqual(30_000);
      expect(Route.options.preloadStaleTime).toBe(Route.options.staleTime);
    });
  });

  describe('the previews', () => {
    type Handler = (args: { request: Request }) => Promise<Response> | Response;
    interface RouteModule {
      Route: { options: { server: { handlers: { GET: Handler } } } };
    }
    const SECRET = 'preview-secret-of-the-test';
    let preview: Handler;
    let exitPreview: Handler;

    const imports = async () => ({
      '@/lib/draft-cookie': await path('src/lib/draft-cookie.ts'),
      '@/lib/payload': await stub('payload-client'),
      '@/lib/safe-redirect': await path('src/lib/safe-redirect.ts'),
      '@/lib/same-secret': await path('src/lib/same-secret.ts'),
      '@tanstack/react-router': await stub('router-route'),
    });
    const previewing = (query: string, origin = 'https://example.com') =>
      preview({ request: new Request(`${origin}/preview?${query}`) });

    beforeAll(async () => {
      preview = (await load<RouteModule>('src/routes/preview.ts', await imports())).Route.options.server.handlers.GET;
      exitPreview = (await load<RouteModule>('src/routes/exit-preview.ts', await imports())).Route.options.server.handlers.GET;
    });

    beforeEach(() => {
      process.env.PREVIEW_SECRET = SECRET;
      state.__request = {
        cookies: {},
        payload: { auth: async () => ({ user: { id: 7 } }), find: async () => ({ docs: [] }), findGlobal: async () => ({}) },
      };
    });

    afterAll(() => {
      Reflect.deleteProperty(process.env, 'PREVIEW_SECRET');
    });

    test('turns the drafts on for a signed-in editor who holds the secret, with a cookie the page cannot read', async () => {
      const response = await previewing(`path=/about&previewSecret=${SECRET}`);

      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/about');
      expect(response.headers.get('set-cookie')).toBe('site-draft=1; Path=/; HttpOnly; SameSite=Lax; Secure');
    });

    test('does not mark the cookie Secure on a local http address', async () => {
      const response = await previewing(`path=/&previewSecret=${SECRET}`, 'http://localhost:3000');

      expect(response.headers.get('set-cookie')).toBe('site-draft=1; Path=/; HttpOnly; SameSite=Lax');
    });

    test.each([
      ['no secret', 'path=/about'],
      ['a wrong secret', 'path=/about&previewSecret=guess'],
    ])('refuses %s and sets no cookie', async (_title, query) => {
      const response = await previewing(query);

      expect(response.status).toBe(403);
      expect(response.headers.get('set-cookie')).toBeNull();
    });

    test('refuses everyone when the secret is not configured', async () => {
      Reflect.deleteProperty(process.env, 'PREVIEW_SECRET');

      expect((await previewing('path=/about&previewSecret=')).status).toBe(403);
    });

    test('refuses a visitor who is not signed in, and clears a cookie they hold', async () => {
      state.__request.payload.auth = async () => ({ user: null });

      const response = await previewing(`path=/about&previewSecret=${SECRET}`);

      expect(response.status).toBe(403);
      expect(response.headers.get('set-cookie')).toContain('site-draft=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0');
    });

    test.each([
      ['an address of another site', 'https://evil.example/about'],
      ['a protocol-relative address', '//evil.example/about'],
    ])('lands on no other site: %s', async (_title, path) => {
      const response = await previewing(`path=${encodeURIComponent(path)}&previewSecret=${SECRET}`);

      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
    });

    test('leaving the preview clears the cookie and goes to the home page', async () => {
      const response = await exitPreview({ request: new Request('https://example.com/exit-preview') });

      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/');
      expect(response.headers.get('set-cookie')).toBe('site-draft=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0');
    });
  });

  describe('robots.txt', () => {
    type Handler = (args: { request: Request }) => Response;
    let robots: Handler;

    beforeAll(async () => {
      const { Route } = await load<{ Route: { options: { server: { handlers: { GET: Handler } } } } }>(
        'src/routes/robots[.]txt.ts',
        { '@/lib/app-url': await path('src/lib/app-url.ts'), '@tanstack/react-router': await stub('router-route') },
      );
      robots = Route.options.server.handlers.GET;
    });

    afterAll(() => {
      Reflect.deleteProperty(process.env, 'APP_URL');
    });

    async function robotsFor(appUrl: string, requestHost: string): Promise<string> {
      process.env.APP_URL = appUrl;
      const response = robots({ request: new Request('http://internal/robots.txt', { headers: { host: requestHost } }) });
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      return response.text();
    }

    test('allows the public site, keeps /admin/ and /api/ out and names the sitemap on the production origin', async () => {
      expect(await robotsFor('https://example.com', 'example.com')).toBe(
        'User-agent: *\nAllow: /\nDisallow: /admin/\nDisallow: /api/\n\nSitemap: https://example.com/sitemap.xml\n',
      );
    });

    test('names the sitemap on the origin without the trailing slash of APP_URL', async () => {
      expect(await robotsFor('https://example.com/', 'example.com')).toContain('Sitemap: https://example.com/sitemap.xml\n');
    });

    test.each([
      ['a local run', 'http://localhost:3000', 'localhost:3000'],
      ['a workers.dev address configured as the origin', 'https://site-web.account.workers.dev', 'site-web.account.workers.dev'],
      ['the workers.dev address of a Worker that has a custom domain', 'https://example.com', 'site-web.account.workers.dev'],
      ['a preview URL', 'https://example.com', 'abc123-site-web.account.workers.dev'],
      ['a request with no host header', 'https://example.com', ''],
    ])('disallows everything on %s', async (_title, appUrl, requestHost) => {
      expect(await robotsFor(appUrl, requestHost)).toBe('User-agent: *\nDisallow: /\n');
    });
  });

  describe('the preview link of the admin', () => {
    let previewUrl: (collection: 'pages' | 'posts', slug: unknown) => string | null;

    beforeAll(async () => {
      const paths = await path('src/lib/paths.ts');
      ({ previewUrl } = await load<{ previewUrl: typeof previewUrl }>('src/lib/preview-url.ts', {
        '@/lib/paths': paths,
        'cloudflare:workers': await stub('cloudflare-workers'),
      }));
    });

    test.each([
      ['a page', 'pages', 'about', '/about'],
      ['the page with the slug home, which is the home page', 'pages', 'home', '/'],
      ['a post', 'posts', 'hello-world', '/posts/hello-world'],
      ['a post named home, which is no home page', 'posts', 'home', '/posts/home'],
      ['a slug that needs encoding', 'pages', 'a b&c', '/a%20b%26c'],
    ] as const)('lands on the path of %s', (_title, collection, slug, path) => {
      const url = new URL(previewUrl(collection, slug) ?? '', 'https://example.com');

      expect(url.pathname).toBe('/preview');
      expect(url.searchParams.get('path')).toBe(path);
      expect(url.searchParams.get('previewSecret')).toBe('the-secret');
    });

    test.each([
      ['a document without a slug', undefined],
      ['an empty slug', ''],
      ['a slug that is not a string', 42],
    ])('has no link for %s', (_title, slug) => {
      expect(previewUrl('pages', slug)).toBeNull();
    });
  });

  describe('the admin that ensure-admin creates', () => {
    type Credentials = { email: string; password: string } | { error: string };
    let adminCredentials: (env: Record<string, string | undefined>, envFile: string) => Credentials;

    beforeAll(async () => {
      ({ adminCredentials } = await load<{ adminCredentials: typeof adminCredentials }>('scripts/admin-credentials.ts'));
    });

    const password = randomUUID();
    const shortPassword = 'x'.repeat(3);
    const credentials = { ADMIN_EMAIL: 'a@example.com', ADMIN_PASSWORD: password };

    test('takes the email and password of the environment', () => {
      expect(adminCredentials(credentials, '.env.admin')).toEqual({ email: 'a@example.com', password });
    });

    test.each([
      ['both', {}],
      ['the password', { ADMIN_EMAIL: 'a@example.com' }],
      ['the email', { ADMIN_PASSWORD: password }],
      ['both, empty', { ADMIN_EMAIL: '', ADMIN_PASSWORD: '' }],
    ])('names the file when %s is missing', (_title, env) => {
      expect(adminCredentials(env, '.env.admin')).toEqual({
        error: 'Set ADMIN_EMAIL and ADMIN_PASSWORD in .env.admin (copy .env.admin.example).',
      });
    });

    test('refuses a password under 12 characters against the production database, and only there', () => {
      const remote = { ...credentials, PAYLOAD_CLOUDFLARE_REMOTE: 'true' };

      expect(adminCredentials({ ...remote, ADMIN_PASSWORD: 'x'.repeat(11) }, '.env.admin')).toMatchObject({
        error: expect.stringContaining('at least 12 characters'),
      });
      expect(adminCredentials({ ...remote, ADMIN_PASSWORD: 'x'.repeat(12) }, '.env.admin')).toMatchObject({ email: 'a@example.com' });
      expect(adminCredentials({ ...credentials, ADMIN_PASSWORD: shortPassword }, '.env.admin')).toMatchObject({
        password: shortPassword,
      });
      expect(adminCredentials({ ...credentials, ADMIN_PASSWORD: shortPassword, PAYLOAD_CLOUDFLARE_REMOTE: 'false' }, '.env.admin')).toMatchObject({
        password: shortPassword,
      });
    });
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
