import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { z } from 'zod';

const node = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/);
const base = {
  sender: node,
  id: z.string().uuid(),
  until: z.number().int().positive(),
};
const request = z.strictObject({
  ...base,
  type: z.literal('request'),
  uid: z.string().min(1).max(128),
  channel: z.string().min(1).max(128).nullable(),
});
const frame = z.discriminatedUnion('type', [
  request,
  z.strictObject({
    ...base,
    type: z.literal('reply'),
    to: node,
    away: z.boolean(),
  }),
]);
const timeout = 500;
type Config = { name: string; nodes: string[]; key: Buffer; topic: string };
type ViewerCheck = (uid: string) => boolean | null;
type Check = (uid: string, channel: string) => boolean | null;
type Bus = {
  publish: (topic: string, data: string) => Promise<number>;
  listen: (
    topic: string,
    receive: (data: string) => void
  ) => Promise<() => void>;
  ready: () => boolean;
};
export interface PresencePeer {
  absent: (uid: string, channel: string | null) => Promise<boolean>;
  close: () => void;
}

export function presenceConfig() {
  const name = node.safeParse(process.env.WS_PRESENCE_NODE).data;
  const nodes = z
    .array(node)
    .min(2)
    .max(16)
    .safeParse(process.env.WS_PRESENCE_NODES?.split(',')).data;
  const secret = process.env.WS_PRESENCE_SECRET;
  if (
    !name ||
    !nodes?.includes(name) ||
    new Set(nodes).size !== nodes.length ||
    !secret ||
    !/^[a-f0-9]{64}$/.test(secret)
  )
    return null;
  nodes.sort();
  const key = createHash('sha256')
    .update('indigo-ws-presence-v1:' + nodes.join(',') + ':' + secret)
    .digest();
  const topic =
    'ws:presence:' +
    createHash('sha256').update(key).digest('hex').slice(0, 32);
  return { name, nodes, key, topic };
}

function encode(key: Buffer, input: z.infer<typeof frame>) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([
    cipher.update(JSON.stringify(input), 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

function decode(key: Buffer, wire: string) {
  if (wire.length > 4096) return null;
  try {
    const b = Buffer.from(wire, 'base64url');
    const dec = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    dec.setAuthTag(b.subarray(12, 28));
    return frame.parse(
      JSON.parse(
        Buffer.concat([dec.update(b.subarray(28)), dec.final()]).toString(
          'utf8'
        )
      )
    );
  } catch {
    return null;
  }
}

// A pub/sub delivery count alone cannot identify missing, duplicate or unready nodes.
export async function openPresence(
  config: Config,
  bus: Bus,
  check: Check,
  viewer?: ViewerCheck
): Promise<PresencePeer> {
  const { name, nodes, key, topic } = config;
  let closed = false;
  const pending = new Map<
    string,
    {
      reply: (sender: string, away: boolean) => void;
      stop: () => void;
      until: number;
    }
  >();
  const stop = await bus.listen(topic, (wire) => {
    if (closed || !bus.ready()) return;
    const packet = decode(key, wire);
    if (
      !packet ||
      !nodes.includes(packet.sender) ||
      packet.until <= Date.now() ||
      packet.until > Date.now() + timeout * 2
    )
      return;
    if (packet.type === 'reply') {
      const entry = pending.get(packet.id);
      if (packet.to === name && entry?.until === packet.until)
        entry.reply(packet.sender, packet.away);
      return;
    }
    let away = false;
    try {
      away =
        (packet.channel === null
          ? viewer?.(packet.uid)
          : check(packet.uid, packet.channel)) === false;
    } catch {
      return;
    }
    void bus
      .publish(
        topic,
        encode(key, {
          type: 'reply',
          to: packet.sender,
          sender: name,
          until: packet.until,
          id: packet.id,
          away,
        })
      )
      .catch(() => undefined);
  });
  return {
    async absent(uid, channel) {
      if (closed || !bus.ready() || pending.size >= 32) return false;
      const id = randomUUID(),
        until = Date.now() + timeout;
      const parsed = request.safeParse({
        type: 'request',
        sender: name,
        id,
        until,
        uid,
        channel,
      });
      if (!parsed.success) return false;
      const wire = encode(key, parsed.data);
      return new Promise<boolean>((resolve) => {
        let published = false;
        const missing = new Set(nodes);
        const finish = (ok = false) => {
          if (!pending.delete(id)) return;
          clearTimeout(timer);
          resolve(ok && !closed && bus.ready() && Date.now() < until);
        };
        const timer = setTimeout(() => finish(), timeout);
        const complete = () => {
          if (published && !missing.size) finish(true);
        };
        pending.set(id, {
          until,
          stop: () => finish(),
          reply: (sender, away) => {
            if (!away || !missing.delete(sender)) {
              finish();
              return;
            }
            complete();
          },
        });
        void bus
          .publish(topic, wire)
          .then((count) => {
            if (count !== nodes.length) {
              finish();
              return;
            }
            published = true;
            complete();
          })
          .catch(() => finish());
      });
    },
    close() {
      if (closed) return;
      closed = true;
      for (const entry of pending.values()) entry.stop();
      stop();
    },
  };
}

export async function connectPresence(check: Check, viewer?: ViewerCheck) {
  const config = presenceConfig();
  if (!config) return;
  const { getSubscriber, getRequestRedis } =
    await import('@/core/lib/infra/redis');
  const sub = getSubscriber(),
    pub = getRequestRedis();
  if (!sub || !pub) return;
  return openPresence(
    config,
    {
      ready: () =>
        sub.status === 'ready' &&
        pub.status === 'ready' &&
        presenceConfig()?.topic === config.topic &&
        process.env.WS_PRESENCE_NODE === config.name,
      publish: (topic, wire) => pub.publish(topic, wire),
      listen: async (topic, receive) => {
        await sub.subscribe(topic);
        const onMessage = (channel: string, wire: string) => {
          if (channel === topic) receive(wire);
        };
        sub.on('message', onMessage);
        return () => {
          sub.off('message', onMessage);
        };
      },
    },
    check,
    viewer
  );
}
