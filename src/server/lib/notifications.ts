import type { PushTopic } from './push-devices';
import { eq } from 'drizzle-orm';

import { createLogger } from '@/core/lib/infra/logger';
import type {
  NotificationCategory,
  NotificationType,
} from '@/core/types/notifications';
import { db } from '@/server/db';
import { member, saasNotifications } from '@/server/db/schema';

const log = createLogger('notifications');

interface SendNotificationInput {
  userId: string;
  title: string;
  body: string;
  type?: NotificationType | string;
  category?: NotificationCategory | string;
  actionUrl?: string;
  pushTopic?: PushTopic;
  orgId?: string;
}

/** Send notification to a single user. Fire-and-forget. */
export function sendNotification(input: SendNotificationInput): void {
  const doSend = async () => {
    try {
      const [notification] = await db
        .insert(saasNotifications)
        .values({
          userId: input.userId,
          title: input.title,
          body: input.body,
          type: input.type ?? 'info',
          category: input.category ?? 'system',
          actionUrl: input.actionUrl,
          orgId: input.orgId,
        })
        .returning();

      // Broadcast via WebSocket (if available)
      try {
        const { sendToUser } = await import('@/server/lib/ws');
        sendToUser(input.userId, 'notification', notification);
      } catch {
        // WS not available — notification still persisted in DB
      }

      // Configured runtimes always use the device policy, even when delivery is paused.
      try {
        if (
          process.env.VAPID_PUBLIC_KEY ||
          process.env.VAPID_PRIVATE_KEY ||
          input.pushTopic !== undefined ||
          process.env.INDIGO_DEVICE_PUSH
        ) {
          const { notifyDevices } = await import('./push-devices');
          if (input.pushTopic !== undefined)
            await notifyDevices(db, input.userId, input.pushTopic);
          else await notifyDevices(db, input.userId);
          return;
        }
        // Unconfigured Indigo environments retain the framework no-op.
        const { sendPushToUser } = await import('@/core/lib/push/web-push');
        await sendPushToUser(input.userId, {
          title: input.title,
          body: input.body,
          actionUrl: input.actionUrl,
          type: input.type as string,
          category: input.category as string,
        });
      } catch {
        // Push not available — notification still persisted in DB
      }
    } catch (err) {
      log.error('Failed to send notification', {
        userId: input.userId,
        error: String(err),
      });
    }
  };

  doSend();
}

/** Send notification to all members of an org. Fire-and-forget. */
export function sendOrgNotification(
  orgId: string,
  input: Omit<SendNotificationInput, 'userId' | 'orgId'>
): void {
  const doSend = async () => {
    try {
      const members = await db
        .select({ userId: member.userId })
        .from(member)
        .where(eq(member.organizationId, orgId))
        .limit(200);

      for (const m of members) {
        sendNotification({ ...input, userId: m.userId, orgId });
      }
    } catch (err) {
      log.error('Failed to send org notification', {
        orgId,
        error: String(err),
      });
    }
  };

  doSend();
}

/** Send notification to multiple users. Fire-and-forget. */
export function sendBulkNotification(
  userIds: string[],
  input: Omit<SendNotificationInput, 'userId'>
): void {
  for (const userId of userIds) {
    sendNotification({ ...input, userId });
  }
}
