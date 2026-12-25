/**
 * Contacts in an outside mailing service, kept in step with the account by the caller.
 *
 * `syncSubscriber` (index.ts) knows only an address and adds it. These clients also update,
 * take off the list and erase, which a service that sends its own campaigns needs. They hold
 * no queue: the caller decides when, retries, and never calls them on a held installation.
 */
import { EmailListProviderError } from './index';
import { createHash } from 'node:crypto';

const TIMEOUT_MS = 30_000;

export type ContactValue = string | number | boolean;
export type ContactType = 'text' | 'date' | 'boolean' | 'float';

export interface ContactState {
  email: string;
  /**
   * `join` adds a new member or one who asked for mail again. `keep` updates a contact the
   * service already has and never puts somebody back who left there. `leave` ends the mail.
   */
  list: 'join' | 'keep' | 'leave';
  /** Dates are YYYY-MM-DD. Leave an unknown date out, services refuse an empty one. */
  attributes: Record<string, ContactValue>;
  tags?: string[];
}

export interface ContactList {
  id: string;
  save(state: ContactState): Promise<void>;
  /**
   * The same person has a new address. A contact keeps its state, so one who left stays out.
   * Nobody is added: an address the service does not know is ignored.
   */
  move(from: string, to: string): Promise<void>;
  /** Erase the contact with everything the service holds about it. */
  forget(email: string): Promise<void>;
  event?(email: string, name: string): Promise<void>;
}

async function call(
  service: string,
  url: string,
  init: RequestInit,
  accept: (status: number, body: string) => boolean
): Promise<string> {
  const response = await fetch(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await response.text().catch(() => '');
  // The body can repeat the address, so the error carries the status alone.
  if (!response.ok && !accept(response.status, body))
    throw new EmailListProviderError(
      `${service} refused the request: HTTP ${response.status}`,
      response.status
    );
  return body;
}

const BREVO = 'https://api.brevo.com/v3';

/** `schema` names every attribute the caller sends. Missing ones are created once. */
export function brevoContacts(
  config: { apiKey: string; listId: number },
  schema: Readonly<Record<string, ContactType>>
): ContactList {
  const request = (
    method: string,
    path: string,
    body?: unknown,
    accept: (status: number, text: string) => boolean = () => false
  ) =>
    call(
      'Brevo',
      BREVO + path,
      {
        method,
        headers: {
          'api-key': config.apiKey,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      accept
    );
  let ready: Promise<void> | null = null;

  async function createAttributes() {
    const answer = await request('GET', '/contacts/attributes');
    const known = new Set(
      (
        (JSON.parse(answer) as { attributes?: { name?: string }[] })
          .attributes ?? []
      ).map(({ name }) => name)
    );
    for (const [name, type] of Object.entries(schema))
      if (!known.has(name))
        await request(
          'POST',
          `/contacts/attributes/normal/${name}`,
          { type },
          // Another worker created it in the meantime.
          (status, text) => status === 400 && /exist|unique/i.test(text)
        );
  }
  function attributesReady() {
    ready ??= createAttributes().catch((error) => {
      ready = null;
      throw error;
    });
    return ready;
  }
  const contact = (email: string) => `/contacts/${encodeURIComponent(email)}`;
  async function forget(email: string) {
    await request(
      'DELETE',
      contact(email),
      undefined,
      (status) => status === 404
    );
  }

  return {
    id: 'brevo',
    async save({ email, list, attributes }) {
      // A new member gets on the list even when the attributes cannot be created now.
      const failure = await attributesReady().then(
        () => null,
        (error: unknown) => error
      );
      if (list === 'join')
        await request('POST', '/contacts', {
          email,
          updateEnabled: true,
          listIds: [config.listId],
          ...(failure ? {} : { attributes }),
        });
      if (failure) throw failure;
      if (list !== 'join')
        await request(
          'PUT',
          contact(email),
          { attributes },
          (status) => status === 404
        );
      if (list === 'leave')
        await request(
          'POST',
          `/contacts/lists/${config.listId}/contacts/remove`,
          { emails: [email] },
          (status, text) =>
            status === 404 ||
            (status === 400 && /already removed|does not exist/i.test(text))
        );
    },
    async move(from, to) {
      let taken = false;
      await request(
        'PUT',
        contact(from),
        { attributes: { EMAIL: to } },
        (status, text) => {
          taken = status === 400 && /duplicate|already/i.test(text);
          return taken || status === 404;
        }
      );
      // The new address is a contact of its own already, the old one is left over.
      if (taken) await forget(from);
    },
    forget,
    async event(email, name) {
      await request('POST', '/events', {
        event_name: name,
        identifiers: { email_id: email },
      });
    },
  };
}

/** EmailOctopus keeps members, not attributes: it is told about joining and leaving. */
export function emailOctopusContacts(config: {
  apiKey: string;
  listId: string;
}): ContactList {
  const url = `https://api.emailoctopus.com/lists/${encodeURIComponent(config.listId)}/contacts`;
  const headers = {
    Authorization: `Bearer ${config.apiKey}`,
    'Content-Type': 'application/json',
  };
  const contact = (email: string) =>
    `${url}/${createHash('md5').update(email.trim().toLowerCase()).digest('hex')}`;
  async function forget(email: string) {
    await call(
      'EmailOctopus',
      contact(email),
      { method: 'DELETE', headers },
      (status) => status === 404
    );
  }
  return {
    id: 'emailoctopus',
    async save({ email, list, tags }) {
      if (list === 'leave') return forget(email);
      if (list === 'join')
        await call(
          'EmailOctopus',
          url,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              email_address: email,
              status: 'subscribed',
              ...(tags?.length ? { tags } : {}),
            }),
          },
          // Already a contact, also one who left the list there.
          (status) => status === 409
        );
    },
    async move(from, to) {
      let taken = false;
      await call(
        'EmailOctopus',
        contact(from),
        {
          method: 'PUT',
          headers,
          body: JSON.stringify({ email_address: to }),
        },
        (status) => {
          taken = status === 409;
          return taken || status === 404;
        }
      );
      if (taken) await forget(from);
    },
    forget,
  };
}
