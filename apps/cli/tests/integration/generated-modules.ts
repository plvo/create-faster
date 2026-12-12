import { afterAll, beforeAll, expect } from 'bun:test';
import { mkdir, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { cleanupTempDir, createTempDir, evaluateGeneratedModule, REACT_ELEMENT_STUB, readTextFile, runCli } from './helpers';

const REPO_NODE_MODULES = resolve(import.meta.dir, '../../../../node_modules');

const STUBS: Record<string, string> = {
  // The `APIError` of Payload, which the generated modules throw.
  payload: `
export class APIError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}`,
  // The `sql` tag of the D1 adapter of Payload, as the text of the query.
  'd1-sql': 'export const sql = (strings, ...values) => strings.reduce((text, part, i) => text + values[i - 1] + part);',
  // `react` for a component evaluated with the `tsx` loader: JSX builds `{ type, props }` objects.
  react: REACT_ELEMENT_STUB,
};

type GeneratedModuleLoader = 'ts' | 'tsx';

export interface GeneratedModules {
  /** The folder the project is generated in, and where the stand-ins and the evaluated modules are written. */
  tempDir: () => string;
  /** The path of a file of the generated project. */
  projectFile: (path: string) => string;
  /** The path of a file of the web app of the generated project. */
  web: (path: string) => string;
  /** A stand-in module, written once: its path. */
  stub: (name: string) => Promise<string>;
  /**
   * The generated module, written to a directory of its own so that every load is fresh (React's cache() and the
   * state of a module do not leak from a test to the next). `imports` maps the specifiers it imports to stand-ins or
   * to other evaluated modules (their path, from `path`): its path. A component is loaded with the `tsx` loader.
   */
  path: (source: string, imports?: Record<string, string>, loader?: GeneratedModuleLoader) => Promise<string>;
  load: <T>(source: string, imports?: Record<string, string>, loader?: GeneratedModuleLoader) => Promise<T>;
}

interface GeneratedModulesOptions {
  blueprint: string;
  project: string;
  /** The source of the stand-ins, by name, next to `payload` and `d1-sql`, which are provided. */
  stubs?: Record<string, string>;
}

/**
 * Generates a blueprint once for the tests of the enclosing `describe`, to evaluate its modules in this process with
 * stand-ins for the packages they import. Call it inside a `describe`.
 */
export function generatedModules({ blueprint, project, stubs = {} }: GeneratedModulesOptions): GeneratedModules {
  const sources: Record<string, string> = { ...STUBS, ...stubs };
  let tempDir: string;
  let projectPath: string;
  let loads = 0;

  beforeAll(async () => {
    tempDir = await createTempDir();
    projectPath = join(tempDir, project);
    const result = await runCli([project, '--blueprint', blueprint, '--no-git', '--no-install', '--pm', 'bun'], tempDir);
    expect(result.exitCode, result.stderr).toBe(0);
    await symlink(REPO_NODE_MODULES, join(projectPath, 'node_modules'));
  });

  afterAll(async () => {
    await cleanupTempDir(tempDir);
  });

  const web = (path: string) => join(projectPath, 'apps/web', path);

  async function stub(name: string): Promise<string> {
    const path = join(tempDir, 'stubs', `${name}.mjs`);
    if (!(await Bun.file(path).exists())) await Bun.write(path, sources[name] as string);
    return path;
  }

  async function path(source: string, imports: Record<string, string> = {}, loader: GeneratedModuleLoader = 'ts'): Promise<string> {
    loads += 1;
    const directory = join(tempDir, `load-${loads}`);
    await mkdir(directory, { recursive: true });
    const target = join(directory, 'module.mjs');
    await evaluateGeneratedModule(await readTextFile(web(source)), target, imports, loader);
    return target;
  }

  return {
    tempDir: () => tempDir,
    projectFile: (file) => join(projectPath, file),
    web,
    stub,
    path,
    load: async <T>(source: string, imports: Record<string, string> = {}, loader: GeneratedModuleLoader = 'ts') =>
      import(await path(source, imports, loader)) as Promise<T>,
  };
}
