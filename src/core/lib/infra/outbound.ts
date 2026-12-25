/**
 * One answer to "may this installation write to people or services outside?".
 *
 * A copied customer database carries real addresses, and a copied environment may carry
 * working credentials. So credentials alone never allow a message: an installation that
 * is a test, a preview or a copy says so here, and every sender asks first.
 */
import { createLogger } from './logger';

type Env = Record<string, string | undefined>;
type Rule = () => string | null;

const KEY = Symbol.for('indigo.outbound.rule');
// The server entry and the route bundles load separate copies of this module.
const runtime = globalThis as typeof globalThis & { [KEY]?: Rule };

const on = (value: string | undefined) =>
  value === '1' || value?.trim().toLowerCase() === 'true';

/** A project adds its own reason, for example its address or another running installation. */
export function setOutboundRule(rule: Rule): () => void {
  runtime[KEY] = rule;
  return () => {
    if (runtime[KEY] === rule) delete runtime[KEY];
  };
}

/** Why nothing may leave, or null. The text names a setting and never its value. */
export function outboundHold(env: Env = process.env): string | null {
  if (on(env.EMAIL_DRY_RUN)) return 'EMAIL_DRY_RUN is on';
  if (on(env.MOCK_AI)) return 'MOCK_AI is on';
  if (env.INDIGO_ROBOTS_PROFILE === 'demo')
    return 'INDIGO_ROBOTS_PROFILE is demo';
  const rule = runtime[KEY];
  if (!rule) return null;
  try {
    return rule();
  } catch {
    return 'The outbound rule failed';
  }
}

const reported = new Map<string, string>();
/** One log line per sender and reason, so a held job does not fill the log. */
export function reportHold(sender: string, reason: string): void {
  if (reported.get(sender) === reason) return;
  reported.set(sender, reason);
  createLogger('outbound').warn('Nothing is sent from this installation', {
    sender,
    reason,
  });
}
