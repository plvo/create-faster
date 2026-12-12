import { describe, expect, test } from 'bun:test';
import { META } from '@/__meta__';

/**
 * The runtime of Cloudflare refuses a PBKDF2 derivation above 100,000 iterations (payloadcms/payload#18274). Payload 3.90.0
 * to 3.92.x hash passwords with 600,000 and have no option to change it: 3.93.0 is the first release with
 * `auth.passwordHashIterations`, which the generated `payload.config.ts` sets (tests/integration/blueprint-cloudflare-payload-nextjs.test.ts).
 */
const FIRST_RELEASE_WITH_PASSWORD_HASH_ITERATIONS = '3.93.0';

const pinnedPayload = (): string => {
  const web = META.blueprints['cloudflare-payload-nextjs']?.context.apps.find((app) => app.appName === 'web');
  const version = web?.packageJson?.dependencies?.payload;
  if (typeof version !== 'string') throw new Error('the web app of cloudflare-payload-nextjs does not depend on payload');
  return version;
};

describe('the Payload release pinned by cloudflare-payload-nextjs', () => {
  test('has the option that sets the password hash iterations', () => {
    expect(
      Bun.semver.order(pinnedPayload(), FIRST_RELEASE_WITH_PASSWORD_HASH_ITERATIONS),
      `Payload ${pinnedPayload()} hashes passwords with 600,000 PBKDF2 iterations and cannot be told otherwise, so nobody can sign in on a deployed Worker (payloadcms/payload#18274)`,
    ).toBeGreaterThanOrEqual(0);
  });
});
