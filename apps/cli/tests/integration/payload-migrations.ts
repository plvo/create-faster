import { describe, expect, test } from 'bun:test';
import { readdir } from 'node:fs/promises';
import type { GeneratedModules } from './generated-modules';
import { readTextFile } from './helpers';

/**
 * The migrations of a generated project run in the order `src/migrations/index.ts` lists them, and nothing else
 * reads the folder: a migration left out of the list is never applied, and the database it protects is left bare.
 */
export function describeMigrationsRegistered({ web }: GeneratedModules): void {
  describe('the migrations of the project', () => {
    test('are all registered, in the order of their names, by src/migrations/index.ts', async () => {
      const files = await readdir(web('src/migrations'));
      const written = files
        .filter((file) => file.endsWith('.ts') && file !== 'index.ts')
        .map((file) => file.replace(/\.ts$/, ''))
        .sort();
      const index = await readTextFile(web('src/migrations/index.ts'));
      const registered = [...index.matchAll(/name:\s*'([^']+)'/g)].map((match) => match[1]);

      expect(written.length).toBeGreaterThan(0);
      expect(registered).toEqual(written);
    });
  });
}
