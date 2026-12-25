import { eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';

import { getClientIp } from '@/core/lib/api/client-ip';
import { enqueueEmail } from '@/core/lib/email';
import { checkRateLimit } from '@/core/lib/infra/rate-limit';
import { getRequestRedis } from '@/core/lib/infra/redis';
import { db } from '@/server/db';
import { cmsFormSubmissions, cmsForms } from '@/server/db/schema';

interface RouteParams {
  params: Promise<{ id: string }>;
}

/** Largest request a visitor may send, and the longest answer kept for one field. */
const MAX_BODY_BYTES = 64 * 1024;
const MAX_ANSWER_LENGTH = 5000;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The body as text, or null once it is larger than a form can need. */
async function readLimited(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

export async function POST(request: Request, { params }: RouteParams) {
  try {
    const { id } = await params;
    if (!UUID.test(id)) {
      return NextResponse.json({ error: 'Form not found' }, { status: 404 });
    }

    // Rate limit: 5 submissions per form per IP per hour (Redis-backed, fail-open)
    const ip = getClientIp(request.headers);
    const rateKey = `form-submit:${id}:${ip}`;
    const redis = getRequestRedis();
    const rl = await checkRateLimit(redis, rateKey, {
      windowMs: 3600_000,
      maxRequests: 5,
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: 'Too many submissions' },
        { status: 429 }
      );
    }

    // Fetch form
    const form = await db.query.cmsForms.findFirst({
      where: eq(cmsForms.id, id),
    });
    if (!form || !form.active) {
      return NextResponse.json({ error: 'Form not found' }, { status: 404 });
    }

    const raw = await readLimited(request);
    if (raw === null) {
      return NextResponse.json(
        { error: 'Submission is too long' },
        { status: 413 }
      );
    }
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('not an object');
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    // Honeypot check
    if (form.honeypotField && body[form.honeypotField]) {
      // Silently reject spam
      return NextResponse.json({ message: form.successMessage });
    }

    // Validate required fields
    const fields = form.fields as Array<{
      id: string;
      label: string;
      required?: boolean;
      type: string;
    }>;
    // Only the declared fields are kept: a visitor cannot add columns of their own.
    const answers: Record<string, string | number | boolean> = {};
    for (const field of fields) {
      const value = Object.hasOwn(body, field.id) ? body[field.id] : undefined;
      if (field.required && !value) {
        return NextResponse.json(
          { error: `${field.label} is required` },
          { status: 400 }
        );
      }
      if (value === undefined || value === null) continue;
      if (
        typeof value !== 'string' &&
        typeof value !== 'number' &&
        typeof value !== 'boolean'
      ) {
        return NextResponse.json(
          { error: `${field.label} is not valid` },
          { status: 400 }
        );
      }
      if (typeof value === 'string' && value.length > MAX_ANSWER_LENGTH) {
        return NextResponse.json(
          { error: `${field.label} is too long` },
          { status: 400 }
        );
      }
      answers[field.id] = value;
    }

    // Save submission
    await db.insert(cmsFormSubmissions).values({
      formId: id,
      data: answers,
      ip,
      userAgent: request.headers.get('user-agent'),
    });

    // Send email notification
    if (form.recipientEmail) {
      const esc = (s: string) =>
        s
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');

      const fieldLabels = new Map(fields.map((f) => [f.id, f.label]));
      const lines = Object.entries(answers)
        .map(
          ([key, val]) =>
            `<p><strong>${esc(fieldLabels.get(key) ?? key)}:</strong> ${esc(String(val))}</p>`
        )
        .join('\n');

      await enqueueEmail({
        to: form.recipientEmail,
        subject: `New submission: ${esc(form.name)}`,
        html: `<h2>New form submission</h2>\n<p>Form: ${esc(form.name)}</p>\n<hr/>\n${lines}`,
      });
    }

    return NextResponse.json({ message: form.successMessage });
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
