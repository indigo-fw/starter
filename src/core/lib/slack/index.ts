/**
 * Slack messages to the team through incoming webhooks: SLACK_<CHANNEL>_WEBHOOK_URL.
 *
 * Messages wait in the database task queue. Each has a key, so two workers, a repeated
 * scan or a retried handler still produce one message.
 */
import {
  type QueueDbClient,
  enqueueTaskOnce,
  startDbQueueWorker,
} from '../infra/db-queue';
import { createLogger } from '../infra/logger';
import { outboundHold, reportHold } from '../infra/outbound';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@/server/db';
import { saasTaskQueue } from '@/server/db/schema/task-queue';

const log = createLogger('slack');

export const SLACK_QUEUE = 'slack';
const POLL_MS = 10_000;
const TIMEOUT_MS = 10_000;

const button = z.strictObject({
  label: z.string().min(1).max(75),
  url: z.url().max(3000),
});
const messageSchema = z.strictObject({
  /** `sales` reads SLACK_SALES_WEBHOOK_URL. */
  channel: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/),
  /** Stable identity of what is announced. */
  key: z.string().min(1).max(200),
  /** Slack mrkdwn. Pass text written by people through `escapeSlackText`. */
  text: z.string().min(1).max(3000),
  buttons: z.array(button).max(5).optional(),
});
export type SlackMessage = z.infer<typeof messageSchema>;
const jobSchema = messageSchema.extend({
  id: z.string(),
  /** Set right before the request. A job found with it was cut off while posting. */
  posting: z.boolean().optional(),
});

/** Text of people must not mention a channel or hide a link. */
export function escapeSlackText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function webhook(channel: string): string | null {
  const value =
    process.env[`SLACK_${channel.toUpperCase()}_WEBHOOK_URL`]?.trim();
  if (!value) return null;
  // A mistyped value must not post customer details to another host.
  if (
    !URL.canParse(value) ||
    new URL(value).protocol !== 'https:' ||
    new URL(value).hostname !== 'hooks.slack.com'
  ) {
    reportHold('slack.' + channel, 'The webhook is not a Slack address');
    return null;
  }
  return value;
}

/** Whether a message to this channel would be sent now. */
export function slackReady(channel: string): boolean {
  const hold = outboundHold();
  if (hold) {
    if (process.env[`SLACK_${channel.toUpperCase()}_WEBHOOK_URL`])
      reportHold('slack', hold);
    return false;
  }
  return webhook(channel) !== null;
}

/** Queues one message. Returns false when it is not wanted here or was queued before. */
export async function announceInSlack(
  message: SlackMessage,
  tx?: QueueDbClient
): Promise<boolean> {
  const value = messageSchema.parse(message);
  if (!slackReady(value.channel)) return false;
  return enqueueTaskOnce(
    SLACK_QUEUE,
    `${value.channel}:${value.key}`,
    { ...value },
    { maxAttempts: 5, tx }
  );
}

export async function processSlackJob(
  payload: unknown,
  taskId?: string
): Promise<void> {
  const job = jobSchema.parse(payload);
  // Asked again here: a copied database may hold messages of the original installation.
  if (!slackReady(job.channel)) return;
  const url = webhook(job.channel);
  if (!url) return;
  if (job.posting) {
    log.warn('Slack message was interrupted and is not repeated');
    return;
  }
  const mark = async (posting: boolean) => {
    if (taskId)
      await db
        .update(saasTaskQueue)
        .set({
          payload: sql`${saasTaskQueue.payload} || jsonb_build_object('posting', ${posting}::boolean)`,
        })
        .where(eq(saasTaskQueue.id, taskId));
  };
  await mark(true);
  let status: number;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: job.text,
        ...(job.buttons?.length
          ? {
              blocks: [
                { type: 'section', text: { type: 'mrkdwn', text: job.text } },
                {
                  type: 'actions',
                  elements: job.buttons.map(({ label, url }, index) => ({
                    type: 'button',
                    action_id: `open_${index}`,
                    text: { type: 'plain_text', text: label },
                    url,
                  })),
                },
              ],
            }
          : {}),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.arrayBuffer().catch(() => undefined);
    status = response.status;
  } catch (error) {
    // Slack may have taken a message whose answer never arrived.
    if (error instanceof Error && error.name === 'TimeoutError') {
      log.warn('Slack did not answer in time, the message is not repeated');
      return;
    }
    await mark(false);
    throw new Error('Slack could not be reached');
  }
  if (status >= 200 && status < 300) return;
  await mark(false);
  throw new Error(`Slack refused the message: HTTP ${status}`);
}

export function startSlackWorker(): void {
  startDbQueueWorker(
    SLACK_QUEUE,
    (payload, { taskId }) => processSlackJob(payload, taskId),
    POLL_MS
  );
}
