import {
  acquireAccountArchive,
  buildAccountExportArchive,
} from './account-export-archive';
import { exportUserData } from './gdpr';
import { TRPCError } from '@trpc/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { createLogger } from '@/core/lib/infra/logger';
import { runGuard } from '@/core/lib/module/module-hooks';
import type { DbClient } from '@/server/db';

const logger = createLogger('account-export');
export const accountExportHeaders = { 'Cache-Control': 'private, no-store' };

/** The route authenticates and authorizes the subject before requesting this response. */
export async function accountExportResponse(
  db: DbClient,
  userId: string,
  reauthorize: () => Promise<boolean>
) {
  const parsed = z.string().uuid().safeParse(userId);
  if (!parsed.success)
    return NextResponse.json(
      { error: 'Invalid account ID' },
      { status: 400, headers: accountExportHeaders }
    );
  try {
    const data = await exportUserData(db, parsed.data);
    if (!(await reauthorize()))
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401, headers: accountExportHeaders }
      );
    return new NextResponse(JSON.stringify(data, null, 2), {
      headers: {
        ...accountExportHeaders,
        'Content-Type': 'application/json',
        'Content-Disposition': `attachment; filename="gdpr-export-${parsed.data}.json"`,
      },
    });
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'NOT_FOUND')
      return NextResponse.json(
        { error: 'Account not found' },
        { status: 404, headers: accountExportHeaders }
      );
    logger.error('Account data export failed', {
      errorType: error instanceof Error ? error.name : 'unknown',
    });
    return NextResponse.json(
      { error: 'Account data export failed. Please try again.' },
      { status: 500, headers: accountExportHeaders }
    );
  }
}

/** Separate opt-in archive. Authorization is checked again after every private file has been verified. */
export async function accountExportArchiveResponse(
  db: DbClient,
  userId: string,
  signal: AbortSignal,
  reauthorize: () => Promise<boolean>
) {
  const parsed = z.string().uuid().safeParse(userId);
  if (!parsed.success)
    return NextResponse.json(
      { error: 'Invalid account ID' },
      { status: 400, headers: accountExportHeaders }
    );
  let archive:
    Awaited<ReturnType<typeof buildAccountExportArchive>> | undefined;
  let release: (() => void) | undefined;
  try {
    release = acquireAccountArchive(parsed.data);
    const data = await exportUserData(db, parsed.data);
    archive = await buildAccountExportArchive(
      data,
      (assets) => runGuard('user.export.assets', parsed.data, assets),
      AbortSignal.any([signal, AbortSignal.timeout(5 * 60 * 1000)]),
      release
    );
    if (!(await reauthorize())) {
      await archive.dispose();
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401, headers: accountExportHeaders }
      );
    }
    return new Response(archive.body(), {
      headers: {
        ...accountExportHeaders,
        'Content-Type': 'application/zip',
        'Content-Length': String(archive.size),
        'Content-Disposition':
          'attachment; filename="gdpr-export-' + parsed.data + '.zip"',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    try {
      await archive?.dispose();
    } catch (cleanupError) {
      logger.error('Account media archive cleanup failed', {
        errorType:
          cleanupError instanceof Error ? cleanupError.name : 'unknown',
      });
    }
    release?.();
    if (error instanceof TRPCError && error.code === 'TOO_MANY_REQUESTS')
      return NextResponse.json(
        { error: error.message },
        { status: 429, headers: accountExportHeaders }
      );
    logger.error('Account media archive failed', {
      errorType: error instanceof Error ? error.name : 'unknown',
    });
    return NextResponse.json(
      { error: 'Account media export failed. Please try again.' },
      { status: 500, headers: accountExportHeaders }
    );
  }
}
