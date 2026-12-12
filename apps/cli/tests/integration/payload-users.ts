import { Database } from 'bun:sqlite';
import { beforeAll, describe, expect, test } from 'bun:test';
import type { GeneratedModules } from './generated-modules';
import { readTextFile } from './helpers';

// The `Where` of Payload that the delete operations send, as far as these tests need it. The CLI does not depend on
// `payload` (a generated project installs it), so its type cannot be imported here.
interface Operators {
  equals?: unknown;
  exists?: boolean;
  in?: unknown[];
  like?: string;
  not_equals?: unknown;
}
interface Where {
  [field: string]: Operators | Where[] | undefined;
  and?: Where[];
  or?: Where[];
}

interface User {
  email: string;
  id: number;
  resetPasswordToken?: string;
}

interface Req {
  payload: ReturnType<typeof payloadOf>;
  user?: User;
}

interface UsersCollection {
  access: { delete: (args: { id?: number; req: Req }) => boolean | Promise<boolean> };
  hooks: {
    beforeOperation: ((args: {
      args: object;
      operation: string;
      overrideAccess?: boolean;
      req: Req;
    }) => Promise<unknown>)[];
  };
}

// Fields that Payload never lets a caller query unless the operation overrides access.
const HIDDEN_FIELDS = ['hash', 'resetPasswordExpiration', 'resetPasswordToken', 'salt'];

const FORBIDDEN = { message: 'You are not allowed to perform this action.', status: 403 };
const forbidden = () => Object.assign(new Error(FORBIDDEN.message), { status: FORBIDDEN.status });

const matches = (user: User, where: Where): boolean =>
  Object.entries(where).every(([field, condition]) => {
    if (field === 'or') return (condition as Where[]).some((branch) => matches(user, branch));
    if (field === 'and') return (condition as Where[]).every((branch) => matches(user, branch));
    const value = (user as unknown as Record<string, unknown>)[field];
    const { equals, exists, in: among, like, not_equals } = condition as Operators;
    return (
      (equals === undefined || value === equals) &&
      (not_equals === undefined || value !== not_equals) &&
      (exists === undefined || (value !== undefined) === exists) &&
      (among === undefined || among.includes(value)) &&
      (like === undefined || String(value).includes(like))
    );
  });

const fieldsOf = (where: Where): string[] =>
  Object.entries(where).flatMap(([field, condition]) =>
    field === 'or' || field === 'and' ? (condition as Where[]).flatMap(fieldsOf) : [field],
  );

/**
 * `payload.count` of the Local API of Payload 3.96.0 over these users: an operation that does not override access runs
 * the read access (here: a signed-in user) and refuses the fields that are hidden; one that does, which is the default
 * of this version, reads any field. Payload 4.0.0-beta.14 differs only in the default of `overrideAccess` (false).
 */
const payloadOf = (users: User[]) => ({
  count: async ({ overrideAccess = true, req, where }: { overrideAccess?: boolean; req?: Req; where?: Where }) => {
    if (!overrideAccess) {
      if (!req?.user) throw forbidden();
      const hidden = fieldsOf(where ?? {}).find((field) => HIDDEN_FIELDS.includes(field));
      if (hidden) throw Object.assign(new Error(`The following path cannot be queried: ${hidden}.`), { status: 400 });
    }
    return { totalDocs: where ? users.filter((user) => matches(user, where)).length : users.length };
  },
});

interface DeleteRequest {
  id?: number;
  /** A request of the REST API or the admin leaves it out, as Payload does; the Local API sets it. */
  overrideAccess?: boolean;
  user?: User;
  where?: Where;
}

/**
 * What `deleteOperation` and `deleteByIDOperation` of Payload do before they delete, in their order: the
 * `beforeOperation` hooks, then the access (skipped when the operation overrides it). The ids they would delete.
 */
