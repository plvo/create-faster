import type { AppContext, PackageManagerName } from '@/types/ctx';
import type { StackName } from '@/types/stack-name';
import type { Conditional, WhenMatch } from '@/types/when';

type RepoType = 'single' | 'turborepo';
export type MonoScope = 'app' | 'pkg' | 'root';

type AddonMono = { scope: 'app' } | { scope: 'pkg'; name: string } | { scope: 'root' };

export type EnvScope = 'app' | 'root' | { pkg: string };

/** Where the user gets the value of an id that belongs to a third-party account, and what the app does while it is blank. */
export interface EnvThirdParty {
  description: string;
  url: string;
  whenBlank: string;
}

export interface EnvVar {
  value: string;
  monoScope: EnvScope[];
  stacks?: StackName[];
  when?: WhenMatch;
  file?: string;
  secret?: boolean | WhenMatch;
  /** The variable is the origin the app is served from (`http://localhost:3000`): after the port changes it must follow, which the port override notes list (`appOriginEnvs` helper). */
  origin?: boolean;
  /** Turborepo tasks that read the variable; the root `turbo.json` lists it in their `env` (`taskEnv` helper). */
  tasks?: string[];
  /** A command that prints a value for the variable; the first-run steps tell to run it and set the variable in the `.env` of each app that reads it. The CLI never writes the value. */
  generateCommand?: string;
  /** The variable is an id of the user's own third-party account: committed blank, `.env.example` names the source in a comment, and the READMEs and `AGENTS.md` list it with what the app does while it is blank (`thirdPartyEnvs` helper). */
  thirdParty?: EnvThirdParty;
}

export type GeneratedFileTool = 'biome' | 'eslint' | 'oxfmt' | 'oxlint' | 'prettier';

/**
 * A committed file that a tool of the choice writes (Payload's types, TanStack Router's route tree, the Drizzle migrations):
 * the linters and formatters leave it alone, because it must stay byte-identical to the output of its tool. A glob that
 * every tool reads the same way is a string; `as` gives the form one tool reads (a pattern its syntax needs, or `false`
 * when that tool already ignores the file by itself).
 */
export type GeneratedFile = string | { glob: string; as: Partial<Record<GeneratedFileTool, string | false>> };

export type FirstRunCommand = { command: string } | { script: string };

/** One thing a fresh project needs before `dev` works; `script` runs through the selected package manager. */
export interface FirstRunStep {
  description: string;
  commands: FirstRunCommand[];
}

/** A package.json script with the sentence the READMEs, `AGENTS.md` and the CLI summary give it. */
export interface ScriptDescription {
  script: string;
  description: string;
  /** The README section that explains the script further: the Scripts list points to it. */
  readmeSection?: string;
}

/** A package.json script the CLI runs through the selected package manager once the dependencies are installed. */
export interface PostGenerateStep {
  description: string;
  script: string;
}

/** Dependencies by package name: `true` lets the install scripts of the package run, `false` skips them. */
export type InstallScripts = Record<string, boolean>;

interface AddonSupport {
  stacks?: StackName[] | 'all';
}

// Mirrors ProjectContext keys but with string[] for "one of these" semantics
export interface AddonRequire {
  git?: true;
  linter?: true | string[];
  database?: string[];
  orm?: string[];
  deployment?: string[];
  tooling?: string[];
  libraries?: string[];
  stacks?: StackName[];
}

interface PackageJsonShape<Value> {
  dependencies?: Record<string, Value>;
  devDependencies?: Record<string, Value>;
  scripts?: Record<string, Value>;
  exports?: Record<string, Value>;
  [key: string]: unknown;
}

/** Package.json contribution as authored in META: values may be `$when` conditionals. */
export type PackageJsonConfig = PackageJsonShape<Conditional<string>>;

/** Package.json contribution after `$when` conditionals are resolved against a context. */
export type ResolvedPackageJsonConfig = PackageJsonShape<string>;

interface AppUrlContext {
  projectName: string;
  appName: string;
  isTurborepo: boolean;
  port: number;
}

export type AppScriptTransform = ((cmd: string) => string) | { from: string; wrap: (cmd: string) => string };

interface AddonRuntime {
  /** Transform or add app scripts. Key = output script name. */
  appScripts?: Record<string, AppScriptTransform>;
  /** Resolve the {{appUrl}} env placeholder for apps where this addon is active */
  resolveAppUrl?: (ctx: AppUrlContext) => string;
}

