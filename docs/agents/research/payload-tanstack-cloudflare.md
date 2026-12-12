# Payload CMS 4 beta on TanStack Start and Cloudflare Workers research

Findings for the blueprint `cloudflare-payload-tanstack-start`, the TanStack Start counterpart of `cloudflare-payload-nextjs` (see `payload-cloudflare.md`, which holds what both share: the platform limits of D1 and R2, the PBKDF2 cap, the backups). Read on 2026-12-12 on `4.0.0-beta.14` (published 2026-12-10, no stable date), by running Payload's own template `templates/with-cloudflare-d1-tanstack` and a site on top of it in workerd (`vite dev`, `payload build`, `vite preview`), then by running the generated blueprint. **[V]** means checked by running it or in the source and the registry; **[I]** means inferred.

## 1. What the beta gives

- **Payload supports TanStack Start from 4.0 only** (`@payloadcms/tanstack-start`). Its Workers path is Payload's `with-cloudflare-d1-tanstack` template, on `main` since payloadcms/payload#20107 [V].
- **The stack works in workerd** (dev and preview under pnpm; bun builds, migrates and previews) [V]: admin, first user, sign-in, upload to the local R2, edit, `generate:types`, `generate:importmap`, `payload build`. The Worker uploads 9,544.90 KiB (2,793.14 KiB gzip) for the template and about 10.6 MB of JavaScript with a site: Payload's core is bundled twice (server and RSC environment, about 1.85 MB each) [V].
- **Every beta so far changed the SQL schema, a peer floor or the generated types** [V, release notes of beta.0 to beta.14]. The blueprint therefore pins one exact version for `payload` and every `@payloadcms/*` package, and the set Payload tested its template with: `@tanstack/react-start` 1.169.2, `@tanstack/react-router` 1.170.44, `@vitejs/plugin-rsc` ^0.5.38, `@cloudflare/vite-plugin` ~1.70.2, `wrangler` ~4.168.0, React and `react-dom` 19.3.1, `graphql` ^16.8.1. The ranges of the `tanstack-start` stack (React `^19.2.8`, react-start `^1.168.60`, react-router `^1.170.41`) resolve to untested newer versions, so the blueprint declares `pinnedPackages` and the stack is untouched [V].
- **Node `^24.22.3 || >=26.13.1`** is the engines range of Payload 4 [V]. `vite dev` runs out of memory on the first admin load at Node's default heap (2,240 MiB), so the `dev` script raises it to 6144 MiB and `build` and `deploy` to 8000 MiB, as Payload's template does for the build [V].

## 2. The official template cannot sign in once migrated

