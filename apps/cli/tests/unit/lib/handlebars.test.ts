import { beforeAll, describe, expect, test } from 'bun:test';
import Handlebars from 'handlebars';
import { setupTemplateEngine } from '@/lib/handlebars';
import type { EnrichedTemplateContext, TemplateContext } from '@/types/ctx';

describe('Handlebars helpers', () => {
  beforeAll(() => {
    setupTemplateEngine();
  });

  describe('eq', () => {
    test('returns true for equal values', () => {
      const template = Handlebars.compile('{{#if (eq a b)}}yes{{else}}no{{/if}}');
      expect(template({ a: 'foo', b: 'foo' })).toBe('yes');
    });

    test('returns false for different values', () => {
      const template = Handlebars.compile('{{#if (eq a b)}}yes{{else}}no{{/if}}');
      expect(template({ a: 'foo', b: 'bar' })).toBe('no');
    });
  });

  describe('ne', () => {
    test('returns true for different values', () => {
      const template = Handlebars.compile('{{#if (ne a b)}}yes{{else}}no{{/if}}');
      expect(template({ a: 'foo', b: 'bar' })).toBe('yes');
    });

    test('returns false for equal values', () => {
      const template = Handlebars.compile('{{#if (ne a b)}}yes{{else}}no{{/if}}');
      expect(template({ a: 'foo', b: 'foo' })).toBe('no');
    });
  });

  describe('and', () => {
    test('returns true when all values are truthy', () => {
      const template = Handlebars.compile('{{#if (and a b c)}}yes{{else}}no{{/if}}');
      expect(template({ a: true, b: true, c: true })).toBe('yes');
    });

    test('returns false when any value is falsy', () => {
      const template = Handlebars.compile('{{#if (and a b c)}}yes{{else}}no{{/if}}');
      expect(template({ a: true, b: false, c: true })).toBe('no');
    });
  });

  describe('or', () => {
    test('returns true when any value is truthy', () => {
      const template = Handlebars.compile('{{#if (or a b c)}}yes{{else}}no{{/if}}');
      expect(template({ a: false, b: true, c: false })).toBe('yes');
    });

    test('returns false when all values are falsy', () => {
      const template = Handlebars.compile('{{#if (or a b c)}}yes{{else}}no{{/if}}');
      expect(template({ a: false, b: false, c: false })).toBe('no');
    });

    test('treats an empty list as falsy, as {{#if}} does', () => {
      const template = Handlebars.compile('{{#if (or a b)}}yes{{else}}no{{/if}}');
      expect(template({ a: [], b: false })).toBe('no');
      expect(template({ a: [], b: ['x'] })).toBe('yes');
    });
  });

  describe('orElse', () => {
    const template = Handlebars.compile('{{#with (orElse name "fallback") as |value|}}{{#each @root.items}}{{value}} {{/each}}{{/with}}');

    test('gives the value to the blocks inside, loops included', () => {
      expect(template({ name: 'given', items: [1, 2] })).toBe('given given ');
    });

    test('gives the fallback when the value is missing or empty', () => {
      expect(template({ items: [1] })).toBe('fallback ');
      expect(template({ name: '', items: [1] })).toBe('fallback ');
    });
  });

  describe('and with a list', () => {
    test('treats an empty list as falsy, as {{#if}} does', () => {
      const template = Handlebars.compile('{{#if (and a b)}}yes{{else}}no{{/if}}');
      expect(template({ a: [], b: true })).toBe('no');
      expect(template({ a: ['x'], b: true })).toBe('yes');
    });
  });

  describe('isTurborepo', () => {
    test('returns true for turborepo', () => {
      const template = Handlebars.compile('{{#if (isMono)}}yes{{else}}no{{/if}}');
      expect(template({ repo: 'turborepo' })).toBe('yes');
    });

    test('returns false for single', () => {
      const template = Handlebars.compile('{{#if (isMono)}}yes{{else}}no{{/if}}');
      expect(template({ repo: 'single' })).toBe('no');
    });
  });

  describe('hasLibrary', () => {
    test('returns true when library exists', () => {
      const template = Handlebars.compile('{{#if (hasLibrary "shadcn")}}yes{{else}}no{{/if}}');
      const ctx: Partial<EnrichedTemplateContext> = {
        libraries: ['shadcn', 'mdx'],
      };
      expect(template(ctx)).toBe('yes');
    });

    test('returns false when library does not exist', () => {
      const template = Handlebars.compile('{{#if (hasLibrary "shadcn")}}yes{{else}}no{{/if}}');
      const ctx: Partial<EnrichedTemplateContext> = {
        libraries: ['mdx'],
      };
      expect(template(ctx)).toBe('no');
    });

    test('falls back to checking all apps when libraries is not enriched', () => {
      const template = Handlebars.compile('{{#if (hasLibrary "trpc")}}yes{{else}}no{{/if}}');
      const ctx: Partial<EnrichedTemplateContext> = {
        apps: [{ appName: 'web', stackName: 'nextjs', libraries: ['trpc', 'tanstack-query'] }],
      };
      expect(template(ctx)).toBe('yes');
    });

    test('falls back returns false when no app has the library', () => {
      const template = Handlebars.compile('{{#if (hasLibrary "trpc")}}yes{{else}}no{{/if}}');
      const ctx: Partial<EnrichedTemplateContext> = {
        apps: [{ appName: 'web', stackName: 'nextjs', libraries: ['shadcn'] }],
      };
      expect(template(ctx)).toBe('no');
    });
  });

  describe('databaseBinding', () => {
    const template = Handlebars.compile('{{#if (databaseBinding "hyperdrive")}}yes{{else}}no{{/if}}');

    test('matches the binding META declares for the selected database', () => {
      expect(template({ project: { database: 'postgres', tooling: [] } })).toBe('yes');
      expect(template({ project: { database: 'mysql', tooling: [] } })).toBe('yes');
    });

    test('rejects a database with another binding, or no database', () => {
      expect(template({ project: { database: 'd1', tooling: [] } })).toBe('no');
      expect(template({ project: { tooling: [] } })).toBe('no');
    });
  });

  describe('has', () => {
    test('checks database value', () => {
      const template = Handlebars.compile('{{#if (has "database" "postgres")}}yes{{else}}no{{/if}}');
      expect(template({ project: { database: 'postgres', tooling: [] } })).toBe('yes');
      expect(template({ project: { database: 'mysql', tooling: [] } })).toBe('no');
    });

    test('answers for the project inside a loop over the apps', () => {
      const template = Handlebars.compile(
        '{{#each apps}}{{appName}}={{#if (has "tooling" "portless")}}portless{{else}}plain{{/if}};{{/each}}',
      );
      const apps = [{ appName: 'web', stackName: 'nextjs', libraries: [] }];
      expect(template({ apps, project: { tooling: ['portless'] } })).toBe('web=portless;');
      expect(template({ apps, project: { tooling: [] } })).toBe('web=plain;');
    });

    test('checks orm value', () => {
      const template = Handlebars.compile('{{#if (has "orm" "drizzle")}}yes{{else}}no{{/if}}');
      expect(template({ project: { orm: 'drizzle', tooling: [] } })).toBe('yes');
      expect(template({ project: { orm: 'prisma', tooling: [] } })).toBe('no');
    });

    test('checks linter value', () => {
      const template = Handlebars.compile('{{#if (has "linter" "biome")}}yes{{else}}no{{/if}}');
      expect(template({ project: { linter: 'biome', tooling: [] } })).toBe('yes');
      expect(template({ project: { linter: 'eslint', tooling: [] } })).toBe('no');
    });

    test('checks tooling array', () => {
      const template = Handlebars.compile('{{#if (has "tooling" "husky")}}yes{{else}}no{{/if}}');
      expect(template({ project: { tooling: ['husky'] } })).toBe('yes');
      expect(template({ project: { tooling: [] } })).toBe('no');
    });

    test('checks stack existence in apps', () => {
      const template = Handlebars.compile('{{#if (has "stack" "nextjs")}}yes{{else}}no{{/if}}');
      expect(template({ apps: [{ stackName: 'nextjs' }, { stackName: 'hono' }] })).toBe('yes');
      expect(template({ apps: [{ stackName: 'hono' }] })).toBe('no');
    });

    test('returns false for unknown category', () => {
      const template = Handlebars.compile('{{#if (has "unknown" "value")}}yes{{else}}no{{/if}}');
      expect(template({ project: { tooling: [] } })).toBe('no');
    });
  });

  describe('direct project access', () => {
    test('can access project.database directly', () => {
      const template = Handlebars.compile('{{#if project.database}}{{project.database}}{{else}}none{{/if}}');
      const ctx: Partial<EnrichedTemplateContext> = {
        project: { database: 'postgres', tooling: [] },
      };
      expect(template(ctx)).toBe('postgres');
    });

    test('can check if project.orm exists', () => {
      const template = Handlebars.compile('{{#if project.orm}}has orm{{else}}no orm{{/if}}');
      const ctx: Partial<EnrichedTemplateContext> = {
        project: { tooling: [] },
      };
      expect(template(ctx)).toBe('no orm');
    });
  });

  describe('hasContext', () => {
    test('returns true when context has key with value', () => {
      const template = Handlebars.compile('{{#if (hasContext "project")}}yes{{else}}no{{/if}}');
      expect(template({ project: { tooling: [] } })).toBe('yes');
    });

    test('returns false when context key is undefined', () => {
      const template = Handlebars.compile('{{#if (hasContext "project")}}yes{{else}}no{{/if}}');
      expect(template({})).toBe('no');
    });
  });

  describe('hasRootScript', () => {
    const template = Handlebars.compile('{{#if (hasRootScript "lint")}}yes{{else}}no{{/if}}');
    const monorepo = (linter?: string): TemplateContext => ({
      projectName: 'demo',
      repo: 'turborepo',
      apps: [
        { appName: 'api', stackName: 'hono', libraries: [] },
        { appName: 'worker', stackName: 'node', libraries: [] },
      ],
      project: { linter, tooling: [] },
      git: false,
    });
    const singleApp = (linter?: string): TemplateContext => ({
      projectName: 'demo',
      repo: 'single',
      apps: [{ appName: 'demo', stackName: 'nextjs', libraries: [] }],
      project: { linter, tooling: [] },
      git: false,
    });

    test('is true in a turborepo whose linter defines a lint script', () => {
      for (const linter of ['biome', 'oxc', 'eslint', 'eslint-prettier']) {
        expect(template(monorepo(linter))).toBe('yes');
      }
    });

    test('is false in a turborepo without a linter or with a formatter only', () => {
      expect(template(monorepo())).toBe('no');
      expect(template(monorepo('prettier'))).toBe('no');
    });

    test('reads the single app package.json in a single repo', () => {
      expect(template(singleApp('biome'))).toBe('yes');
      expect(template(singleApp())).toBe('no');
    });

    test('finds scripts that do not come from the linter', () => {
      const build = Handlebars.compile('{{#if (hasRootScript "build")}}yes{{else}}no{{/if}}');
      expect(build(singleApp())).toBe('yes');
      expect(build({ ...monorepo(), apps: [{ appName: 'web', stackName: 'nextjs', libraries: [] }] })).toBe('yes');
      expect(build(monorepo())).toBe('no');
      const unknown = Handlebars.compile('{{#if (hasRootScript "nope")}}yes{{else}}no{{/if}}');
      expect(unknown(monorepo('biome'))).toBe('no');
    });
  });

  describe('joinEntries', () => {
    const render = (source: string, context: object = {}) => Handlebars.compile(source)(context);

    test('joins the entries that render something with a comma and a line break', () => {
      const result = render(
        '{{#joinEntries}}{{#entry}}{{#if a}}"a"{{/if}}{{/entry}}{{#entry}}\n  "b"\n{{/entry}}{{#entry}}{{#if c}}"c"{{/if}}{{/entry}}{{/joinEntries}}',
        { a: true, c: true },
      );
      expect(result).toBe('"a",\n  "b",\n"c"');
    });

    test('wraps the entries in the container, and renders it empty when no entry remains', () => {
      const source =
        '{{#joinEntries open="{" close="}" closeIndent="  "}}{{#entry}}{{#if a}}"a": 1{{/if}}{{/entry}}{{/joinEntries}}';
      expect(render(source, { a: true })).toBe('{\n"a": 1\n  }');
      expect(render(source, { a: false })).toBe('{}');
    });

    test('collects entries opened inside loops', () => {
      const result = render('{{#joinEntries}}{{#each items}}{{#entry}}{{this}}{{/entry}}{{/each}}{{/joinEntries}}', {
        items: ['x', 'y'],
      });
      expect(result).toBe('x,\ny');
    });

    test('refuses an entry outside joinEntries', () => {
      expect(() => render('{{#entry}}x{{/entry}}')).toThrow('{{#entry}} must be inside {{#joinEntries}}');
    });
  });

  describe('orderedSteps', () => {
    const render = (source: string, context: object = {}) => Handlebars.compile(source)(context);
    const SOURCE = [
      '{{#orderedSteps}}',
      '{{#step}}',
      'First.',
      '',
      '   ```bash',
      '   run',
      '   ```',
      '{{/step}}',
      '{{#step}}',
      '{{#if second}}',
      'Second.',
      '{{/if}}',
      '{{/step}}',
      '{{#step}}',
      '{{#if third}}',
      'Third.',
      '{{/if}}',
      '{{/step}}',
      '{{/orderedSteps}}',
    ].join('\n');

    test('numbers the steps that render something, in order, separates them with a blank line and ends with a line break', () => {
      expect(render(SOURCE, { second: true, third: true })).toBe(
        '1. First.\n\n   ```bash\n   run\n   ```\n\n2. Second.\n\n3. Third.\n',
      );
    });

    test('drops a step that renders only whitespace and renumbers the following ones', () => {
      expect(render(SOURCE, { third: true })).toBe('1. First.\n\n   ```bash\n   run\n   ```\n\n2. Third.\n');
      expect(render(SOURCE, {})).toBe('1. First.\n\n   ```bash\n   run\n   ```\n');
    });

    test('renders nothing when no step remains', () => {
      expect(render('{{#orderedSteps}}{{#step}}{{#if a}}x{{/if}}{{/step}}{{/orderedSteps}}')).toBe('');
    });

    test('collects steps opened inside loops', () => {
      expect(render('{{#orderedSteps}}{{#each items}}{{#step}}{{this}}{{/step}}{{/each}}{{/orderedSteps}}', { items: ['x', 'y'] })).toBe(
        '1. x\n\n2. y\n',
      );
    });

    test('refuses a step outside orderedSteps', () => {
      expect(() => render('{{#step}}x{{/step}}')).toThrow('{{#step}} must be inside {{#orderedSteps}}');
    });
  });

  describe('hasPackage', () => {
    const template = Handlebars.compile('{{#each apps}}{{#if (hasPackage "db")}}yes{{else}}no{{/if}}{{/each}}');
    const monorepo = (orm?: string): TemplateContext => ({
      projectName: 'demo',
      repo: 'turborepo',
      apps: [{ appName: 'api', stackName: 'hono', libraries: [] }],
      project: { database: 'postgres', orm, tooling: [] },
      git: false,
    });

    test('is true when a selected addon creates the package, from inside a block', () => {
      expect(template(monorepo('drizzle'))).toBe('yes');
    });

    test('is false when no selected addon creates the package', () => {
      expect(template(monorepo())).toBe('no');
    });

    test('is false in a single repo, which has no packages', () => {
      expect(template({ ...monorepo('drizzle'), repo: 'single' })).toBe('no');
    });
  });

  describe('runScript and packageRunner', () => {
    const template = Handlebars.compile('{{runScript "db:push"}} | {{packageRunner}} shadcn@latest');
    const ctx = (pm?: TemplateContext['pm'], repo: TemplateContext['repo'] = 'single'): TemplateContext => ({
      projectName: 'demo',
      repo,
      apps: [{ appName: 'web', stackName: 'nextjs', libraries: [] }],
      project: { tooling: [] },
      git: false,
      pm,
    });

    test('writes the script as the selected package manager runs it', () => {
      expect(template(ctx('bun'))).toBe('bun run db:push | bunx shadcn@latest');
      expect(template(ctx('npm'))).toBe('npm run db:push | npx shadcn@latest');
      expect(template(ctx('pnpm'))).toBe('pnpm run db:push | pnpm dlx shadcn@latest');
    });

    test('falls back to npm when no package manager is selected', () => {
      expect(template(ctx(undefined))).toBe('npm run db:push | npx shadcn@latest');
    });

    test('resolves from inside a block', () => {
      const inBlock = Handlebars.compile('{{#each apps}}{{runScript "dev"}}{{/each}}');
      expect(inBlock(ctx('pnpm'))).toBe('pnpm run dev');
    });

    test('forwards arguments to the script the way each package manager needs', () => {
      const withArgs = Handlebars.compile('{{runScript "db:seed" "--fixtures"}}', { noEscape: true });
      expect(withArgs(ctx('bun'))).toBe('bun run db:seed --fixtures');
      expect(withArgs(ctx('pnpm'))).toBe('pnpm run db:seed --fixtures');
      expect(withArgs(ctx('npm'))).toBe('npm run db:seed -- --fixtures');
    });

    test('installedBinaryRunner runs the binary the project installed, packageRunner downloads one', () => {
      const runner = Handlebars.compile('{{installedBinaryRunner}} wrangler | {{packageRunner}} wrangler');
      expect(runner(ctx('bun'))).toBe('bunx wrangler | bunx wrangler');
      expect(runner(ctx('npm'))).toBe('npx wrangler | npx wrangler');
      expect(runner(ctx('pnpm'))).toBe('pnpm exec wrangler | pnpm dlx wrangler');
    });

    test('inDirectory runs its content from a workspace directory of a turborepo only', () => {
      const inDirectory = Handlebars.compile('{{#inDirectory "apps" "web"}}{{runScript "deploy"}}{{/inDirectory}}', {
        noEscape: true,
      });
      expect(inDirectory(ctx('pnpm'))).toBe('pnpm run deploy');
      expect(inDirectory(ctx('npm', 'turborepo'))).toBe('(cd apps/web && npm run deploy)');
    });

    test('deployAppDir is the app whose wrangler.jsonc the project scripts use, not the first app', () => {
      const template = Handlebars.compile('{{deployAppDir}}');
      const mobileFirst: TemplateContext = {
        ...ctx('bun', 'turborepo'),
        apps: [
          { appName: 'mobile', stackName: 'expo', libraries: [] },
          { appName: 'web', stackName: 'nextjs', libraries: [] },
        ],
        project: { deployment: 'cloudflare', tooling: [] },
      };
      expect(template(mobileFirst)).toBe('web');
    });

    test('tsRunner is the command that runs a TypeScript file', () => {
      const runner = Handlebars.compile('{{tsRunner}} scripts/seed.ts');
      expect(runner(ctx('bun'))).toBe('bun scripts/seed.ts');
      expect(runner(ctx('npm'))).toBe('tsx scripts/seed.ts');
    });
  });

  describe('runAppScript and stackApps', () => {
    const template = Handlebars.compile('{{runAppScript "deploy"}}', { noEscape: true });
    const ctx = (repo: TemplateContext['repo'], pm?: TemplateContext['pm']): TemplateContext => ({
      projectName: 'demo',
      repo,
      apps: [
        { appName: 'web', stackName: 'nextjs', libraries: [] },
        { appName: 'docs', stackName: 'nextjs', libraries: [] },
        { appName: 'api', stackName: 'hono', libraries: [] },
      ],
      project: { tooling: [] },
      git: false,
      pm,
    });

    test('a single repo runs the script from the root', () => {
      expect(template(ctx('single', 'bun'))).toBe('bun run deploy');
    });

    test('a turborepo runs the script from the app directory, whatever the package manager', () => {
      expect(template(ctx('turborepo', 'bun'))).toBe('(cd apps/<app> && bun run deploy)');
      expect(template(ctx('turborepo', 'npm'))).toBe('(cd apps/<app> && npm run deploy)');
      expect(template(ctx('turborepo', 'pnpm'))).toBe('(cd apps/<app> && pnpm run deploy)');
    });

    test('stackApps lists the apps on a stack and nothing for an unused one', () => {
      const list = Handlebars.compile('{{#each (stackApps stack)}}{{appName}};{{/each}}');
      expect(list({ ...ctx('turborepo'), stack: 'nextjs' })).toBe('web;docs;');
      expect(list({ ...ctx('turborepo'), stack: 'expo' })).toBe('');
    });
  });

  describe('appUrl and monoPackages', () => {
    const monorepo = (tooling: string[] = []): TemplateContext => ({
      projectName: 'demo',
      repo: 'turborepo',
      apps: [
        { appName: 'web', stackName: 'nextjs', libraries: ['shadcn'] },
        { appName: 'api', stackName: 'hono', libraries: [] },
        { appName: 'worker', stackName: 'node', libraries: [] },
        { appName: 'mobile', stackName: 'expo', libraries: [] },
      ],
      project: { database: 'postgres', orm: 'drizzle', tooling },
      git: false,
    });
    const urls = Handlebars.compile('{{#each apps}}{{appName}}={{appUrl appName}};{{/each}}');

    test('gives the dev URL of every app that listens on a port, none for the others', () => {
      expect(urls(monorepo())).toBe('web=http://localhost:3000;api=http://localhost:3001;worker=;mobile=;');
    });

    test('follows the URL a selected tooling addon provides', () => {
      expect(urls(monorepo(['portless']))).toBe(
        'web=https://web.localhost:1355;api=https://api.localhost:1355;worker=;mobile=;',
      );
    });

    test('listeningApps lists the apps that have a dev URL, in order, and nothing when none listens', () => {
      const listening = Handlebars.compile('{{#each (listeningApps)}}{{appName}};{{/each}}');
      expect(listening(monorepo())).toBe('web;api;');
      expect(listening({ ...monorepo(), apps: monorepo().apps.slice(2) })).toBe('');
    });

    test('lists the packages a turborepo generates', () => {
      const packages = Handlebars.compile('{{#each (monoPackages)}}{{this}},{{/each}}');
      expect(packages(monorepo())).toBe('ui,db,');
      expect(packages({ ...monorepo(), repo: 'single' })).toBe('');
    });
  });

  describe('raw', () => {
    test('preserves inner {{ }} sequences literally', () => {
      const template = Handlebars.compile('{{{{raw}}}}{{variable}}{{{{/raw}}}}');
      expect(template({})).toBe('{{variable}}');
    });

    test('preserves ${{ }} sequences for GitHub Actions workflows', () => {
      const template = Handlebars.compile('{{{{raw}}}}${{ secrets.TOKEN }}{{{{/raw}}}}');
      expect(template({})).toBe('${{ secrets.TOKEN }}');
    });
  });

  describe('appPort', () => {
    test('returns 3000 for first app', () => {
      const template = Handlebars.compile('{{appPort "web"}}');
      expect(template({ apps: [{ appName: 'web' }, { appName: 'api' }] })).toBe('3000');
    });

    test('returns 3001 for second app', () => {
      const template = Handlebars.compile('{{appPort "api"}}');
      expect(template({ apps: [{ appName: 'web' }, { appName: 'api' }] })).toBe('3001');
    });

    test('returns 3000 for unknown app', () => {
      const template = Handlebars.compile('{{appPort "unknown"}}');
      expect(template({ apps: [{ appName: 'web' }] })).toBe('3000');
    });
  });
  describe('generatedFiles', () => {
    const EACH = '{{#each (generatedFiles "biome")}}[{{this}}]{{/each}}';
    const ctx = (blueprint?: string): Partial<TemplateContext> => ({ blueprint, apps: [], project: { tooling: [] } });

    test('lists the files the selected blueprint declares', () => {
      expect(Handlebars.compile(EACH)(ctx('cloudflare-payload-nextjs'))).toBe(
        '[**/src/payload-types.ts][**/importMap.js][**/src/migrations/*]',
      );
    });

    test('is empty without a blueprint, and for a blueprint that declares none', () => {
      expect(Handlebars.compile(EACH)(ctx())).toBe('');
      expect(Handlebars.compile(EACH)(ctx('dapp-privy-nextjs'))).toBe('');
    });
  });
  describe('hasAppFile', () => {
    const ctx = (overrides: Partial<TemplateContext>): Partial<TemplateContext> => ({
      projectName: 'proj',
      repo: 'single',
      apps: [{ appName: 'web', stackName: 'nextjs', libraries: [] }],
      project: { tooling: [], deployment: 'cloudflare' },
      git: false,
      ...overrides,
    });
    const HAS = '{{#if (hasAppFile "src/middleware.ts")}}yes{{else}}no{{/if}}';

    test('is true when the project generates the file for an app, in a single repo and in a turborepo', () => {
      expect(Handlebars.compile(HAS)(ctx({}))).toBe('yes');
      expect(
        Handlebars.compile(HAS)(
          ctx({
            repo: 'turborepo',
            apps: [
              { appName: 'web', stackName: 'nextjs', libraries: [] },
              { appName: 'api', stackName: 'hono', libraries: [] },
            ],
          }),
        ),
      ).toBe('yes');
    });

    test('is false when the project does not generate it', () => {
      expect(Handlebars.compile(HAS)(ctx({ project: { tooling: [] } }))).toBe('no');
      expect(Handlebars.compile(HAS)(ctx({ blueprint: 'cloudflare-payload-nextjs' }))).toBe('no');
    });
  });

  describe('hasBlueprintPartial', () => {
    const HAS = '{{#if (hasBlueprintPartial "deploy-step")}}yes{{else}}no{{/if}}';

    test('is true for a blueprint that has the partial, and false for the others and without a blueprint', () => {
      expect(Handlebars.compile(HAS)({ blueprint: 'cloudflare-payload-nextjs' })).toBe('yes');
      expect(Handlebars.compile(HAS)({ blueprint: 'cloudflare-fullstack-nextjs' })).toBe('no');
      expect(Handlebars.compile(HAS)({})).toBe('no');
    });
  });

  describe('appSecretDetails', () => {
    test('tells how to give each secret of an app a value: a command that prints one, or the origin of the app', () => {
      const ctx: Partial<TemplateContext> = {
        projectName: 'proj',
        repo: 'turborepo',
        apps: [
          { appName: 'web', stackName: 'nextjs', libraries: [] },
          { appName: 'cron', stackName: 'hono', libraries: [] },
        ],
        project: { database: 'd1', deployment: 'cloudflare', tooling: [] },
        blueprint: 'cloudflare-payload-nextjs',
        git: false,
      };
      const template = Handlebars.compile(
        '{{#each apps}}{{appName}}:{{#each (appSecretDetails)}} {{name}}={{#if command}}{{command}}{{else}}-{{/if}}{{#if origin}}/origin{{/if}}{{/each}};{{/each}}',
      );

      expect(template(ctx)).toBe(
        'web: PAYLOAD_SECRET=openssl rand -base64 32 PREVIEW_SECRET=openssl rand -base64 32;cron: BACKUP_TRIGGER_TOKEN=openssl rand -base64 32;',
      );
    });
  });

  describe('seedFile', () => {
    test('is the file the seed of the blueprint declares, else scripts/seed.ts', () => {
      expect(Handlebars.compile('{{seedFile}}')({ blueprint: 'cloudflare-payload-nextjs' })).toBe('apps/web/scripts/seed.ts');
      expect(Handlebars.compile('{{seedFile}}')({ blueprint: 'org-dashboard-nextjs' })).toBe('scripts/seed.ts');
      expect(Handlebars.compile('{{seedFile}}')({})).toBe('scripts/seed.ts');
    });
  });
});
