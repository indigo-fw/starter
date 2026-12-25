import { exportAuthorization } from './authorization';

import {
  accountExportArchiveResponse,
  accountExportHeaders,
  accountExportResponse,
} from '@/core/lib/analytics/account-export-response';
import { sentFromSameHost } from '@/core/lib/site/same-host';
import { db } from '@/server/db';

export async function GET(request: Request) {
  return download(request);
}

// A native form streams large downloads without exposing the displayed session ID in URLs.
export async function POST(request: Request) {
  const reject = () =>
    new Response(null, { status: 403, headers: accountExportHeaders });
  const site = request.headers.get('sec-fetch-site');
  if (
    site !== null ? site !== 'same-origin' : !sentFromSameHost(request.headers)
  )
    return reject();
  const type = request.headers
    .get('content-type')
    ?.split(';')[0]
    ?.trim()
    .toLowerCase();
  if (
    type !== 'application/x-www-form-urlencoded' ||
    !request.body ||
    Number(request.headers.get('content-length')) > 1024
  )
    return reject();
  const reader = request.body.getReader();
  const bytes = new Uint8Array(1024);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > bytes.length - length) {
        await reader.cancel();
        return reject();
      }
      bytes.set(value, length);
      length += value.length;
    }
  } catch {
    return reject();
  } finally {
    reader.releaseLock();
  }
  const fields = new URLSearchParams(
    new TextDecoder().decode(bytes.subarray(0, length))
  );
  const id = fields.get('browserId');
  if (fields.size !== 1 || !id || id.length > 200) return reject();
  return download(request, id);
}
async function download(request: Request, expectedBrowser?: string) {
  const grant = await exportAuthorization(request, false, expectedBrowser);
  if (grant instanceof Response) return grant;
  if (new URL(request.url).searchParams.get('format') === 'zip')
    return accountExportArchiveResponse(
      db,
      grant.owner,
      request.signal,
      grant.reauthorize
    );
  return accountExportResponse(db, grant.owner, grant.reauthorize);
}
