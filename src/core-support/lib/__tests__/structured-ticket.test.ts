import { displayStructuredTicketMessage } from '../structured-ticket';
import { expect, it } from 'vitest';

const id = '11111111-1111-4111-8111-111111111111';
const marker =
  '[indigo-intake:v1:' + 'a'.repeat(64) + ':' + 'b'.repeat(64) + ']\n';
it('ordinary ticket views strip only a valid structured first-message envelope', () => {
  const original = {
    id,
    body: marker + 'Human readable report explanation',
    isStaff: false,
  };
  expect(
    displayStructuredTicketMessage({ id, source: 'community_report' }, original)
  ).toEqual({ ...original, body: 'Human readable report explanation' });
  expect(original.body).toBe(marker + 'Human readable report explanation');
});
it.each(['form', 'chat', 'staff_outbound'])(
  'an ordinary %s message never loses customer-authored content',
  (source) => {
    const message = { id, body: marker + 'Customer text' };
    expect(displayStructuredTicketMessage({ id, source }, message)).toBe(
      message
    );
  }
);
it('later replies and malformed markers remain unchanged', () => {
  const reply = { id: 'another-message', body: marker + 'Reply' };
  expect(
    displayStructuredTicketMessage({ id, source: 'community_report' }, reply)
  ).toBe(reply);
  const malformed = { id, body: '[indigo-intake:v1:invalid]\nUnchanged' };
  expect(
    displayStructuredTicketMessage(
      { id, source: 'community_report' },
      malformed
    )
  ).toEqual(malformed);
});