export interface MetaAddon {
  label: string;
  /** The committed files the tools of this choice write; every linter and formatter ignores them. */
  generatedFiles?: GeneratedFile[];
  hint?: string;
  category?: string;
  compose?: string[];
  support?: AddonSupport;
  require?: AddonRequire;
  /** Library that cannot run without a server runtime (e.g. better-auth, trpc). */
  needsServerRuntime?: boolean;
  /** Deployment that runs on a server runtime. Defaults to true; set false for static-only targets. */
  providesServerRuntime?: boolean;
  /** Database accessed per-request through a Cloudflare binding (no module singleton) on a binding-providing deployment. */
  serverlessBinding?: string;
  /** Binding database whose server-side consumers (better-auth/trpc) are wired per-request, so it no longer needs a singleton. */
  serverlessConsumersWired?: boolean;
  /** Deployment that exposes databases as per-request bindings (e.g. Cloudflare D1/Hyperdrive). */
  providesDbBindings?: boolean;
  /** Database stored in files on the local disk (e.g. SQLite), so it needs a deployment that provides a filesystem. */
  needsLocalFilesystem?: boolean;
  /** Deployment with a writable local filesystem. Defaults to true; set false for runtimes without one (e.g. Cloudflare Workers). */
  providesLocalFilesystem?: boolean;
  /** Library that consumes a module-singleton `db` and cannot use a per-request binding database yet. */
  needsSingletonDb?: boolean;
  mono?: AddonMono;
  packageJson?: PackageJsonConfig;
  /** Package.json contribution applied when `ctx.project.deployment` matches the key. */
  deploymentPackageJson?: Record<string, PackageJsonConfig>;
  stackPackageJson?: Partial<Record<StackName, PackageJsonConfig>>;
  appPackageJson?: PackageJsonConfig;
  /** Install scripts of the dependencies this addon brings, direct or transitive. */
  installScripts?: InstallScripts;
  envs?: EnvVar[];
  runtime?: AddonRuntime;
  /** Scripts that prompt on stdin, of an ORM or a database. The turborepo root runs them inside the package, because turbo's stream UI never forwards stdin; a database's are exposed on the root too. */
  interactiveScripts?: string[];
  /** Steps of a fresh project's first run, in order (README and CLI summary). */
  firstRun?: FirstRunStep[];
  /** Scripts run once the dependencies are installed. A failing step only warns. */
  postGenerate?: PostGenerateStep[];
  /** The scripts this addon adds that build, serve or ship an app, in the order a user runs them. */
  productionScripts?: Conditional<ScriptDescription>[];
  /** The sentence of every other script this addon adds to the root `package.json`, which the Scripts lists print; a production script is described by `productionScripts` only. */
  scriptDescriptions?: Conditional<ScriptDescription>[];
}

export interface MetaProjectCategory {
  prompt: string;
  selection: 'single' | 'multi';
  require?: string[];
  /** The addons of this category bring code that runs on a server (a database client): in a turborepo, an app on a `clientOnly` stack receives neither their package reference nor their variables. */
  serverOnly?: boolean;
  options: Record<string, MetaAddon>;
}

/** Package.json contribution applied when the effective package manager matches the key. */
export type PackageManagerPackageJson = Partial<Record<PackageManagerName, PackageJsonConfig>>;

interface MetaStack {
  type: 'app' | 'server';
  /** The app cannot run server code (a native app), so it receives nothing a `serverOnly` category brings. */
  clientOnly?: boolean;
  label: string;
  hint: string;
  moduleType?: 'module';
  packageJson: PackageJsonConfig;
  packageManagerPackageJson?: PackageManagerPackageJson;
  /** Install scripts of the dependencies this stack brings, direct or transitive. */
  installScripts?: InstallScripts;
  /** The committed files this stack's tools write; every linter and formatter ignores them. */
  generatedFiles?: GeneratedFile[];
  /** Packages this stack needs at the version it declares, whatever the other apps of a turborepo use: the generated syncpack config leaves them out of the comparison between workspaces. */
  pinnedPackages?: string[];
  /** The scripts of this stack that build, serve or ship an app, in the order a user runs them. */
  productionScripts?: Conditional<ScriptDescription>[];
  /** The sentence of every other script of this stack, which the Scripts lists print; a production script is described by `productionScripts` only. */
  scriptDescriptions?: Conditional<ScriptDescription>[];
  /** Scripts of an app that need a terminal (a QR code, key presses). A turborepo root never forwards them through turbo, whose stream UI gives a task none, so a user runs them from the app directory. */
  interactiveScripts?: string[];
}

interface MetaRepoStack {
  label: string;
  hint?: string;
  /** Package.json keys the generated root of this repo type defines on its own (its scripts, which `scriptDescriptions` describes). */
  packageJson?: PackageJsonConfig;
  /** The sentence of every script the generated root `package.json` of this repo type defines on its own, which the Scripts lists print. */
  scriptDescriptions?: Conditional<ScriptDescription>[];
}

