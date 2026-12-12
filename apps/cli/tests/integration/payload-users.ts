import { expect } from 'bun:test';

interface IdFilter {
  equals?: number;
  exists?: boolean;
  in?: number[];
}

interface UsersHooks {
  beforeOperation?: ((args: { args: unknown; operation: string; req: unknown }) => Promise<unknown>)[];
}

const matchesId = (id: number, { equals, exists, in: among }: IdFilter): boolean =>
  (equals === undefined || id === equals) && (exists === undefined || exists) && (among === undefined || among.includes(id));

/** The `count` of the Local API over a users collection with these ids, for the filters on `id` the delete operations send. */
const countOfUsers =
  (ids: number[]) =>
  async ({ where }: { where?: { id: IdFilter } } = {}) => ({
    totalDocs: where ? ids.filter((id) => matchesId(id, where.id)).length : ids.length,
  });

/** The users collection of a generated project refuses every delete that would leave no user, and lets the others through. */
export async function expectDeletesToKeepAUser({ beforeOperation }: UsersHooks): Promise<void> {
  expect(beforeOperation).toHaveLength(1);
  const deleting = (ids: number[], args: object, operation = 'delete') =>
    beforeOperation?.[0]?.({ args, operation, req: { payload: { count: countOfUsers(ids) } } });
  const refused = { message: 'The last user cannot be deleted', status: 403 };

  await expect(deleting([1], { id: 1 })).rejects.toMatchObject(refused);
  await expect(deleting([1, 2], { id: 1 })).resolves.toBeUndefined();

  await expect(deleting([1, 2, 3], { where: { id: { exists: true } } })).rejects.toMatchObject(refused);
  await expect(deleting([1, 2, 3], { where: { id: { in: [1, 2, 3] } } })).rejects.toMatchObject(refused);
  await expect(deleting([1, 2, 3], { where: { id: { in: [1, 2] } } })).resolves.toBeUndefined();
  await expect(deleting([1], { where: { id: { equals: 9 } } })).resolves.toBeUndefined();

  await expect(deleting([1], { id: 1 }, 'update')).resolves.toBeUndefined();
}