async function deleting(users: User[], { id, overrideAccess, user, where }: DeleteRequest, collection: UsersCollection) {
  const req: Req = { payload: payloadOf(users), user };
  const args = id === undefined ? { where } : { id };
  for (const hook of collection.hooks.beforeOperation) await hook({ args, operation: 'delete', overrideAccess, req });
  if (!overrideAccess && !(await collection.access.delete({ id, req }))) throw forbidden();
  return users.filter((candidate) => (id === undefined ? matches(candidate, where ?? {}) : candidate.id === id)).map((u) => u.id);
}

const editor: User = { email: 'editor@example.com', id: 2 };
const admin: User = { email: 'admin@example.com', id: 1, resetPasswordToken: 'the-token-of-the-admin' };
const refused = { message: 'The last user cannot be deleted', status: 403 };

/** The error of a call, as the visitor sees it. */
async function answerOf(call: Promise<unknown>): Promise<{ message: string; status: number } | 'deleted'> {
  try {
    await call;
    return 'deleted';
  } catch (error) {
    const { message, status } = error as { message: string; status: number };
    return { message, status };
  }
}

/**
 * The users collection of a generated project: a delete refuses to leave no user, and the refusal reveals nothing
 * to a caller who may not delete these users.
 */
export function describeUsersKeepAUser({ load, path, stub }: GeneratedModules): void {
  describe('no delete leaves the site without a user', () => {
    let users: UsersCollection;

    beforeAll(async () => {
      const keepAUser = await path('src/hooks/keep-a-user.ts', { payload: await stub('payload') });
      ({ Users: users } = await load<{ Users: UsersCollection }>('src/collections/Users.ts', {
        '@/access': await path('src/access/index.ts'),
        '@/hooks/keep-a-user': keepAUser,
        payload: await stub('payload'),
      }));
    });

    test('a visitor learns nothing from a delete that filters on a hidden field', async () => {
      // The where matches every user when the guess is the token of the admin, and the editor alone otherwise.
      const guessing = (guess: string): Where => ({
        or: [{ resetPasswordToken: { equals: guess } }, { email: { equals: editor.email } }],
      });
      const asVisitor = (guess: string) => answerOf(deleting([admin, editor], { where: guessing(guess) }, users));

      const right = await asVisitor('the-token-of-the-admin');
      const wrong = await asVisitor('another-token');

      expect(right).toEqual(FORBIDDEN);
      expect(wrong).toEqual(right);
    });

    test('a signed-in user cannot filter on a hidden field either, whatever the guess', async () => {
      const asEditor = (guess: string) =>
        answerOf(deleting([admin, editor], { user: editor, where: { resetPasswordToken: { equals: guess } } }, users));

      const right = await asEditor('the-token-of-the-admin');

      expect(right).toMatchObject({ status: 400 });
      expect(await asEditor('another-token')).toEqual(right);
    });

    test('refuses to delete the only user, by id and by filter', async () => {
      await expect(answerOf(deleting([admin], { id: 1, user: admin }, users))).resolves.toEqual(refused);
      await expect(answerOf(deleting([admin], { user: admin, where: { id: { in: [1] } } }, users))).resolves.toEqual(refused);
    });

    test('refuses a bulk delete of every user', async () => {
      const all = [admin, editor, { email: 'third@example.com', id: 3 }];

      await expect(answerOf(deleting(all, { user: admin, where: { id: { exists: true } } }, users))).resolves.toEqual(refused);
      await expect(answerOf(deleting(all, { user: admin, where: { id: { in: [1, 2, 3] } } }, users))).resolves.toEqual(refused);
    });

    test('lets through a delete that leaves a user', async () => {
      const all = [admin, editor, { email: 'third@example.com', id: 3 }];

      await expect(deleting([admin, editor], { id: 1, user: admin }, users)).resolves.toEqual([1]);
      await expect(deleting(all, { user: admin, where: { id: { in: [1, 2] } } }, users)).resolves.toEqual([1, 2]);
      await expect(deleting([admin], { user: admin, where: { id: { equals: 9 } } }, users)).resolves.toEqual([]);
    });

    test('guards a call of the Local API that overrides access, with the rights it has', async () => {
      await expect(answerOf(deleting([admin, editor], { overrideAccess: true, where: { id: { exists: true } } }, users))).resolves.toEqual(refused);
      await expect(deleting([admin, editor], { overrideAccess: true, where: { id: { equals: 1 } } }, users)).resolves.toEqual([1]);
    });

    test('leaves the other operations alone', async () => {
      const [beforeOperation] = users.hooks.beforeOperation;
      const req: Req = { payload: payloadOf([admin]), user: admin };

      expect(users.hooks.beforeOperation).toHaveLength(1);
      await expect(beforeOperation?.({ args: { id: 1 }, operation: 'update', req })).resolves.toBeUndefined();
    });
  });
}