type MetaProject = {
  database: MetaProjectCategory;
  orm: MetaProjectCategory;
  deployment: MetaProjectCategory;
  linter: MetaProjectCategory;
  tooling: MetaProjectCategory;
};

export type ProjectCategoryName = keyof MetaProject;

export interface TemplateFrontmatter {
  path?: string;
  mono?: {
    scope?: MonoScope;
    name?: string;
    path?: string;
  };
  only?: 'mono' | 'single' | 'no-blueprint';
  deploymentPath?: Record<string, string>;
  deploymentSkip?: string[];
  blueprintSkip?: string[];
}

export interface PartialFrontmatter {
  inline?: boolean;
}

/** An app of a blueprint: its stack and libraries, plus what only this app receives, on top of what the blueprint gives every app. */
export interface MetaBlueprintApp extends AppContext {
  /** Dependencies and scripts of this app only, merged after the blueprint `packageJson`. */
  packageJson?: PackageJsonConfig;
  /** Variables this app alone receives, in addition to the blueprint `envs`. */
  envs?: EnvVar[];
}

/**
 * What the `scripts/seed.ts` of a blueprint does to existing data, read by the Seeding docs. `rows` names what it
 * empties as the docs say it (`contacts`, `users`). `always` empties it before every run, against whatever
 * `DATABASE_URL` points to. `with-reset` empties it only with `--reset` (the seed then has `--fixtures` and `--help`
 * too) and says where: `local-only` opens the local database and nothing else, `refuses-remote-without-force` refuses
 * a database that does not look local unless `--force` is passed. `never` is a seed that only adds what is missing
 * and deletes nothing: `rows` then names what it adds. `file` is where the seed script lives when it is not
 * `scripts/seed.ts`.
 */
export type BlueprintSeed = { file?: string } & (
  | { rows: string[]; deletes: 'never' }
  | { rows: string[]; deletes: 'always' }
  | { rows: string[]; deletes: 'with-reset'; target: 'local-only' | 'refuses-remote-without-force' }
);

export interface MetaBlueprint {
  label: string;
  hint: string;
  category: string;
  /** Blueprint whose templates this one inherits, its own files winning per destination. Templates only: context, envs, package.json and `firstRun` are declared on each blueprint. */
  extends?: string;
  context: {
    apps: MetaBlueprintApp[];
    project: { database?: string; orm?: string; deployment?: string };
  };
  /** Dependencies and scripts of every app; what only some apps need goes on the app in `context.apps`. */
  packageJson?: PackageJsonConfig;
  packageManagerPackageJson?: PackageManagerPackageJson;
  pkgPackageJson?: Record<string, PackageJsonConfig>;
  rootPackageJson?: PackageJsonConfig;
  /** Install scripts of the dependencies this blueprint brings beyond its apps and addons. */
  installScripts?: InstallScripts;
  /** Variables of every app and of the project; what only some apps read goes on the app in `context.apps`. */
  envs?: EnvVar[];
  agentArchitecture?: string;
  /** The sentence of every script this blueprint adds to the root `package.json`, which the Scripts lists print. */
  scriptDescriptions?: Conditional<ScriptDescription>[];
  /** Replaces the first-run steps of the project addons, for a blueprint that ships its own setup script. */
  firstRun?: FirstRunStep[];
  generatedFiles?: GeneratedFile[];
  /** Packages this blueprint fixes at its own exact version, over the range its stacks, libraries and deployment declare: the range check of META leaves them out of its comparison. Unlike `pinnedPackages` of a stack or a library, syncpack does not read them. */
  exactPackages?: string[];
  /** Declared by a blueprint that ships its own seed script (a template at a seed destination in its chain); not inherited through `extends`. */
  seed?: BlueprintSeed;
}

export interface MetaLibrary extends MetaAddon {
  /** Package.json keys only the repo root reads (npm `overrides`): the app's package.json in a single repo, the root one of a turborepo. */
  rootPackageJson?: PackageJsonConfig;
  /** Packages this library needs at the version it declares, whatever the other apps of a turborepo use: the generated syncpack config leaves them out of the comparison between workspaces. */
  pinnedPackages?: string[];
}

export interface Meta {
  stacks: Record<StackName, MetaStack>;
  libraries: Record<string, MetaLibrary>;
  project: MetaProject;
  repo: {
    stacks: Record<RepoType, MetaRepoStack>;
  };
  blueprints: Record<string, MetaBlueprint>;
}
