/** Own links are long and random. Eight characters come from an imported application. */
const INVITE_CODE = /^(?:[A-Za-z0-9_-]{24}|[a-z0-9]{8})$/;

/** Short codes get read aloud and typed again, so their case does not matter. */
export function readInviteCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.length === 8 ? value.toLowerCase() : value;
  return INVITE_CODE.test(code) ? code : null;
}