/**
 * The migration of a generated project that makes the database refuse a delete of the last user: run on a real
 * SQLite, a delete that would leave no row fails, whether it removes one row or every row at once, and the rollback of
 * the migration lifts the refusal. Two deletes that each leave one row are not run at the same time here.
 */
export function describeDatabaseKeepsAUser({ load, stub }: GeneratedModules, migration: string): void {
  describe('the database keeps a user', () => {
    interface Migration {
      down: (args: { db: { run: (query: string) => Promise<unknown> } }) => Promise<void>;
      up: (args: { db: { run: (query: string) => Promise<unknown> } }) => Promise<void>;
    }
    let migrate: Migration;
    let database: Database;
    const emails = () => database.query<{ email: string }, []>('SELECT email FROM users ORDER BY id').all().map((row) => row.email);

    beforeAll(async () => {
      const sqlTag = await stub('d1-sql');
      migrate = await load<Migration>(migration, { '@payloadcms/db-d1-sqlite': sqlTag });
    });

    const withUsers = async (...ids: number[]) => {
      database = new Database(':memory:');
      database.run('CREATE TABLE users (id integer PRIMARY KEY NOT NULL, email text)');
      for (const id of ids) database.run('INSERT INTO users (id, email) VALUES (?, ?)', [id, `user-${id}@example.com`]);
      await migrate.up({ db: { run: async (query) => database.run(query) } });
    };

    test('refuses the delete that would remove the last remaining row', async () => {
      await withUsers(1, 2);

      database.run('DELETE FROM users WHERE id = 1');
      expect(() => database.run('DELETE FROM users WHERE id = 2')).toThrow('The last user cannot be deleted');

      expect(emails()).toEqual(['user-2@example.com']);
    });

    test('refuses a delete of every user as a whole, and keeps them all', async () => {
      await withUsers(1, 2, 3);

      expect(() => database.run('DELETE FROM users')).toThrow('The last user cannot be deleted');
      expect(emails()).toHaveLength(3);

      database.run('DELETE FROM users WHERE id IN (1, 2)');
      expect(emails()).toEqual(['user-3@example.com']);
    });

    test('lets a rollback delete the last user again', async () => {
      await withUsers(1);

      await migrate.down({ db: { run: async (query) => database.run(query) } });
      database.run('DELETE FROM users');

      expect(emails()).toEqual([]);
    });
  });
}

/** The agent notes of a generated project warn that the trigger of the last user is not in the Drizzle snapshot. */
export function describeNotesOnTheTrigger(projectFile: (path: string) => string): void {
  describe('the agent notes on the trigger of the last user', () => {
    test('say that a migration that rebuilds users must create the trigger again', async () => {
      const notes = await readTextFile(projectFile('docs/agents/payload.md'));

      expect(notes).toMatch(/users_keep_a_user[^\n]*not in the Drizzle snapshot/);
      expect(notes).toMatch(/migration that rebuilds `users`[^\n]*create the trigger again/);
    });
  });
}