- Its committed initial migration predates the array and block row storage change of beta.14 ([payload#19519](https://github.com/payloadcms/payload/pull/19519): row ids). After `payload migrate`, `payload build` and `vite preview`, first-register and login answer 500 `table users_sessions has no column named _uuid`, and the user row is still written, so the first-user slot is taken. `vite dev` hides it because it pushes the schema [V].
- `payload migrate:create --file @payloadcms/db-d1-sqlite/row-ids` then `migrate` repairs it and keeps the sessions; a plain `migrate:create` migration fails (`SQLITE_MISMATCH`) once a session exists [V].
- Reported upstream as [payload#20470](https://github.com/payloadcms/payload/issues/20470). **The blueprint ships its own initial migration and its `.json` snapshot, generated on the pinned beta**, and never copies the template's [V].
- `payload migrate:create --skip-empty` on a fresh generated project writes nothing, which the e2e test checks [V].

## 3. Wiring in workerd

- `withPayload()` from `@payloadcms/tanstack-start` wraps the Vite config, with `rsc()` and the Cloudflare Vite plugin on `viteEnvironment: { name: 'ssr', childEnvironments: ['rsc'] }`. The Wrangler `main` is `@tanstack/react-start/server-entry`, `compatibility_date` is 2026-11-17 or later (it turns on the module registry that defines `import.meta.url` in a deployed Worker), and the flags are `nodejs_compat`, `global_fetch_strictly_public` and `disable_nodejs_console_module` (React's development build calls `console.createTask`, which the native `node:console` of workerd throws on) [V].
- Bindings are read through `import { env } from 'cloudflare:workers'`; the Payload CLI provides that module through Wrangler's `getPlatformProxy`. A Worker route handler reads `process.env.PREVIEW_SECRET` and `process.env.APP_URL`, which `nodejs_compat` fills from the bindings [V on `vite preview`; **not verified on a deployed Worker**].
- Remote D1 and R2 as Payload's template does: `"remote": true` on the bindings of `wrangler.jsonc`, the Vite plugin with `remoteBindings: false`, and `PAYLOAD_CLOUDFLARE_REMOTE=true payload migrate` for the `:remote` scripts. Nothing reaches an account unless that variable is set (this differs from the Next.js blueprint, which never commits `remote: true`, on purpose). `PAYLOAD_CLOUDFLARE_PERSIST_TO=../../.wrangler` makes the CLI use the local state the Vite plugin and the cron Worker share (read in source, then verified by the e2e test, which migrates with the CLI and serves with the plugin) [V].
- The stack files the blueprint replaces: `vite.config.ts`, `wrangler.jsonc`, `router.tsx` (Payload's search parsers), the root route (`withPayloadRoot`, and no global stylesheet, so the reset of Tailwind never reaches the admin), `tsr.config.json` (Payload's route ignore pattern) and `tsconfig.json`; the stack's `src/routes/index.tsx` and its server entry are skipped. The routes stay in `src/routes` (`routesDirectory: 'routes'` and an explicit `importMapFile`) [V].
- The cron Worker does not depend on the Payload version: it is the same code as the Next.js blueprint's, shared through partials [V].

## 4. Porting from v3

- `storage: [r2Storage(...)]` is a root option, not a `plugins` entry [V].
- The Local API defaults to `overrideAccess: false` (and a default depth of 1): the seed, `ensure-admin` and the hooks pass `overrideAccess: true`, and the reads of the site pass `overrideAccess: false` with the user [V].
- Versions and authorship are on by default: every collection and the global set them (`versions: false` on Users, Media and the global, or a `_media_v` table appears) [V].
- The slug field is `type: 'slug'` (`slugField()` is gone) [V].
- `seoPlugin()` is usable: its generate endpoints are admin-only now (the Next.js blueprint avoids the plugin for the unauthenticated endpoints of 3.x) [V].
- `auth.passwordHashIterations: 100000` exists; D1 transactions are still a no-op; D1 admin preferences are saved now [V]. Open-source workerd does not cap PBKDF2 (600,000 iterations passed), so the e2e test emulates the cap with a Node preload [V].
- `crop: false`, `focalPoint: false` (no `sharp`), `requestSizeLimit`, `upload.modifyResponseHeaders` and `admin.livePreview` still exist [V].

## 5. The public site

- **Reads**: the Local API through `getPayload` in `createServerFn` loaders; Payload and its config are imported when the function runs, so a module a route imports never pulls them into the browser bundle [V].
- **Types**: returning Payload documents from `createServerFn` fails `tsc` ([payload#19783](https://github.com/payloadcms/payload/issues/19783)), so those functions set `strict: false` until it is fixed [V]. In a route, put `loader` before `head` when the loader takes `params`, or `loaderData` of `head` is typed `undefined` [V].
- **Rendering**: `RichText` from `@payloadcms/richtext-lexical/react`; `notFound()` gives a real 404 and a splat route inside the site layout gives an unknown path the header and the footer; `sitemap.xml` and `robots.txt` are server routes [V].
- **No HTML cache**: a page reads D1 on each request (about 3 ms locally), media get `Cache-Control` through `upload.modifyResponseHeaders`, and there are no revalidation hooks or cache tags. Responses of a Worker are not edge-cached by default, `caches.default` purges one colo only, and KV takes about 60 s to propagate, so every cache would be a stale read to design around [V, docs]. A published change shows on the next request [V].
- **Draft preview**: a `/preview` route checks the secret (in constant time) and `payload.auth`, then sets a cookie of its own; a read returns drafts only to a signed-in user, so an anonymous visitor and a forged cookie see the published version [V].
- **Live preview**: `RefreshRouteOnSave` with `router.invalidate()`, the admin iframe pointing at `/preview`: the iframe loads and follows an edit of the heading while the public page stays on the published text [V in a browser].
- **Admin CSP**: `Content-Security-Policy: frame-ancestors 'self'` through the `headers` of the `_payload` route; the header is on the response of `/admin` [V].
- **Last-user guard** and the **constant-time secret comparison** are the Next.js blueprint's, reused [V].

## 6. Not verified

- Anything on a real Cloudflare account: a deploy, `:remote` scripts, the PBKDF2 cap in the real runtime, `process.env` of a deployed Worker.
- `payload build` in CI without `.dev.vars` ([payload#18497](https://github.com/payloadcms/payload/issues/18497)).
- Newer versions than the pinned set: TanStack 1.170.x, Vite and `@cloudflare/vite-plugin` 2.0 (outside `^1`) with beta.14.
- GraphQL, which the blueprint disables, as the Next.js one does.

## 7. Bump procedure

Move to the next beta with: the predefined migrations of its release notes first (`payload migrate:create --file <package>/<name>`), then `migrate:create` for the rest, regenerate the types and the import map, and run the whole path in workerd on a fresh database (build, migrate, serve the build, first user, sign-in, upload, publish, preview). The e2e test of the blueprint does exactly that; `vite dev` pushes the schema and shows nothing.

## 8. Decisions

- Standalone blueprint, no `extends` of the Next.js one: the Payload major differs, and inheriting would force renaming most of its web files and let a 3.x change break this one.
- What is identical is shared through partials and constants (the cron Worker, the constant-time comparison, the safe redirect, the date format, the upload limits, the first admin text, the seed content), never copied; the generated output of the Next.js blueprint is byte-identical.
- Exact pins in the blueprint only; `tanstack-start` and its other blueprints are untouched.
- Labelled beta and experimental, not ready for production, in the label, the hint, the README and the agent notes, until Payload 4 is stable.
