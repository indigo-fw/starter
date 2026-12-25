import { cardGatewayHealth } from './inovio/health';

import {
  PROBE_MS,
  createProbePool,
  healthAnswer,
  healthWindow,
  registerHealthAction,
} from '@/core/lib/api/health-actions';
import { db } from '@/server/db';

const shared = createProbePool();

/** `?action=gateway`: 503 when cards cannot be charged. Without a card gateway nothing is wrong. */
async function gateway(params: URLSearchParams): Promise<Response> {
  const window = healthWindow(params);
  const health = await shared(
    `gateway:${window}`,
    () => cardGatewayHealth(db, window),
    (value) => (value?.ok === false ? PROBE_MS : 5 * PROBE_MS)
  );
  return healthAnswer({
    service: 'gateway',
    status: health?.ok === false ? 'error' : 'ok',
    summary: !health
      ? 'no card gateway is configured - nothing was checked'
      : health.ok
        ? 'card gateway healthy'
        : `card gateway unhealthy - ${health.reason}`,
    ...health,
  });
}

registerHealthAction('gateway', gateway);
