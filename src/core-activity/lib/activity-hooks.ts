import { recordActivity } from './activity-service';

import { registerHook } from '@/core/lib/module/module-hooks';

/** Named registration survives separate server/Next bundles without duplicate writes. */
export function registerActivityHooks(): () => void {
  return registerHook('activity.record', recordActivity, {
    id: 'core-activity.record',
  });
}
