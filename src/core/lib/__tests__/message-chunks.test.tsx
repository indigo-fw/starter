import {
  IntlClientProvider,
  MessageChunkProvider,
} from '../i18n/IntlClientProvider';
import {
  type ChunkManifest,
  omitChunks,
  pickChunk,
} from '../i18n/message-chunks';
import { useBlankTranslations } from '../i18n/translations';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

const FULL = {
  General: {
    'Sign In': 'Anmelden',
    Send: 'Senden',
    'Type a message@@@': 'Nachricht eingeben.',
  },
  Other: { Title: 'Titel' },
};
const MANIFEST: ChunkManifest = {
  chat: { General: ['Send', 'Type a message@@@', 'Missing in catalogue'] },
};

afterEach(cleanup);

it('omits every chunk key from the base and picks one chunk', () => {
  expect(omitChunks(FULL, MANIFEST)).toEqual({
    General: { 'Sign In': 'Anmelden' },
    Other: { Title: 'Titel' },
  });
  expect(pickChunk(FULL, MANIFEST, 'chat')).toEqual({
    General: { Send: 'Senden', 'Type a message@@@': 'Nachricht eingeben.' },
  });
  expect(pickChunk(FULL, MANIFEST, 'unknown')).toEqual({});
  // Without a manifest nothing is removed.
  expect(omitChunks(FULL, {})).toBe(FULL);
});

function Labels({ id }: { id: string }) {
  const __ = useBlankTranslations();
  return (
    <p data-testid={id}>
      {__('Sign In')} | {__('Send')} | {__('Type a message.')}
    </p>
  );
}

it('adds the chunk inside its boundary only, keeping the base messages', () => {
  render(
    <IntlClientProvider locale="de" messages={omitChunks(FULL, MANIFEST)}>
      <Labels id="outside" />
      <MessageChunkProvider messages={pickChunk(FULL, MANIFEST, 'chat')}>
        <Labels id="inside" />
      </MessageChunkProvider>
    </IntlClientProvider>
  );
  expect(screen.getByTestId('inside').textContent).toBe(
    'Anmelden | Senden | Nachricht eingeben.'
  );
  // Outside the boundary chunk keys fall back to English, base keys translate.
  expect(screen.getByTestId('outside').textContent).toBe(
    'Anmelden | Send | Type a message.'
  );
});
