import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { generatedModules } from './generated-modules';
import { elementsOf, evaluateGeneratedModule, REACT_ELEMENT_STUB, readTextFile, renderElementTree } from './helpers';
import { describeDatabaseKeepsAUser, describeUsersKeepAUser } from './payload-users';
import { setIntegrationTimeout } from './timeout';

setIntegrationTimeout();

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
};

describe('cloudflare-payload-tanstack-start generated logic', () => {
  const modules = generatedModules({
    blueprint: 'cloudflare-payload-tanstack-start',
    project: 'payload-tanstack-logic',
    stubs: STUBS,
  });
  const { load, path, stub, tempDir, web } = modules;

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
    interface Block {
      blockType: string;
      content?: unknown;
      heading?: string;
      id: string;
    }
    let pageView: (props: { draft: boolean; page: { title: string; layout: Block[] } }) => unknown;
    let richText: (props: { data: unknown }) => unknown;

    beforeAll(async () => {
      const reactStub = join(tempDir(), 'stubs', 'react-elements.mjs');
      await Bun.write(reactStub, REACT_ELEMENT_STUB);
      // What the blocks embed renders nothing, except the rich text, which renders the headings of its content.
      const nothing = join(tempDir(), 'stubs', 'page-components.mjs');
      await Bun.write(
        nothing,
        `export const LivePreviewListener = () => null, Media = () => null, Button = () => null, pathOf = () => '/';
export const RichText = ({ data }) => data;`,
      );
      const imports = { react: reactStub };
      const renderBlocks = join(tempDir(), 'render-blocks.mjs');
      await evaluateGeneratedModule(
        await readTextFile(web('src/components/render-blocks.tsx')),
        renderBlocks,
        { ...imports, '@/components/media': nothing, '@/components/rich-text': nothing, '@repo/ui/components/ui/button': nothing },
        'tsx',
      );
      ({ PageView: pageView } = await evaluateGeneratedModule<{ PageView: typeof pageView }>(
        await readTextFile(web('src/components/page-view.tsx')),
        join(tempDir(), 'page-view.mjs'),
        { ...imports, '@/components/live-preview-listener': nothing, '@/components/render-blocks': renderBlocks },
        'tsx',
      ));

      // The converters of the rich text get the default ones of Payload, and the stand-in of the rich text renders what they make.
      const lexical = join(tempDir(), 'stubs', 'lexical-react.mjs');
      await Bun.write(
        lexical,
        `export const LinkJSXConverter = () => ({});
export const RichText = ({ converters, data }) => converters({ defaultConverters: {} }).heading({ node: data, nodesToJSX: ({ nodes }) => nodes });`,
      );
      ({ RichText: richText } = await evaluateGeneratedModule<{ RichText: typeof richText }>(
        await readTextFile(web('src/components/rich-text.tsx')),
        join(tempDir(), 'rich-text.mjs'),
        { ...imports, '@/lib/paths': nothing, '@payloadcms/richtext-lexical/react': lexical },
        'tsx',
      ));
    });

    const headings = async (layout: Block[], tag = 'h1') =>
      elementsOf(await renderElementTree(pageView({ draft: false, page: { title: 'About us', layout } })))
        .filter((element) => element.tag === tag)
        .map((element) => ({ className: element.props.className, text: element.children }));
    const hero = (id: string, heading: string): Block => ({ blockType: 'hero', heading, id });
    const other = (blockType: string): Block => ({ blockType, id: blockType });

    test('is the title of the page, visible to screen readers only, when no block is a hero', async () => {
      for (const blockType of ['richText', 'callToAction', 'mediaBlock']) {
        expect(await headings([other(blockType)]), blockType).toEqual([{ className: 'sr-only', text: ['About us'] }]);
      }
      expect(await headings([])).toEqual([{ className: 'sr-only', text: ['About us'] }]);
    });

    test('is the heading of the first hero, wherever it stands, and the title is not repeated', async () => {
      for (const layout of [[hero('a', 'Welcome'), other('richText')], [other('richText'), hero('a', 'Welcome')]]) {
        expect(await headings(layout)).toEqual([{ className: expect.stringContaining('text-4xl'), text: ['Welcome'] }]);
      }
    });

    test('is left to the first hero: the next ones are h2, so the page has one h1', async () => {
      const layout = [other('richText'), hero('a', 'Welcome'), hero('b', 'Again')];

      expect(await headings(layout)).toHaveLength(1);
      expect(await headings(layout, 'h2')).toMatchObject([{ text: ['Again'] }]);
    });

    test('is never made by the content of a page: a heading of level 1 of a rich text is an h2', async () => {
      const content = (tag: string) => ({ children: ['Title'], tag });
      const rendered = async (tag: string) =>
        elementsOf(await renderElementTree(richText({ data: content(tag) }))).filter((element) => /^h[1-6]$/.test(element.tag));

      expect(await rendered('h1')).toMatchObject([{ tag: 'h2', children: ['Title'] }]);
      expect(await rendered('h3')).toMatchObject([{ tag: 'h3', children: ['Title'] }]);
    });
  });

  describe('the 404 page', () => {
    test('is a centred section with one h1 that names the error, with no box around it', async () => {
      const reactStub = join(tempDir(), 'stubs', 'react-not-found.mjs');
      await Bun.write(reactStub, REACT_ELEMENT_STUB);
      const router = join(tempDir(), 'stubs', 'router-link.mjs');
      await Bun.write(router, 'export const Link = ({ children }) => children;');
      const { NotFound } = await evaluateGeneratedModule<{ NotFound: () => unknown }>(
        await readTextFile(web('src/components/not-found.tsx')),
        join(tempDir(), 'not-found.mjs'),
        { '@tanstack/react-router': router, react: reactStub },
        'tsx',
      );

      const elements = elementsOf(await renderElementTree(NotFound()));

      expect(elements.filter((element) => element.tag === 'h1')).toMatchObject([
        { props: { className: 'text-2xl font-semibold' }, children: ['404 - Page not found'] },
      ]);
      expect(elements.filter((element) => /^h[2-6]$/.test(element.tag))).toEqual([]);
      expect(elements.some((element) => String(element.props.className).includes('bg-card'))).toBe(false);
    });
  });

  describe('the layout of the public site', () => {
    test('keeps the header and the footer for a while, so a navigation inside the site does not read them again', async () => {
      // The components, the server function and the stylesheet URLs of the layout: the test reads its route options only.
      const empty = join(tempDir(), 'stubs', 'layout-imports.mjs');
      await Bun.write(empty, 'export const DraftBanner = null, Footer = null, Header = null, NotFound = null, getLayout = null; export default "";');
      const reactStub = join(tempDir(), 'stubs', 'react.mjs');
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
      const routerStub = join(tempDir(), 'stubs', 'router.mjs');
      await Bun.write(routerStub, 'export const createFileRoute = () => (options) => ({ options }); export const Outlet = () => null;');
      const directory = join(tempDir(), 'layout');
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
        { '@/lib/app-origin': await path('src/lib/app-origin.ts'), '@tanstack/react-router': await stub('router-route') },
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
    describeUsersKeepAUser(modules);
    describeDatabaseKeepsAUser(modules, 'src/migrations/20261212_130000_keep_a_user.ts');
  });
});
