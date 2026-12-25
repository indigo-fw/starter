/**
 * Wire core-support module dependencies to project-specific implementations.
 * Imported as a side-effect in server.ts (like email-list registration).
 */
import { eq, inArray } from 'drizzle-orm';

import { siteDefaults } from '@/config/site';
import { supportChatConfig } from '@/core-support/config';
import { setSupportDeps } from '@/core-support/deps';
import { escalateSupportChat } from '@/core-support/lib/chat-escalation';
import { registerNativeSupportPrivacy } from '@/core-support/lib/native-privacy';
import { isSupportStaff } from '@/core-support/lib/staff-assignment';
import { saasSupportChatSessions } from '@/core-support/schema/support-chat';
import { saasTickets } from '@/core-support/schema/support-tickets';
import { enqueueTemplateEmail } from '@/core/lib/email';
import { createLogger } from '@/core/lib/infra/logger';
import { registerChannelAuthorizer } from '@/core/lib/module/module-hooks';
import {
  NotificationCategory,
  NotificationType,
} from '@/core/types/notifications';
import { db } from '@/server/db';
import { cmsOptions } from '@/server/db/schema';
import { user } from '@/server/db/schema/auth';
import {
  sendNotification,
  sendOrgNotification,
} from '@/server/lib/notifications';
import { resolveOrgId } from '@/server/lib/resolve-org';

const logger = createLogger('support-chat-ai');
registerNativeSupportPrivacy(db);

const DEFAULT_API_URL = 'https://api.openai.com/v1/chat/completions';
const DEFAULT_MODEL = 'gpt-4o-mini';

/** Staff ticket emails go to the first of these that is set (admin → Settings → Company). */
const SUPPORT_EMAIL_OPTION_KEYS = [
  'company.support_email',
  'company.contact_email',
];

setSupportDeps({
  createTicketFromChat: (params) => escalateSupportChat(db, params),

  resolveOrgId(activeOrgId, userId) {
    return resolveOrgId(activeOrgId, userId);
  },

  sendNotification({ userId, title, body, actionUrl }) {
    sendNotification({
      userId,
      title,
      body,
      type: NotificationType.INFO,
      category: NotificationCategory.SYSTEM,
      actionUrl,
    });
  },

  sendOrgNotification(orgId, { title, body, actionUrl }) {
    sendOrgNotification(orgId, {
      title,
      body,
      type: NotificationType.INFO,
      category: NotificationCategory.SYSTEM,
      actionUrl,
    });
  },

  broadcastEvent(channel, type, payload) {
    import('@/server/lib/ws')
      .then(({ broadcastToChannel }) =>
        broadcastToChannel(channel, type, payload)
      )
      .catch(() => {
        /* WS not available */
      });
  },

  async lookupUsers(userIds) {
    const users = await db
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user)
      .where(inArray(user.id, userIds))
      .limit(100);
    return new Map(users.map((u) => [u.id, u]));
  },

  async callAI(messages) {
    const { env } = await import('@/lib/env');
    if (!env.AI_API_KEY) return null;

    const apiUrl = env.AI_API_URL ?? DEFAULT_API_URL;
    const model = supportChatConfig.model ?? env.AI_MODEL ?? DEFAULT_MODEL;

    const apiMessages = [
      { role: 'system', content: supportChatConfig.systemPrompt },
      ...messages.map((m) => ({
        role: m.role === 'ai' ? 'assistant' : 'user',
        content: m.body,
      })),
    ];

    try {
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.AI_API_KEY}`,
        },
        body: JSON.stringify({
          model,
          messages: apiMessages,
          temperature: 0.7,
          max_tokens: 1000,
        }),
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => 'Unknown error');
        logger.error('Chat AI API error', {
          status: String(response.status),
          body: errBody,
        });
        return null;
      }

      const data = (await response.json()) as {
        choices?: { message?: { content?: string } }[];
      };

      return data.choices?.[0]?.message?.content?.trim() ?? null;
    } catch (err) {
      logger.error('Chat AI call failed', { error: String(err) });
      return null;
    }
  },

  enqueueTemplateEmail(to, template, data, locale, ticket) {
    return enqueueTemplateEmail(to, template, data, locale, { ticket });
  },

  // Site settings first so operators can change the inbox without a deploy;
  // `SUPPORT_EMAIL` env and `siteDefaults` are the headless fallbacks.
  async getSupportEmail() {
    let fromSettings = '';
    try {
      const rows = await db
        .select({ key: cmsOptions.key, value: cmsOptions.value })
        .from(cmsOptions)
        .where(inArray(cmsOptions.key, SUPPORT_EMAIL_OPTION_KEYS))
        .limit(SUPPORT_EMAIL_OPTION_KEYS.length);
      const opts = new Map(
        rows.map((r) => [r.key, typeof r.value === 'string' ? r.value : ''])
      );
      fromSettings =
        opts.get('company.support_email') ||
        opts.get('company.contact_email') ||
        '';
    } catch (err) {
      logger.warn('Could not read support email from settings');
      throw err;
    }
    return (
      fromSettings ||
      process.env.SUPPORT_EMAIL ||
      siteDefaults.supportEmail ||
      siteDefaults.contactEmail ||
      null
    );
  },
});

// ─── WebSocket channel authorization ────────────────────────────────────────

registerChannelAuthorizer(async (userId, channel) => {
  // support:<ticketId> — ticket owner or staff
  if (channel.startsWith('support:')) {
    if (!userId) return false;
    const ticketId = channel.slice(8);
    try {
      const [ticket] = await db
        .select({ userId: saasTickets.userId })
        .from(saasTickets)
        .where(eq(saasTickets.id, ticketId))
        .limit(1);
      if (!ticket) return false;
      if (ticket.userId === userId) return true;
      return await isSupportStaff(db, userId);
    } catch {
      return false;
    }
  }

  // supportChat:<sessionId> — session owner, staff, or anonymous visitor
  if (channel.startsWith('supportChat:')) {
    const sessionId = channel.slice(12);
    try {
      const [session] = await db
        .select({
          ticketId: saasSupportChatSessions.ticketId,
          userId: saasSupportChatSessions.userId,
        })
        .from(saasSupportChatSessions)
        .where(eq(saasSupportChatSessions.id, sessionId))
        .limit(1);
      if (!session) return false;
      if (userId && session.userId === userId) return true;
      if (userId) return await isSupportStaff(db, userId);
      return session.userId === null && session.ticketId === null;
    } catch {
      return false;
    }
  }

  return null; // not our channel
});
