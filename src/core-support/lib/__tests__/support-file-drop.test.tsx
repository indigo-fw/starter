// @vitest-environment jsdom
import { useSupportFile } from '../../components/SupportFile';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ available: true }));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    support: {
      fileAvailability: { useQuery: () => ({ data: state.available }) },
    },
  },
}));

function Form({ disabled = false }: { disabled?: boolean }) {
  const file = useSupportFile((text) => text);
  return (
    <form {...file.drop(disabled)}>
      <textarea aria-label="Description" />
      {file.field(disabled)}
    </form>
  );
}
const png = new File(['x'], 'shot.png', { type: 'image/png' });
const send = vi.fn(async () =>
  Response.json({ id: '5359a5ee-0e55-4576-bd6a-2fa460276431' })
);
beforeEach(() => {
  state.available = true;
  send.mockClear();
  vi.stubGlobal('fetch', send);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('uploads a pasted screenshot and a dropped file', async () => {
  render(<Form />);
  const area = screen.getByLabelText('Description');
  expect(fireEvent.paste(area, { clipboardData: { files: [png] } })).toBe(
    false
  );
  expect(await screen.findByText('shot.png')).toBeTruthy();
  fireEvent.drop(area, { dataTransfer: { files: [png] } });
  await screen.findByText('shot.png');
  expect(send).toHaveBeenCalledTimes(2);
});

it('leaves pasted text alone and sends nothing while closed or unavailable', () => {
  const view = render(<Form disabled />);
  const area = screen.getByLabelText('Description');
  expect(fireEvent.paste(area, { clipboardData: { files: [] } })).toBe(true);
  fireEvent.drop(area, { dataTransfer: { files: [png] } });
  state.available = false;
  view.rerender(<Form />);
  expect(fireEvent.paste(area, { clipboardData: { files: [png] } })).toBe(true);
  expect(send).not.toHaveBeenCalled();
});
