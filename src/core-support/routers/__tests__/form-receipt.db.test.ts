import installed from '../../../../indigo.config';
import { setSupportConfig } from '../../config';
import { escalateSupportChat } from '../../lib/chat-escalation';
import { withSupportFiles } from '../../lib/file-module';
import {
  withSupportFollowUps,
  withSupportOutboundDrafts,
  withSupportReads,
  withSupportStaffAlerts,
  withSupportTopics,
} from '../../lib/follow-up-module';
import { closeIdleChats } from '../../lib/idle-chats';
import { readSupportFile, uploadSupportFile } from '../../lib/private-files';
import { withStaffDrafts } from '../../lib/staff-draft-module';
import { resolveWidgetReply } from '../../lib/widget-response';
import coreSupport from '../../module.config';
import {
  saasSupportChatSessions as chats,
  saasSupportChatMessages as turns,
} from '../../schema/support-chat';
import { saasTicketMessages, saasTickets } from '../../schema/support-tickets';
import { supportRouter } from '../support';
import { supportChatRouter } from '../support-chat';
import { eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';

import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import { Role } from '@/core/policy';
import * as schema from '@/server/db/schema';

const calls = vi.hoisted(() => ({
  requestContext: vi.fn(),
  ticketFromChat:
    vi.fn<
      (
        input: Parameters<typeof escalateSupportChat>[1]
      ) => ReturnType<typeof escalateSupportChat>
    >(),
  chatSignal: vi.fn(),
  chatNotice: vi.fn(),
  staff: vi.fn(),
  customer: vi.fn(),
  toStaff: vi.fn(),
  toCustomer: vi.fn(),
  socket: vi.fn(),
  mail: vi.fn(),
  audit: vi.fn(),
}));
vi.mock('@/server/trpc', async () => {
  const { initTRPC } = await import('@trpc/server');
  const t = initTRPC.create();
  return {
    createTRPCContext: calls.requestContext,
    createTRPCRouter: t.router,
    publicProcedure: t.procedure,
    appealProcedure: t.procedure,
    protectedProcedure: t.procedure,
    sectionProcedure: () => t.procedure,
  };
});
vi.mock('@/core-support/deps', () => ({
  getSupportDeps: () => ({
    resolveOrgId: async (id: string) => id,
    createTicketFromChat: calls.ticketFromChat,
    broadcastEvent: calls.chatSignal,
    sendNotification: calls.chatNotice,
    lookupUsers: async () => new Map(),
  }),
}));
vi.mock('@/server/lib/notifications', () => ({
  sendBulkNotification: calls.staff,
  sendNotification: calls.customer,
}));
vi.mock('@/core-support/lib/email-notifications', () => ({
  notifyStaffNewTicket: calls.mail,
  notifyStaffCustomerReply: calls.toStaff,
  notifyCustomerStaffReply: calls.toCustomer,
}));
vi.mock('@/server/lib/ws', () => ({ broadcastToChannel: calls.socket }));
vi.mock('@/core/lib/infra/audit', () => ({ logAudit: calls.audit }));
vi.mock('@/core/lib/infra/redis', () => ({ getRequestRedis: () => null }));
vi.mock('@/core/lib/infra/rate-limit', () => ({
  checkRateLimit: async () => ({ allowed: true }),
}));
vi.mock('@/server/lib/resolve-org', () => ({
  resolveOrgId: async (id: string) => id,
}));

it('commits an owned ticket once, even when the response is lost, and refuses changed, foreign or fenced replays', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_(?:support_privacy_[a-f0-9]{32}|[0-9]{13}_[a-z0-9]{1,6})$/.test(
      url.pathname
    )
  )
    throw Error('Isolated support test database required');
  const client = createPostgresClient(url.href, { max: 5, onnotice: () => {} });
  const db = drizzle(client, { schema });
  const owner = crypto.randomUUID(),
    other = crypto.randomUUID(),
    org = crypto.randomUUID(),
    second = crypto.randomUUID(),
    site = crypto.randomUUID();
  const primaryBrowser = crypto.randomUUID(),
    secondBrowser = crypto.randomUUID(),
    otherBrowser = crypto.randomUUID();
  const actor = (
    id: string = owner,
    organization: string = org,
    siteId: string = site,
    banned = false
  ) =>
    supportRouter.createCaller({
      db,
      headers: new Headers(),
      session: {
        user: { id, banned },
        session: {
          id:
            id === other
              ? otherBrowser
              : organization === second
                ? secondBrowser
                : primaryBrowser,
        },
      },
      site: { id: siteId },
      activeOrganizationId: organization,
    } as never);
  try {
    // Only the base profile needs fixture DDL. An opted-in installation must
    // supply its own tables so a missing production migration still fails here.
    const profile = installed.find((module) => module.id === coreSupport.id);
    if (!profile) throw Error('Support module required');
    if (!profile.databaseMigrations?.length) {
      const fixture = withSupportTopics(
        withSupportStaffAlerts(
          withSupportReads(
            withSupportOutboundDrafts(
              withSupportFollowUps(
                withSupportFiles(withStaffDrafts(coreSupport))
              )
            )
          )
        )
      );
      await client.begin(async (tx) => {
        await tx.unsafe('SELECT pg_advisory_xact_lock(63109, 7251)');
        const [storage] = await tx.unsafe<{ present: boolean }[]>(
          "SELECT to_regclass('public.saas_support_topics') IS NOT NULL AS present"
        );
        if (storage?.present) return;
        for (const step of fixture.databaseMigrations ?? []) {
          const ddl = (
            await readFile(
              'src/core-support/database/' + step.id + '.sql',
              'utf8'
            )
          ).replaceAll('\r\n', '\n');
          if (
            Buffer.byteLength(ddl) !== step.bytes ||
            createHash('sha256').update(ddl).digest('hex') !== step.sha256
          )
            throw Error('Review support storage migration ' + step.id);
          for (const statement of ddl.split('--> statement-breakpoint'))
            await tx.unsafe(statement);
        }
      });
    }
    await db
      .insert(schema.organization)
      .values([org, second].map((id) => ({ id, name: 'Synthetic', slug: id })));
    await db.insert(schema.user).values(
      [owner, other].map((id) => ({
        id,
        name: 'Synthetic',
        email: id + '@example.invalid',
      }))
    );
    await db.insert(schema.session).values(
      [
        [primaryBrowser, owner, org],
        [secondBrowser, owner, second],
        [otherBrowser, other, org],
      ].map(([id, userId, activeOrganizationId]) => ({
        id,
        userId,
        activeOrganizationId,
        token: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 3600000),
      }))
    );
    const mainMembership = crypto.randomUUID();
    await db.insert(schema.member).values([
      {
        id: mainMembership,
        organizationId: org,
        userId: owner,
        createdAt: new Date('2026-01-01'),
      },
      {
        id: crypto.randomUUID(),
        organizationId: second,
        userId: owner,
        createdAt: new Date('2026-01-02'),
      },
      { id: crypto.randomUUID(), organizationId: org, userId: other },
    ]);
    const file = await uploadSupportFile(
      db,
      owner,
      { staff: false },
      Buffer.from('Synthetic support test'),
      'text/plain'
    );
    const input = {
      requestId: crypto.randomUUID(),
      topic: 'payment' as const,
      subject: 'Payment issue',
      body: 'Synthetic problem',
      fileId: file.id,
    };
    await expect(actor(other).create(input)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(calls.staff).not.toHaveBeenCalled();
    const results = await Promise.all([
      actor().create(input),
      actor().create(input),
      actor().create(input),
    ]);
    const id = results[0].id;
    expect(results).toEqual([{ id }, { id }, { id }]);
    const messages = await db
      .select()
      .from(saasTicketMessages)
      .where(eq(saasTicketMessages.ticketId, id))
      .limit(2);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.attachments).toEqual({ supportFile: file.id });
    const tickets = await db
      .select()
      .from(saasTickets)
      .where(inArray(saasTickets.organizationId, [org, second]))
      .limit(2);
    expect(tickets).toHaveLength(1);
    expect(await actor().topicAvailability()).toBe(true);
    const viewer = { owner, organization: org };
    const memberSession = crypto.randomUUID();
    await db.insert(schema.session).values({
      id: memberSession,
      userId: owner,
      activeOrganizationId: org,
      token: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 3600000),
    });
    const memberCaller = (
      siteId = site,
      headers = new Headers(),
      banned = false
    ) =>
      supportRouter.createCaller({
        db,
        headers,
        session: {
          user: { id: owner, banned },
          session: { id: memberSession },
        },
        activeOrganizationId: org,
        site: { id: siteId },
      } as never);
    const check = { viewer, refresh: crypto.randomUUID() };
    const { key } = await memberCaller().formStatus(check);
    const status = { ...check, attempt: { key, requestId: input.requestId } };
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(await memberCaller().formStatus(status)).toEqual({ id, key });
    expect(
      await memberCaller(site, new Headers(), true).formStatus(status)
    ).toEqual({ id, key });
    expect(
      await memberCaller().create({ ...input, viewer, formKey: key })
    ).toEqual({ id });
    const alternate = memberCaller(crypto.randomUUID());
    await expect(alternate.formStatus(status)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const alternateKey = (await alternate.formStatus(check)).key;
    expect(
      await alternate.formStatus({
        ...check,
        attempt: { key: alternateKey, requestId: input.requestId },
      })
    ).toEqual({ id: null, key: alternateKey });
    await expect(
      memberCaller(site, new Headers({ 'x-api-key': 'synthetic' })).formStatus(
        status
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(actor(other).formStatus(status)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await db
      .update(schema.session)
      .set({ activeOrganizationId: second })
      .where(eq(schema.session.id, memberSession));
    await expect(memberCaller().formStatus(status)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const { supportFileResponse } = await import('../../lib/file-response');
    const endpoint = 'http://localhost/api/support/file?id=' + file.id;
    calls.requestContext.mockReturnValue({
      db,
      session: { user: { id: owner }, session: { id: memberSession } },
      activeOrganizationId: org,
    });
    const getFile = () => supportFileResponse(new Request(endpoint));
    expect((await getFile()).status).toBe(404);
    await db
      .update(schema.session)
      .set({ activeOrganizationId: org })
      .where(eq(schema.session.id, memberSession));
    expect(await (await getFile()).text()).toBe('Synthetic support test');
    for (const headers of [
      new Headers({ authorization: 'test' }),
      new Headers({ 'x-api-key': 'test' }),
    ]) {
      expect(
        (await supportFileResponse(new Request(endpoint, { headers }))).status
      ).toBe(404);
    }
    await db.delete(schema.session).where(eq(schema.session.id, memberSession));
    expect((await getFile()).status).toBe(404);
    const staleUpload = new Request(endpoint, {
      method: 'POST',
      headers: {
        origin: 'http://localhost',
        'x-support-file': '1',
        'content-type': 'text/plain',
        'content-length': '4',
      },
      body: 'test',
    });
    expect((await supportFileResponse(staleUpload)).ok).toBe(false);
    expect(staleUpload.bodyUsed).toBe(false);
    let verified = 0;
    await expect(
      uploadSupportFile(
        db,
        owner,
        { staff: false },
        Buffer.from('test'),
        'text/plain',
        org,
        async () => {
          if (++verified === 2) throw Error('expired before commit');
        }
      )
    ).rejects.toThrow('expired before commit');
    const [orphan] = await client.unsafe(
      'SELECT count(*)::int AS n FROM public.saas_support_files WHERE uploader_id=$1 AND message_id IS NULL',
      [owner]
    );
    expect(orphan?.n).toBe(0);

    await expect(memberCaller().formStatus(status)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      memberCaller().create({ ...input, viewer, formKey: key })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await actor().get({ id, viewer })).topic).toBe('payment');
    expect((await actor().list({ viewer })).results).toHaveLength(1);
    expect(await actor().create({ ...input, viewer })).toEqual({ id });
    for (const changed of [actor(other), actor(owner, second)]) {
      await expect(changed.list({ viewer })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(changed.get({ id, viewer })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(
        changed.create({
          ...input,
          requestId: crypto.randomUUID(),
          fileId: undefined,
          viewer,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect((await actor().list({})).results).toEqual([
      expect.objectContaining({ id, topic: 'payment' }),
    ]);
    await expect(actor(other).get({ id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    for (const changed of [
      { topic: 'image' as const },
      { topic: undefined },
      { priority: 'urgent' as const },
      { subject: 'Changed' },
      { body: 'Changed' },
      { fileId: undefined },
      { fileId: crypto.randomUUID() },
    ])
      await expect(
        actor().create({ ...input, ...changed })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    for (const foreign of [
      actor(other),
      actor(owner, second),
      actor(owner, org, crypto.randomUUID()),
    ])
      await expect(foreign.create(input)).rejects.toMatchObject({
        code: 'CONFLICT',
      });
    // The request had already authenticated when moderation changed the account.
    const beforeBan = actor();
    await db
      .update(schema.user)
      .set({ banned: true })
      .where(eq(schema.user.id, owner));
    try {
      expect(await beforeBan.create(input)).toEqual({ id });
      await expect(
        beforeBan.create({
          ...input,
          requestId: crypto.randomUUID(),
          fileId: undefined,
        })
      ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
      await expect(
        beforeBan.provideFeedback({
          ticketId: id,
          seen: { status: 'open', latest: null },
          satisfaction: 'positive',
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(calls.staff).toHaveBeenCalledOnce();
    } finally {
      await db
        .update(schema.user)
        .set({ banned: false })
        .where(eq(schema.user.id, owner));
    }
    const appeal = actor(owner, org, site, true);
    expect(await appeal.create(input)).toEqual({ id });
    await expect(
      appeal.create({
        ...input,
        requestId: crypto.randomUUID(),
        fileId: undefined,
      })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    await db
      .update(saasTickets)
      .set({ status: 'closed' })
      .where(eq(saasTickets.id, id));
    expect(await actor().create(input)).toEqual({ id });
    expect(
      await db
        .select({ status: saasTickets.status })
        .from(saasTickets)
        .where(eq(saasTickets.id, id))
        .limit(1)
    ).toEqual([{ status: 'closed' }]);
    expect(calls.staff).toHaveBeenCalledOnce();
    expect(calls.audit).toHaveBeenCalledOnce();
    expect(calls.mail).toHaveBeenCalledOnce();
    const plain = {
      ...input,
      topic: undefined,
      requestId: crypto.randomUUID(),
      fileId: undefined,
    };
    const first = await actor().create(plain);
    expect(first.id).not.toBe(id);
    expect(await actor().create(plain)).toEqual(first);
    const ticketId = first.id;
    const siteActor = (siteId: string) => actor(owner, org, siteId);
    const sid = crypto.randomUUID();
    await db
      .update(schema.user)
      .set({ role: Role.ADMIN })
      .where(eq(schema.user.id, other));
    await db.insert(schema.session).values({
      id: sid,
      userId: other,
      token: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 3600000),
    });
    const operatorContext = {
      db,
      headers: new Headers(),
      session: { user: { id: other }, session: { id: sid } },
      site: { id: site },
    } as never;
    const operator = supportRouter.createCaller(operatorContext);
    expect((await operator.adminGet({ id })).topic).toBe('payment');
    expect((await operator.adminGet({ id: ticketId })).topic).toBeNull();
    const filtered = await operator.adminList({ topic: 'payment' });
    expect(filtered.topics).toBe(true);
    expect(filtered.results.filter((t) => t.organizationId === org)).toEqual([
      expect.objectContaining({ id, topic: 'payment' }),
    ]);
    expect(
      (await operator.adminList({ topic: 'image' })).results.some(
        (t) => t.id === id
      )
    ).toBe(false);
    await expect(
      actor().create({ ...plain, topic: 'general' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // Concurrent tabs on the same visitor must converge without joining different owners.
    const sharedVisitor = crypto.randomUUID();
    try {
      const startFor = (id: string | null) =>
        supportChatRouter
          .createCaller({
            db,
            headers: new Headers(),
            session: id
              ? {
                  user: { id },
                  session: { id: id === owner ? primaryBrowser : otherBrowser },
                }
              : null,
            activeOrganizationId: id ? org : null,
          } as never)
          .startSession({ visitorId: sharedVisitor });
      const opened = await Promise.all([
        startFor(null),
        startFor(null),
        startFor(owner),
        startFor(owner),
        startFor(other),
      ]);
      const [guest, secondGuest, firstMember, secondMember, otherMember] =
        opened;
      expect(guest.id).toBe(secondGuest.id);
      expect(firstMember.id).toBe(secondMember.id);
      expect(new Set([guest.id, firstMember.id, otherMember.id]).size).toBe(3);
      expect(opened.filter((row) => !row.resumed)).toHaveLength(3);
      await db.insert(turns).values({
        id: crypto.randomUUID(),
        sessionId: firstMember.id,
        role: 'user',
        body: 'Only the first member',
      });
      expect((await startFor(owner)).messages).toHaveLength(1);
      const credentials = {
        sessionId: firstMember.id,
        visitorId: sharedVisitor,
      };
      const current = (
        sessionId = primaryBrowser,
        activeOrganizationId = org
      ) =>
        supportChatRouter.createCaller({
          db,
          headers: new Headers(),
          session: { user: { id: owner }, session: { id: sessionId } },
          activeOrganizationId,
        } as never);
      const forbidden = { code: 'FORBIDDEN' };
      const stale = current(crypto.randomUUID());
      await expect(stale.refreshSession(credentials)).rejects.toMatchObject(
        forbidden
      );
      await expect(
        stale.startSession({ visitorId: sharedVisitor })
      ).rejects.toMatchObject(forbidden);
      await expect(
        current(primaryBrowser, second).getSession(credentials)
      ).rejects.toMatchObject(forbidden);
      await expect(
        stale.setEmail({ ...credentials, email: 'ignored@example.invalid' })
      ).rejects.toMatchObject(forbidden);
      await expect(stale.close(credentials)).rejects.toMatchObject(forbidden);
      const beforeRestriction = current();
      await db
        .update(schema.user)
        .set({ banned: true })
        .where(eq(schema.user.id, owner));
      try {
        await expect(
          beforeRestriction.refreshSession(credentials)
        ).rejects.toMatchObject(forbidden);
        await expect(
          beforeRestriction.startSession({ visitorId: sharedVisitor })
        ).rejects.toMatchObject(forbidden);
        await expect(
          beforeRestriction.sendMessage({ ...credentials, body: 'Declined' })
        ).rejects.toMatchObject(forbidden);
        await expect(
          beforeRestriction.escalate(credentials)
        ).rejects.toMatchObject(forbidden);
      } finally {
        await db
          .update(schema.user)
          .set({ banned: false })
          .where(eq(schema.user.id, owner));
      }
      // Switch the selected organization between reading the transcript and committing a ticket.
      calls.ticketFromChat.mockImplementationOnce(async (params) => {
        await db
          .update(schema.session)
          .set({ activeOrganizationId: second })
          .where(eq(schema.session.id, primaryBrowser));
        return escalateSupportChat(db, params);
      });
      try {
        await expect(current().escalate(credentials)).rejects.toMatchObject(
          forbidden
        );
        expect(calls.ticketFromChat).toHaveBeenCalledOnce();
        expect(
          await db
            .select({ id: saasTickets.id })
            .from(saasTickets)
            .where(eq(saasTickets.chatSessionId, firstMember.id))
            .limit(1)
        ).toEqual([]);
      } finally {
        await db
          .update(schema.session)
          .set({ activeOrganizationId: org })
          .where(eq(schema.session.id, primaryBrowser));
      }
      expect(await current().refreshSession(credentials)).toMatchObject({
        status: 'ai_active',
        messages: [{ body: 'Only the first member' }],
      });
      expect((await startFor(other)).messages).toEqual([]);
      expect((await startFor(null)).messages).toEqual([]);
      await db
        .update(chats)
        .set({ status: 'closed' })
        .where(eq(chats.id, firstMember.id));
      const [replacement, retry] = await Promise.all([
        startFor(owner),
        startFor(owner),
      ]);
      expect(replacement.id).not.toBe(firstMember.id);
      expect(replacement.id).toBe(retry.id);
      expect(replacement.messages).toEqual([]);
      expect(retry.messages).toEqual([]);
      expect(
        await db
          .select({ id: chats.id })
          .from(chats)
          .where(eq(chats.visitorId, sharedVisitor))
          .limit(5)
      ).toHaveLength(4);
    } finally {
      await db.delete(chats).where(eq(chats.visitorId, sharedVisitor));
    }
    const live = supportChatRouter.createCaller(operatorContext);
    const noticeId = crypto.randomUUID();
    const widgetBrowserId = crypto.randomUUID();
    try {
      await db.insert(chats).values({
        id: noticeId,
        userId: owner,
        visitorId: widgetBrowserId,
        status: 'agent_active',
      });
      const request = {
        sessionId: noticeId,
        requestId: crypto.randomUUID(),
        body: 'Private support text',
      };
      await Promise.all([live.adminReply(request), live.adminReply(request)]);
      expect(calls.chatNotice).toHaveBeenCalledOnce();
      expect(calls.chatNotice).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: owner,
          actionUrl: '/account/support?chat=' + noticeId,
        })
      );
      const payload = JSON.stringify(calls.chatNotice.mock.calls);
      expect(payload).not.toContain(request.body);
      expect(payload).not.toContain(widgetBrowserId);
      await live.adminClose({ sessionId: noticeId });
      const read = (id: string, visitorId: string) =>
        supportChatRouter
          .createCaller({
            db,
            headers: new Headers(),
            session: {
              user: { id },
              session: { id: id === owner ? primaryBrowser : otherBrowser },
            },
            activeOrganizationId: org,
          } as never)
          .refreshSession({ sessionId: noticeId, visitorId, memberOnly: true });
      await expect(read(owner, crypto.randomUUID())).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(read(other, widgetBrowserId)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(await read(owner, widgetBrowserId)).toMatchObject({
        status: 'closed',
        messages: [{ body: request.body }],
      });
    } finally {
      await db.delete(chats).where(eq(chats.id, noticeId));
    }
    const erasing = crypto.randomUUID(),
      privateId = crypto.randomUUID(),
      turnId = crypto.randomUUID();
    await db.insert(schema.user).values({
      id: erasing,
      name: 'Synthetic',
      email: erasing + '@example.invalid',
    });
    try {
      const browser = { sessionId: privateId, visitorId: crypto.randomUUID() };
      await db.insert(chats).values({
        id: privateId,
        visitorId: browser.visitorId,
        createdAt: new Date('2026-01-01T10:00:00Z'),
        userId: erasing,
      });
      await db.insert(turns).values({
        id: turnId,
        sessionId: privateId,
        role: 'user',
        body: 'Private question',
        createdAt: new Date('2026-01-01T11:00:00Z'),
      });
      const erasingBrowser = crypto.randomUUID();
      await db.insert(schema.session).values({
        id: erasingBrowser,
        userId: erasing,
        token: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 3600000),
      });
      const customerChat = supportChatRouter.createCaller({
        db,
        headers: new Headers(),
        session: { user: { id: erasing }, session: { id: erasingBrowser } },
      } as never);
      expect(
        (await customerChat.refreshSession(browser)).messages
      ).toHaveLength(1);
      expect((await live.adminGet({ id: privateId })).messages).toHaveLength(1);
      const late = resolveWidgetReply(
        db,
        privateId,
        turnId,
        async (messages) => {
          expect(messages).toEqual([
            { role: 'user', body: 'Private question' },
          ]);
          await blockUserWrites(db, erasing);
          return 'Late answer';
        }
      );
      await expect(late).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      const old = new Date('2026-01-01T12:00:00Z');
      const cutoff = new Date('2026-01-02T12:00:00Z');
      const freshId = crypto.randomUUID(),
        staleId = crypto.randomUUID(),
        lockedId = crypto.randomUUID(),
        requestedId = crypto.randomUUID(),
        humanId = crypto.randomUUID(),
        linkedId = crypto.randomUUID();
      const keys = [freshId, staleId, lockedId, requestedId, humanId, linkedId];
      try {
        await db.insert(chats).values(
          keys.map((id) => ({
            id,
            visitorId: crypto.randomUUID(),
            createdAt: old,
            status: id === humanId ? 'agent_active' : 'ai_active',
            ticketId: id === linkedId ? ticketId : null,
            metadata: id === requestedId ? { followUpConfirmed: true } : null,
          }))
        );
        await db.insert(turns).values([
          {
            sessionId: freshId,
            role: 'user',
            body: 'At cutoff',
            createdAt: cutoff,
          },
          { sessionId: staleId, role: 'user', body: 'Old', createdAt: old },
        ]);
        await db.transaction(async (tx) => {
          await tx
            .select({ id: chats.id })
            .from(chats)
            .where(eq(chats.id, lockedId))
            .limit(1)
            .for('update');
          expect(await closeIdleChats(db, cutoff)).toBe(1);
          await tx.insert(turns).values({
            sessionId: lockedId,
            role: 'user',
            body: 'Sending',
            createdAt: new Date(cutoff.getTime() + 1),
          });
        });
        expect(await closeIdleChats(db, cutoff)).toBe(0);
        const closedChats = await db
          .select({ id: chats.id, status: chats.status })
          .from(chats)
          .where(inArray(chats.id, keys))
          .limit(6);
        expect(
          closedChats.filter((c) => c.status === 'closed').map((c) => c.id)
        ).toEqual([staleId]);
      } finally {
        await db.delete(chats).where(inArray(chats.id, keys));
      }
      await expect(customerChat.refreshSession(browser)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(
        customerChat.startSession({ visitorId: browser.visitorId })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await expect(
        customerChat.sendMessage({ ...browser, body: 'Again' })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await expect(customerChat.close(browser)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(live.adminGet({ id: privateId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(
        (await live.adminList({ status: 'ai_active' })).results.map((r) => r.id)
      ).not.toContain(privateId);
      await expect(
        live.adminReply({ sessionId: privateId, body: 'New reply' })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await expect(
        live.adminClose({ sessionId: privateId })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(
        await db
          .select({ id: turns.id })
          .from(turns)
          .where(eq(turns.sessionId, privateId))
          .limit(2)
      ).toEqual([{ id: turnId }]);
    } finally {
      await db.delete(chats).where(eq(chats.id, privateId));
      await db.delete(schema.user).where(eq(schema.user.id, erasing));
    }
    const chatId = crypto.randomUUID(),
      oldId = crypto.randomUUID(),
      secret = crypto.randomUUID();
    try {
      await db.insert(chats).values(
        [chatId, oldId].map((id) => ({
          id,
          visitorId: secret,
          status: 'escalated',
          email: 'reply@example.test',
          metadata: { followUpConfirmed: id === chatId, secret },
        }))
      );
      await db.insert(turns).values(
        Array.from({ length: 201 }, (_, i) => ({
          sessionId: chatId,
          body: String(i),
          role: 'user',
          createdAt: new Date(1000000000 + i),
          metadata: { secret },
        }))
      );
      const queue = async () => live.adminList({ status: 'follow_up' });
      const active = await queue();
      expect(active.results.map((s) => s.id)).toEqual([chatId]);
      expect(active.results[0]).toMatchObject({
        emailRequested: true,
        email: 'reply@example.test',
        lastMessage: { body: '200' },
      });
      expect(JSON.stringify(active)).not.toContain(secret);
      const thread = await live.adminGet({ id: chatId });
      expect(thread.hasEarlier).toBe(true);
      expect(thread.messages[0]?.body).toBe('1');
      expect(thread.messages.at(-1)?.body).toBe('200');
      expect(JSON.stringify(thread)).not.toContain(secret);
      const visitor = supportChatRouter.createCaller({
        db,
        headers: new Headers(),
        session: null,
      } as never);
      const credentials = { sessionId: chatId, visitorId: secret };
      const newest = await visitor.refreshSession(credentials);
      expect(newest.hasEarlier).toBe(true);
      expect(newest.messages).toEqual(thread.messages);
      const before = newest.messages[0]?.id;
      if (!before) throw Error('Expected chat boundary');
      const earlier = await visitor.refreshSession({ ...credentials, before });
      expect(earlier.hasEarlier).toBe(false);
      expect(earlier.messages.map((m) => m.body)).toEqual(['0']);
      expect(JSON.stringify(earlier)).not.toContain(secret);
      expect((await live.adminGet({ id: chatId, before })).messages).toEqual(
        earlier.messages
      );
      await expect(
        visitor.refreshSession({
          ...credentials,
          before,
          visitorId: crypto.randomUUID(),
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        live.refreshSession({ ...credentials, before })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await db.insert(turns).values({
        sessionId: oldId,
        role: 'user',
        body: 'Another chat',
        createdAt: new Date(1),
      });
      expect((await live.adminGet({ id: oldId, before })).messages).toEqual([]);
      expect(
        (
          await visitor.refreshSession({
            ...credentials,
            sessionId: oldId,
            before,
          })
        ).messages
      ).toEqual([]);
      // Keep sub-millisecond instants and exact ties on either side of the cursor.
      const ids = Array.from({ length: 3 }, () => crypto.randomUUID()).sort();
      const [first, anchor, previous] = ids;
      if (!first || !anchor || !previous) throw Error('Expected synthetic ids');
      await db.insert(turns).values(
        ids.map((id) => ({
          id,
          sessionId: oldId,
          role: 'user',
          body: 'Same millisecond',
        }))
      );
      await db
        .update(turns)
        .set({ createdAt: sql`timestamp '2026-01-01 01:02:03.123456'` })
        .where(inArray(turns.id, ids));
      await db
        .update(turns)
        .set({ createdAt: sql`timestamp '2026-01-01 01:02:03.123455'` })
        .where(eq(turns.id, previous));
      const tied = await live.adminGet({ id: oldId, before: anchor });
      expect(tied.messages.map((m) => m.id).slice(-2)).toEqual([
        previous,
        first,
      ]);
      expect(await live.adminGet({ id: oldId })).toMatchObject({
        emailRequested: false,
        email: null,
      });
      const send = {
        ...credentials,
        body: 'My chat',
        requestId: crypto.randomUUID(),
      };
      calls.chatSignal.mockClear();
      const customers = await Promise.all(
        Array.from({ length: 3 }, () => visitor.sendMessage(send))
      );
      expect(new Set(customers.map((r) => r.userMessageId)).size).toBe(1);
      expect(calls.chatSignal).toHaveBeenCalledTimes(2);
      for (const changed of [{ body: 'Changed' }, { sessionId: oldId }]) {
        await expect(
          visitor.sendMessage({ ...send, ...changed })
        ).rejects.toMatchObject({ code: 'CONFLICT' });
      }
      await expect(
        visitor.sendMessage({ ...send, visitorId: 'wrong' })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        live.adminReply({
          requestId: send.requestId,
          sessionId: chatId,
          body: send.body,
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      const seen = {
        status: thread.status,
        latest: thread.messages.at(-1)?.id ?? null,
        ticketId: thread.ticketId,
        emailRequested: thread.emailRequested,
      };
      await expect(
        live.adminClose({ sessionId: chatId, seen })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(
        live.adminReply({
          sessionId: chatId,
          body: 'Stale',
          seen,
          requestId: crypto.randomUUID(),
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      const updated = { ...seen, latest: customers[0]?.userMessageId ?? null };
      await expect(
        live.adminClose({
          sessionId: chatId,
          seen: { ...updated, emailRequested: false },
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      const reply = {
        seen: updated,
        sessionId: chatId,
        body: 'Here',
        requestId: crypto.randomUUID(),
      };
      const answers = await Promise.all(
        Array.from({ length: 3 }, () => live.adminReply(reply))
      );
      expect(new Set(answers.map((r) => r.id)).size).toBe(1);
      await expect(
        live.adminReply({ ...reply, body: 'Changed' })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      const history = await visitor.refreshSession(credentials);
      expect(history.messages.filter((r) => r.body === 'Here')).toHaveLength(1);
      expect(history.messages.filter((r) => r.body === send.body)).toHaveLength(
        1
      );
      expect(JSON.stringify(history)).not.toContain('chatAttempt');
      expect(calls.chatSignal).toHaveBeenCalledTimes(4);
      expect((await queue()).results[0]?.status).toBe('agent_active');
      await expect(
        live.adminClose({ sessionId: chatId, seen: updated })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await live.adminClose({
        sessionId: chatId,
        seen: {
          ...updated,
          status: 'agent_active',
          latest: answers[0]?.id ?? null,
        },
      });
      expect(await live.adminReply(reply)).toEqual(answers[0]);
      expect((await visitor.sendMessage(send)).userMessageId).toBe(
        customers[0]?.userMessageId
      );
      expect(calls.chatSignal).toHaveBeenCalledTimes(5);
      await expect(
        visitor.sendMessage({ ...send, requestId: crypto.randomUUID() })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect((await queue()).total).toBe(0);
    } finally {
      await db.delete(chats).where(inArray(chats.id, [chatId, oldId]));
    }
    const before = await operator.adminGet({ id: ticketId });
    const oldSeen = {
      status: 'open' as const,
      latest: before.messages.at(-1)?.id ?? null,
    };
    const upload = await uploadSupportFile(
      db,
      owner,
      { staff: false, ticketId },
      Buffer.from('Synthetic attachment'),
      'text/plain'
    );
    const customer = {
      ticketId,
      body: 'My update',
      seen: oldSeen,
      requestId: crypto.randomUUID(),
      fileId: upload.id,
    };
    const browserKey = (await actor().get({ id: ticketId })).browserKey;
    if (!browserKey) throw Error('Missing reply scope');
    const lookup = {
      ticketId,
      requestId: customer.requestId,
      browserKey,
      refresh: crypto.randomUUID(),
    };
    const statusOfReply = () => actor().replyStatus(lookup);
    expect(await statusOfReply()).toEqual({ delivered: false });
    const wrong = '0'.repeat(64);
    await expect(
      actor().reply({ ...customer, browserKey: wrong })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      actor().close({ ticketId, seen: oldSeen, browserKey: wrong })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const switched = actor(owner, second);
    await expect(
      actor().reply({ ...customer, seen: { ...oldSeen, latest: null } })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(memberCaller().get({ id: ticketId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(memberCaller().list({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(memberCaller().reply(customer)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(memberCaller().create(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(switched.get({ id: ticketId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(switched.reply(customer)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      readSupportFile(db, owner, file.id, second)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      uploadSupportFile(
        db,
        owner,
        { staff: false, ticketId },
        Buffer.from('other'),
        'text/plain',
        second
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(
      (await readSupportFile(db, owner, file.id, org)).content.toString()
    ).toBe('Synthetic support test');
    const reply = () => actor().reply({ ...customer, browserKey });
    await Promise.all([reply(), reply(), reply()]);
    expect(await statusOfReply()).toEqual({ delivered: true });
    expect(await actor().replyStatus({ ...lookup, ticketId: id })).toEqual({
      delivered: false,
    });
    await expect(actor(other).replyStatus(lookup)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(memberCaller().replyStatus(lookup)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const another = siteActor(crypto.randomUUID());
    const alternateBrowser = (await another.get({ id: ticketId })).browserKey;
    if (!alternateBrowser) throw Error('Missing second scope');
    await expect(another.replyStatus(lookup)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(
      await another.replyStatus({ ...lookup, browserKey: alternateBrowser })
    ).toEqual({ delivered: false });
    await expect(actor().reply(customer)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(calls.staff).toHaveBeenCalledTimes(3);
    expect(calls.toStaff).not.toHaveBeenCalled();
    await expect(actor(other).reply(customer)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    for (const change of [{ fileId: undefined }, { body: 'different' }])
      await expect(
        actor().reply({ ...customer, browserKey, ...change })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      siteActor(crypto.randomUUID()).reply(customer)
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      operator.changeStatus({ ticketId, status: 'closed', seen: oldSeen })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const get = () => actor().get({ id: ticketId });
    const updated = await get();
    const inbox = async () => (await actor().list({})).inbox;
    const queue = async () =>
      (await operator.adminList({ unread: true })).results.map((t) => t.id);
    expect(await queue()).toContain(ticketId);
    expect((await inbox())?.total).toBe(0);
    const team = async () => (await operator.adminList({})).teamInbox;
    const pending = await team();
    if (!pending?.revision) throw Error('Missing pending team');
    expect(pending.total).toBe(2);
    const staffUnread = (await operator.adminGet({ id: ticketId }))
      .unreadMessage;
    if (!staffUnread || !oldSeen.latest) throw Error('Expected staff marker');
    expect(
      await operator.adminMarkRead({ ticketId, messageId: oldSeen.latest })
    ).toEqual({ changed: false });
    expect(
      await operator.adminMarkRead({ ticketId, messageId: staffUnread })
    ).toEqual({ changed: true });
    await reply();
    expect(await queue()).not.toContain(ticketId);
    await expect(
      operator.adminMarkAllRead({ revision: pending.revision })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const rest = await team();
    if (!rest?.revision) throw Error('Missing remaining team marker');
    expect(rest.total).toBe(1);
    expect(
      await operator.adminMarkAllRead({ revision: rest.revision })
    ).toEqual({ changed: 1 });
    expect(await team()).toEqual({ total: 0, revision: null });
    expect(await queue()).toHaveLength(0);
    expect(updated.messages).toHaveLength(2);
    expect(updated.messages.at(-1)?.attachments).toEqual({
      supportFile: upload.id,
    });
    expect(updated.status).toBe('awaiting_admin');
    const seen = {
      status: 'awaiting_admin' as const,
      latest: updated.messages.at(-1)?.id ?? null,
    };
    const body = 'Synthetic response';
    const draft = await operator.adminDraft({
      ticketId,
      body,
      action: 'save',
      expected: null,
    });
    if (!draft.revision) throw Error('Missing test draft');
    const send = {
      ticketId,
      body,
      draftRevision: draft.revision,
      requestId: crypto.randomUUID(),
      statusAfter: 'closed' as const,
      seen,
    };
    await expect(
      operator.adminReply({
        ...send,
        seen: { ...seen, latest: oldSeen.latest },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      operator.adminReply({ ...send, fileId: upload.id })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(
      (await operator.adminGet({ id: ticketId })).staffDraft.draft?.revision
    ).toBe(draft.revision);
    expect((await get()).messages).toHaveLength(2);
    const staff = () => operator.adminReply(send);
    await Promise.all([staff(), staff(), staff()]);
    await expect(
      operator.adminReply({ ...send, statusAfter: 'resolved' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      operator.adminReply({ ...send, draftRevision: undefined })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(calls.customer).toHaveBeenCalledOnce();
    expect(calls.toCustomer).toHaveBeenCalledOnce();
    await reply();
    expect(calls.toStaff).not.toHaveBeenCalled();
    const closed = await operator.adminGet({ id: ticketId });
    expect(closed.status).toBe('closed');
    expect(closed.closedAt).toBeTruthy();
    expect(closed.staffDraft.draft).toBeNull();
    expect(closed.messages).toHaveLength(3);
    expect(closed.messages.at(-1)?.body).toBe(body);
    expect(closed.messages.at(-1)?.attachments).toBeNull();
    expect(await statusOfReply()).toEqual({ delivered: true });
    expect(JSON.stringify(closed.messages)).not.toContain('supportBrowser');
    expect(JSON.stringify((await get()).messages)).not.toContain(
      'supportBrowser'
    );
    expect(JSON.stringify(closed.messages)).not.toContain('supportReply');
    expect(JSON.stringify((await get()).messages)).not.toContain(
      'supportReply'
    );
    await vi.waitFor(() => expect(calls.socket).toHaveBeenCalledTimes(2));
    expect(JSON.stringify(calls.socket.mock.calls)).not.toContain(body);
    const newest = closed.messages.at(-1)?.id ?? null;
    if (!newest) throw Error('Missing latest');
    const read = { ticketId, messageId: newest };
    const initial = await inbox();
    if (!initial?.revision) throw Error('Missing customer marker');
    expect(initial.total).toBe(1);
    const scope = { owner, organization: org };
    expect(await actor().unreadCount(scope)).toBe(1);
    await expect(actor(other).unreadCount(scope)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(actor(owner, second).unreadCount(scope)).rejects.toMatchObject(
      { code: 'FORBIDDEN' }
    );
    expect(
      await actor(owner, second).unreadCount({ ...scope, organization: second })
    ).toBe(0);
    expect((await get()).unreadMessage).toBe(newest);
    expect(
      (await actor().list({})).results.find((t) => t.id === ticketId)?.hasUnread
    ).toBe(true);
    await expect(actor(other).markRead(read)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(actor(owner, second).markRead(read)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(
      await actor(other).markAllRead({ revision: initial.revision })
    ).toEqual({ changed: 0 });
    expect(
      await actor().markRead({ ticketId, messageId: oldSeen.latest })
    ).toEqual({ changed: false });
    expect(await actor().markRead(read)).toEqual({ changed: true });
    await staff();
    expect(await inbox()).toEqual({ total: 0, revision: null });
    expect(await actor().unreadCount(scope)).toBe(0);
    expect((await get()).unreadMessage).toBeNull();
    await operator.changeStatus({
      ticketId: id,
      status: 'open',
      seen: {
        status: 'closed',
        latest: (await actor().get({ id })).messages.at(-1)?.id ?? null,
      },
    });
    await operator.adminReply({
      ticketId: id,
      requestId: crypto.randomUUID(),
      body: 'Another answer',
    });
    const newer = await inbox();
    if (!newer?.revision) throw Error('Missing newer marker');
    expect(await actor().markAllRead({ revision: initial.revision })).toEqual({
      changed: 0,
    });
    expect(await actor().markAllRead({ revision: newer.revision })).toEqual({
      changed: 1,
    });
    expect((await inbox())?.total).toBe(0);
    await operator.changeStatus({
      ticketId,
      status: 'resolved',
      seen: { status: 'closed', latest: newest },
    });
    await staff();
    expect((await get()).status).toBe('resolved');
    const fresh = { ticketId, body: 'Next', requestId: crypto.randomUUID() };
    const resolved = { status: 'resolved' as const, latest: newest };
    const feedback = {
      ticketId,
      seen: resolved,
      satisfaction: 'positive' as const,
    };
    await expect(actor().reply(fresh)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(
      uploadSupportFile(
        db,
        owner,
        { staff: false, ticketId },
        Buffer.from('attachment'),
        'text/plain'
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(actor(other).provideFeedback(feedback)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      actor().provideFeedback({
        ...feedback,
        seen: { ...resolved, latest: null },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      actor().provideFeedback({ ...feedback, browserKey: wrong })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await actor().provideFeedback({ ...feedback, browserKey });
    await actor().provideFeedback(feedback);
    await expect(
      actor().provideFeedback({ ...feedback, satisfaction: 'negative' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      actor().provideFeedback({ ...feedback, comment: 'Different' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      memberCaller().provideFeedback(feedback)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await get()).satisfaction).toBe('positive');
    await operator.changeStatus({
      ticketId,
      status: 'awaiting_user',
      seen: resolved,
    });
    await expect(actor().provideFeedback(feedback)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await actor().reply(fresh);
    expect(calls.toStaff).toHaveBeenCalledOnce();
    await staff();
    await actor().reply({ ...fresh, requestId: crypto.randomUUID() });
    expect(calls.toStaff).toHaveBeenCalledOnce();
    await db.execute(
      sql`UPDATE public.saas_support_staff_alerts SET claimed_at=clock_timestamp()-interval '61 minutes' WHERE ticket_id=${ticketId}`
    );
    const previous = {
      status: 'awaiting_admin' as const,
      latest: (await get()).messages.at(-1)?.id ?? null,
    };
    expect(await get()).toMatchObject({
      status: 'awaiting_admin',
      closedAt: null,
      resolvedAt: null,
    });
    await Promise.all(
      Array.from({ length: 5 }, () =>
        actor().reply({ ...fresh, requestId: crypto.randomUUID() })
      )
    );
    expect(calls.toStaff).toHaveBeenCalledTimes(2);
    expect(() => setSupportConfig({ staffEmailWindowMinutes: 1441 })).toThrow();
    setSupportConfig({ staffEmailWindowMinutes: 0 });
    try {
      await actor().reply({ ...fresh, requestId: crypto.randomUUID() });
      expect(calls.toStaff).toHaveBeenCalledTimes(3);
    } finally {
      setSupportConfig({});
    }
    await actor().reply(fresh);
    await expect(
      actor().reply({ ...fresh, requestId: crypto.randomUUID() })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    const beforeClose = await get();
    expect(beforeClose.messages).toHaveLength(11);
    await expect(
      actor().close({ ticketId, seen: previous })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const close = {
      ticketId,
      seen: {
        status: 'awaiting_admin' as const,
        latest: beforeClose.messages.at(-1)?.id ?? null,
      },
    };
    await expect(actor(other).close(close)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      actor().provideFeedback({ ...feedback, seen: close.seen })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(switched.close(close)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(memberCaller().close(close)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await Promise.all([actor().close(close), actor().close(close)]);
    expect((await get()).status).toBe('closed');
    await actor().reply(fresh);
    const closedFeedback = {
      ...feedback,
      seen: { ...close.seen, status: 'closed' as const },
    };
    await expect(
      switched.provideFeedback(closedFeedback)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await actor().provideFeedback(closedFeedback);
    await db.delete(schema.member).where(eq(schema.member.id, mainMembership));
    await expect(actor().get({ id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(actor().create(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(actor().reply(customer)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      readSupportFile(db, owner, file.id, org)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await db
      .insert(schema.member)
      .values({ id: mainMembership, organizationId: org, userId: owner });
    const latestTeam = await team();
    if (!latestTeam?.revision) throw Error('Missing customer marker');
    await db.delete(schema.session).where(eq(schema.session.id, sid));
    await expect(operator.adminList({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(operator.adminGet({ id: ticketId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      operator.adminList({ topic: 'payment' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(live.adminList({ status: 'follow_up' })).rejects.toMatchObject(
      { code: 'FORBIDDEN' }
    );
    await expect(live.adminClose({ sessionId: chatId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      operator.adminMarkAllRead({ revision: latestTeam.revision })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(staff()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await blockUserWrites(db, owner);
    await expect(actor().markRead(read)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    await expect(
      actor().markAllRead({ revision: initial.revision })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(actor().close(close)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    await expect(actor().provideFeedback(closedFeedback)).rejects.toMatchObject(
      { code: 'PRECONDITION_FAILED' }
    );
    await expect(reply()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    await expect(actor().create(input)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(calls.staff).toHaveBeenCalledTimes(3);
  } finally {
    await db
      .delete(schema.organization)
      .where(inArray(schema.organization.id, [org, second]));
    await db.delete(schema.user).where(inArray(schema.user.id, [owner, other]));
    await client.end({ timeout: 5 });
  }
});
