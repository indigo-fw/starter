import { toNextJsHandler } from 'better-auth/next-js';

import { withSiteScope } from '@/core/lib/site/route-scope';
import { auth } from '@/lib/auth';

const handlers = toNextJsHandler(auth);

// Auth runs inside the brand's scope so the emails it sends carry that brand.
export const GET = (request: Request) =>
  withSiteScope(request, () => handlers.GET(request));
export const POST = (request: Request) =>
  withSiteScope(request, () => handlers.POST(request));
