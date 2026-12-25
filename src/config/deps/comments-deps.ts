/**
 * Wire core-comments module dependencies to project-specific implementations.
 * Imported as a side-effect in server.ts.
 */
import { setCommentsDeps } from '@/core-comments/deps';
import { runHook } from '@/core/lib/module/module-hooks';
import {
  NotificationCategory,
  NotificationType,
} from '@/core/types/notifications';
import { sendNotification } from '@/server/lib/notifications';

setCommentsDeps({
  async sendNotification({ userId, title, body, url }) {
    sendNotification({
      userId,
      title,
      body,
      type: NotificationType.INFO,
      category: NotificationCategory.SYSTEM,
      actionUrl: url,
    });
  },

  onCommentCreated(event) {
    void runHook('activity.record', {
      actorId: event.userId,
      action: 'comment.created',
      targetType: event.targetType,
      targetId: event.targetId,
      isPublic: true,
    });
  },

  onCommentDeleted(event) {
    void runHook('activity.record', {
      actorId: event.userId,
      action: 'comment.deleted',
      targetType: event.targetType,
      targetId: event.targetId,
    });
  },
});
