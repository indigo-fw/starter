import { activityEvents } from '../schema/activity';
import { sql } from 'drizzle-orm';

import { user } from '@/server/db/schema/auth';

// Activity stores native UUIDs; Better Auth keeps its identifier in a text column.
export const activityActorJoin = sql`${activityEvents.actorId}::text = ${user.id}`;
