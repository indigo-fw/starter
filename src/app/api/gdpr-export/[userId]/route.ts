import { exportAuthorization } from '../authorization';

import { accountExportResponse } from '@/core/lib/analytics/account-export-response';
import { db } from '@/server/db';

interface RouteParams {
  params: Promise<{ userId: string }>;
}
export async function GET(request: Request, { params }: RouteParams) {
  const grant = await exportAuthorization(request, true);
  if (grant instanceof Response) return grant;
  const { userId } = await params;
  return accountExportResponse(db, userId, grant.reauthorize);
}
