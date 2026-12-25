import { resolveOrgId } from '../resolve-org';
import { and, eq, inArray } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';

it('requires a current membership for a selected organization and never redirects a stale operation to a fallback wallet', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Disposable localhost database required');
  const owner = crypto.randomUUID(),
    stranger = crypto.randomUUID(),
    first = crypto.randomUUID(),
    other = crypto.randomUUID();
  try {
    await db.insert(user).values(
      [owner, stranger].map((id) => ({
        id,
        name: 'Synthetic',
        email: id + '@example.invalid',
      }))
    );
    await db
      .insert(organization)
      .values([first, other].map((id) => ({ id, name: 'Fixture', slug: id })));
    const createdAt = new Date('2026-01-01T10:00:00Z');
    await db.insert(member).values([
      { id: owner + '-b', userId: owner, organizationId: other, createdAt },
      { id: owner + '-a', userId: owner, organizationId: first, createdAt },
      {
        id: crypto.randomUUID(),
        userId: stranger,
        organizationId: other,
        createdAt,
      },
    ]);
    expect(await resolveOrgId(null, owner)).toBe(first);
    expect(await resolveOrgId(other, owner)).toBe(other);
    await db
      .delete(member)
      .where(and(eq(member.organizationId, other), eq(member.userId, owner)));
    await expect(resolveOrgId(other, owner)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(resolveOrgId(first, stranger)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(resolveOrgId('', owner)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(await resolveOrgId(other, stranger)).toBe(other);
    expect(await resolveOrgId(undefined, owner)).toBe(first);
    await db.delete(member).where(eq(member.userId, owner));
    await expect(resolveOrgId(null, owner)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  } finally {
    await db
      .delete(organization)
      .where(inArray(organization.id, [first, other]));
    await db.delete(user).where(inArray(user.id, [owner, stranger]));
  }
});
