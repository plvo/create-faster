import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { basename, join } from 'node:path';
import { META } from '../../src/__meta__';
import { cleanupTempDir, createTempDir, expectInOrder, fileExists, filesUnder, readJsonFile, readTextFile, runCli } from './helpers';
import { migrationFiles } from './payload-migrations';
import { setIntegrationTimeout } from './timeout';

setIntegrationTimeout();

const BLUEPRINT = 'cloudflare-payload-tanstack-start';
const PROJECT = 'payload-site';

// A migration writes its SQL in a template literal, so a backtick of the SQL is escaped.
const BACKTICK_ESCAPED = '\\`';

interface PackageJsonShape {
  type?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface WranglerShape {
  name?: string;
  main?: string;
  compatibility_date?: string;
  compatibility_flags?: string[];
  d1_databases?: { binding: string; remote?: boolean; migrations_dir?: string }[];
  r2_buckets?: { binding: string; bucket_name: string; remote?: boolean }[];
  triggers?: { crons?: string[] };
}

describe(`Blueprint generation - ${BLUEPRINT}`, () => {
  let tempDir: string;
  let projectPath: string;

  const web = (path: string) => join(projectPath, 'apps/web', path);
  const cron = (path: string) => join(projectPath, 'apps/cron', path);

  beforeAll(async () => {
    tempDir = await createTempDir();
    projectPath = join(tempDir, PROJECT);
    const result = await runCli([PROJECT, '--blueprint', BLUEPRINT, '--no-git', '--no-install', '--pm', 'bun'], tempDir);
    expect(result.exitCode, result.stderr).toBe(0);
  });

  afterAll(async () => {
    await cleanupTempDir(tempDir);
  });

  describe('the META entry', () => {
    test('is a standalone blueprint in the CMS category that says it is a beta, experimental and not for production', () => {
      const blueprint = META.blueprints[BLUEPRINT];
      if (!blueprint) throw new Error(`${BLUEPRINT} is not in META`);
      expect(blueprint.category).toBe('CMS');
      expect('extends' in blueprint).toBe(false);
      for (const text of [blueprint.label, blueprint.hint]) {
        expect(text.toLowerCase()).toContain('beta');
        expect(text.toLowerCase()).toContain('experimental');
      }
      expect(blueprint.hint.toLowerCase()).toContain('not ready for production');
    });
  });

  describe('files', () => {
    test('generates the Payload admin, its API, the routes of the app and the Worker configuration', async () => {
      const expected = [
        'src/payload.config.ts',
        'src/routes/__root.tsx',
        'src/routes/_payload.tsx',
        'src/routes/_payload/admin.index.tsx',
        'src/routes/_payload/admin.$.tsx',
        'src/routes/_payload/api.$.ts',
        'src/routes/_payload/server.functions.ts',
        'src/routes/_payload/importMap.js',
        'src/routes/_payload/custom.css',
        'src/collections/Users.ts',
        'src/collections/Media.ts',
        'src/router.tsx',
        'vite.config.ts',
        'tsr.config.json',
        'tsconfig.json',
        'wrangler.jsonc',
      ];
      for (const path of expected) expect(await fileExists(web(path)), path).toBe(true);
      expect(await fileExists(cron('src/index.ts'))).toBe(true);
    });

    test('replaces the stack index route and server entry: the site and the Worker entry are the blueprint own', async () => {
      expect(await fileExists(web('src/routes/index.tsx'))).toBe(false);
      expect(await fileExists(web('src/server.ts'))).toBe(false);
    });

    test('has no ORM package and no Drizzle file: Payload owns the schema', async () => {
      expect(await fileExists(join(projectPath, 'packages/db'))).toBe(false);
      const files = await filesUnder(projectPath, ['node_modules']);
      expect(files.filter((file) => /drizzle/i.test(file))).toEqual([]);
    });
  });

  describe('package.json of web', () => {
    let pkg: PackageJsonShape;
    let dependencies: Record<string, string>;

    beforeAll(async () => {
      pkg = await readJsonFile<PackageJsonShape>(web('package.json'));
      dependencies = { ...pkg.dependencies, ...pkg.devDependencies };
    });

    test('pins payload and every @payloadcms package to the one exact beta', () => {
      const payloadPackages = Object.entries(dependencies).filter(
        ([name]) => name === 'payload' || name.startsWith('@payloadcms/'),
      );
      expect(payloadPackages.map(([name]) => name).sort()).toEqual([
        '@payloadcms/db-d1-sqlite',
        '@payloadcms/live-preview-react',
        '@payloadcms/plugin-seo',
        '@payloadcms/richtext-lexical',
        '@payloadcms/storage-r2',
        '@payloadcms/tanstack-start',
        '@payloadcms/ui',
        'payload',
      ]);
      expect(new Set(payloadPackages.map(([, version]) => version))).toEqual(new Set(['4.0.0-beta.14']));
    });

    test('pins the set of versions Payload tested its template with', () => {
      expect(dependencies).toMatchObject({
        '@tanstack/react-start': '1.169.2',
        '@tanstack/react-router': '1.170.44',
        // The range of the stack reaches 1.167.5, which peers on react-router ^1.171.0 and makes `npm install` fail with ERESOLVE.
        '@tanstack/react-router-devtools': '1.167.2',
        '@vitejs/plugin-rsc': '^0.5.38',
        '@cloudflare/vite-plugin': '~1.70.2',
        wrangler: '~4.168.0',
        react: '19.3.1',
        'react-dom': '19.3.1',
        graphql: '^16.8.1',
      });
    });

    test('installs no sharp: no image library runs on workerd', () => {
      expect(dependencies).not.toHaveProperty('sharp');
    });

    test('defines the Payload, migration, first-admin and seed scripts, and the root forwards them', async () => {
      for (const script of [
        'payload',
        'generate:types',
        'generate:importmap',
        'migrate',
        'migrate:create',
        'ensure-admin',
        'db:seed',
        'db:migrate:remote',
        'ensure-admin:remote',
      ]) {
        expect(pkg.scripts, script).toHaveProperty([script]);
      }
      const root = await readJsonFile<PackageJsonShape>(join(projectPath, 'package.json'));
      expect(root.scripts?.['db:seed']).toContain('cd apps/web');
    });

    test('is an ES module and builds through the Payload CLI', () => {
      expect(pkg.type).toBe('module');
      expect(pkg.scripts?.build).toMatch(/\bpayload build\b/);
    });
  });

  describe('wrangler.jsonc', () => {
    test('web serves the TanStack Start entry with the flags and the compatibility date Payload needs', async () => {
      const config = Bun.JSONC.parse(await readTextFile(web('wrangler.jsonc'))) as WranglerShape;
      expect(config.name).toBe(`${PROJECT}-web`);
      expect(config.main).toBe('@tanstack/react-start/server-entry');
      // 2026-11-17 turns on the module registry that defines import.meta.url in a deployed Worker.
      expect((config.compatibility_date ?? '') >= '2026-11-17').toBe(true);
      expect(config.compatibility_flags).toEqual(
        expect.arrayContaining(['nodejs_compat', 'global_fetch_strictly_public', 'disable_nodejs_console_module']),
      );
    });

    test('web binds D1 as DB and R2 as STORAGE, both remote only for a CLI run that asks for it', async () => {
      const config = Bun.JSONC.parse(await readTextFile(web('wrangler.jsonc'))) as WranglerShape;
      expect(config.d1_databases?.map((d1) => [d1.binding, d1.remote])).toEqual([['DB', true]]);
      expect(config.d1_databases?.[0]?.migrations_dir).toBeUndefined();
      expect(config.r2_buckets?.map((r2) => [r2.binding, r2.bucket_name, r2.remote])).toEqual([
        ['STORAGE', `${PROJECT}-storage`, true],
      ]);
    });
  });

  describe('vite.config.ts', () => {
    let source: string;

    beforeAll(async () => {
      source = await readTextFile(web('vite.config.ts'));
    });

    test('wraps the config with withPayload and runs the server and its RSC environment in workerd', () => {
      expect(source).toContain('withPayload(');
      expect(source).toContain("viteEnvironment: { name: 'ssr', childEnvironments: ['rsc'] }");
      expect(source).toContain('rsc(pluginOptions.rsc)');
    });

    test('keeps vite dev on the local D1 and R2, whatever the bindings say', () => {
      expect(source).toContain('remoteBindings: false');
    });

    test('keeps the routes in src/routes, where the stack puts them', () => {
      expect(source).toContain("routesDirectory: 'routes'");
    });
  });

  describe('the content model', () => {
    const collection = (name: string) => readTextFile(web(`src/collections/${name}.ts`));

    test('pages and posts have drafts, autosave and at most 50 versions per document', async () => {
      for (const name of ['Pages', 'Posts']) {
        const source = await collection(name);
        expect(source, name).toMatch(/versions:\s*\{[^}]*drafts:\s*\{\s*autosave:/s);
        expect(source, name).toMatch(/maxPerDoc:\s*50/);
      }
    });

    test('every other collection and the global say they have no versions: Payload 4 versions everything by default', async () => {
      for (const name of ['Users', 'Media']) expect(await collection(name), name).toMatch(/versions:\s*false/);
      expect(await readTextFile(web('src/globals/SiteSettings.ts'))).toMatch(/versions:\s*false/);
    });

    test('uses the slug field of Payload 4, which replaced slugField()', async () => {
      for (const name of ['Pages', 'Posts']) {
        const source = await collection(name);
        expect(source, name).toMatch(/type:\s*'slug'/);
        expect(source, name).not.toContain('slugField');
      }
    });

    test('drafts are readable by a signed-in user only', async () => {
      expect(await readTextFile(web('src/access/index.ts'))).toContain("_status: { equals: 'published' }");
      for (const name of ['Pages', 'Posts']) expect(await collection(name), name).toContain('read: authenticatedOrPublished');
    });

    test('the SEO plugin adds the SEO tab to pages and posts', async () => {
      const source = await readTextFile(web('src/payload.config.ts'));
      expect(source).toMatch(/seoPlugin\(\{[^}]*collections:\s*\['pages', 'posts'\]/s);
    });
  });

  describe('migrations', () => {
    let migrations: string[];

    beforeAll(async () => {
      migrations = (await filesUnder(web('src/migrations'))).map((file) => file.slice(web('src/migrations').length + 1));
    });

    test('are committed with their snapshots, so migrate:create writes a delta', async () => {
      const sources = await migrationFiles(web('src/migrations'));
      expect(sources).toHaveLength(2);
      for (const source of sources) expect(migrations).toContain(source.replace(/\.ts$/, '.json'));
    });

    test('the agent notes say that a migration that rebuilds users must create the trigger of the last user again', async () => {
      const notes = await readTextFile(join(projectPath, 'docs/agents/payload.md'));
      expect(notes).toMatch(/users_keep_a_user[^\n]*not in the Drizzle snapshot/);
      expect(notes).toMatch(/migration that rebuilds `users`[^\n]*create the trigger again/);
    });

    test('store array rows as the pinned beta does, with the _uuid column: the migration of the template of Payload predates it and sign-in fails with a 500', async () => {
      const [initial] = migrations.filter((file) => file.endsWith('_initial.ts'));
      const source = await readTextFile(web(`src/migrations/${initial}`));
      expect(source).toMatch(/CREATE TABLE \\`users_sessions\\` \([^;]*\\`_uuid\\` text NOT NULL/s);
    });

    test('create the tables of every collection and of the global', async () => {
      const [initial] = migrations.filter((file) => file.endsWith('_initial.ts'));
      const source = await readTextFile(web(`src/migrations/${initial}`));
      for (const table of ['users', 'media', 'pages', '_pages_v', 'posts', '_posts_v', 'site_settings']) {
        expect(source, table).toContain(`CREATE TABLE ${BACKTICK_ESCAPED}${table}${BACKTICK_ESCAPED}`);
      }
    });

    test('do not depend on the name of the project: a default in the schema would only fit a project of that name', async () => {
      for (const file of migrations) expect(await readTextFile(web(`src/migrations/${file}`)), file).not.toContain(PROJECT);
    });
  });

  describe('the public site', () => {
    test('has a route for the home page, a page, the posts, a post, the previews, the sitemap, robots.txt and a 404', async () => {
      for (const path of [
        'src/routes/_frontend.tsx',
        'src/routes/_frontend/index.tsx',
        'src/routes/_frontend/$slug.tsx',
        'src/routes/_frontend/$.tsx',
        'src/routes/_frontend/posts/index.tsx',
        'src/routes/_frontend/posts/$slug.tsx',
        'src/routes/preview.ts',
        'src/routes/exit-preview.ts',
        'src/routes/sitemap[.]xml.ts',
        'src/routes/robots[.]txt.ts',
        'src/lib/content.functions.ts',
      ]) {
        expect(await fileExists(web(path)), path).toBe(true);
      }
    });

    test('loads the stylesheet of the site in its layout and none in the root, so the reset of Tailwind never reaches the admin', async () => {
      const root = await readTextFile(web('src/routes/__root.tsx'));
      expect(root).toContain('withPayloadRoot');
      expect(root).not.toMatch(/\.css/);
      expect(await readTextFile(web('src/routes/_frontend.tsx'))).toContain("'../styles.css?url'");
    });

    test('answers an admin page with a CSP that lets only its own origin frame it', async () => {
      const layout = await readTextFile(web('src/routes/_payload.tsx'));
      expect(layout).toContain("'Content-Security-Policy': \"frame-ancestors 'self'\"");
    });

    test('sets a quote apart by its indent and its muted italic, with no side stripe', async () => {
      const css = await readTextFile(web('src/styles/rich-text.css'));
      const quote = css.slice(css.indexOf('[data-rich-text] blockquote'));
      expect(quote.slice(0, quote.indexOf('}'))).toContain('font-style: italic');
      expect(css).not.toMatch(/border-(left|right)/);
    });

    test('keeps Payload and its config out of the modules the browser loads', async () => {
      const sources = await Promise.all(
        ['src/lib/payload.ts', 'src/lib/content.functions.ts'].map((file) => readTextFile(web(file))),
      );
      for (const source of sources) {
        expect(source).not.toMatch(/^import [^t].*from '(?:payload|@payloadcms\/[^']+|@\/payload\.config)'/m);
      }
      expect(sources[0]).toContain("import('payload')");
    });

    test('does not import cloudflare:workers from a module a route imports: the browser has no such module', async () => {
      const routes = (await filesUnder(web('src/routes'))).filter((file) => /\.tsx?$/.test(file));
      for (const file of routes) expect(await readTextFile(file), file).not.toContain('cloudflare:workers');
    });
  });

  describe('payload.config.ts', () => {
    let source: string;

    beforeAll(async () => {
      source = await readTextFile(web('src/payload.config.ts'));
    });

    test('registers the R2 storage at the root, as Payload 4 takes it', () => {
      expect(source).toMatch(/^ {2}storage:\s*\[\s*r2Storage\(/m);
      expect(source).not.toMatch(/\bplugins:\s*\[[^\]]*r2Storage\(/s);
    });

    test('hashes passwords with 100,000 PBKDF2 iterations, the most the runtime of Cloudflare accepts', () => {
      expect(source).toMatch(/^ {2}auth:\s*\{\s*passwordHashIterations:\s*100000\s*\}/m);
    });

    test('reads the bindings from cloudflare:workers, which the Payload CLI provides too', () => {
      expect(source).toContain("import { env } from 'cloudflare:workers'");
      expect(source).toMatch(/sqliteD1Adapter\(\{[^}]*binding:\s*env\.DB/s);
    });

    test('tells where the import map is, since the routes are not in the folder Payload looks in', () => {
      expect(source).toContain("importMapFile: path.resolve(dirname, 'routes/_payload/importMap.js')");
    });

    test('never pushes the schema: it only changes through committed migrations', () => {
      expect(source).toMatch(/sqliteD1Adapter\(\{[^}]*push:\s*false/s);
    });
  });

  describe('scripts', () => {
    test('the seed adds what is missing with the access rules off and deletes nothing', async () => {
      const seed = await readTextFile(web('scripts/seed.ts'));
      expect(seed).toContain("from '@/lib/payload'");
      expect(seed).not.toMatch(/\.delete(Many)?\(|collection: '[a-z]+', where: \{\s*id/);
      expect(seed.match(/overrideAccess: true/g)?.length).toBeGreaterThanOrEqual(8);
      expect(seed).toContain("await ensurePage(payload, 'home'");
    });
  });

  describe('the README and the agent notes', () => {
    const pinnedBeta = () => {
      const web = META.blueprints[BLUEPRINT]?.context.apps.find((app) => app.appName === 'web');
      return web?.packageJson?.dependencies?.payload as string;
    };

    test('the README and every agent note say it is a beta, experimental, not ready for production, and name the pinned beta', async () => {
      const notes = (await filesUnder(join(projectPath, 'docs/agents'))).filter((file) => file.endsWith('.md'));
      expect(notes.map((note) => basename(note)).sort()).toEqual(['cloudflare-deploy.md', 'media.md', 'payload.md']);
      for (const document of [join(projectPath, 'README.md'), ...notes]) {
        const text = (await readTextFile(document)).toLowerCase();
        expect(text, document).toContain('beta');
        expect(text, document).toContain('experimental');
        expect(text, document).toContain('not ready for production');
        expect(text, document).toContain(pinnedBeta());
      }
    });

    test('give the bump procedure: the predefined migrations of the release notes, migrate:create, the types and the import map, the whole path', async () => {
      for (const document of ['README.md', 'docs/agents/payload.md']) {
        const text = await readTextFile(join(projectPath, document));
        const procedure = text.slice(text.indexOf('release notes of every beta'));
        expectInOrder(procedure, ['predefined migration', 'migrate:create', 'generate:types', 'generate:importmap', 'sign in']);
      }
    });

    test('state the Node floor of Payload 4 and the Workers Paid plan', async () => {
      const readme = await readTextFile(join(projectPath, 'README.md'));
      expect(readme).toContain('^24.22.3 || >=26.13.1');
      expect(readme).toContain('Workers Paid plan');
    });

    test('the secrets file the first deploy writes in both apps is ignored by git', async () => {
      const readme = await readTextFile(join(projectPath, 'README.md'));
      expect(readme).toContain('apps/web/.prod.env');
      expect(readme).toContain('apps/cron/.prod.env');
      const ignored = (await readTextFile(join(projectPath, '.gitignore'))).split('\n');
      expect(ignored).toContain('.prod.env');
    });

    test('order the provisioning, the production URL, the first deploy and the first admin: no deploy before the secrets', async () => {
      const readme = await readTextFile(join(projectPath, 'README.md'));
      expectInOrder(readme, [
        `wrangler d1 create ${PROJECT}-db`,
        'REPLACE_WITH_D1_DATABASE_ID',
        `wrangler r2 bucket create ${PROJECT}-storage`,
        `wrangler r2 bucket create ${PROJECT}-backups`,
        'bun run migrate\n',
        'bun run ensure-admin\n',
        'bun run db:seed\n',
        'bun run db:migrate:remote',
        'bun run ensure-admin:remote',
        '### Production URL',
        '### First deploy',
        'export APP_URL=',
        'export PAYLOAD_SECRET=$(openssl rand -base64 32)',
        'export BACKUP_TRIGGER_TOKEN=$(openssl rand -base64 32)',
        'bun run deploy --secrets-file .prod.env',
        '### First admin',
      ]);
      expect(readme).not.toContain('NEXT_PUBLIC_APP_URL');
      expect(readme).not.toContain('build:cf');
      expect(readme).toContain('"$APP_URL" > apps/web/.prod.env');
    });

    test('create no bucket for a page cache: there is none', async () => {
      const readme = await readTextFile(join(projectPath, 'README.md'));
      expect(readme.match(/wrangler r2 bucket create/g)).toHaveLength(2);
    });

    test('carry the first deploy in the README when there are no agent notes', async () => {
      const dir = await createTempDir();
      try {
        const result = await runCli(['no-notes', '--blueprint', BLUEPRINT, '--no-agent-context', '--no-git', '--no-install', '--pm', 'bun'], dir);
        expect(result.exitCode, result.stderr).toBe(0);
        const readme = await readTextFile(join(dir, 'no-notes/README.md'));
        expect(readme).toContain('--secrets-file .prod.env');
        expect(readme).not.toContain('docs/agents');
        expect(await fileExists(join(dir, 'no-notes/docs/agents'))).toBe(false);
      } finally {
        await cleanupTempDir(dir);
      }
    });
  });
});
