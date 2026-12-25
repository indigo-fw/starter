import { CardPaymentForm } from '../components/CardPaymentForm';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => ({
  prepare: vi.fn(),
  pay: vi.fn(),
  paySaved: vi.fn(),
}));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (text: string, values?: Record<string, string>) =>
    text.replace(/\{(\w+)\}/g, (_, name: string) => values?.[name] ?? ''),
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({ billing: { card: { status: { fetch: vi.fn() } } } }),
    billing: {
      card: {
        prepare: { useMutation: () => ({ mutateAsync: rpc.prepare }) },
        pay: { useMutation: () => ({ mutateAsync: rpc.pay }) },
        payWithSaved: { useMutation: () => ({ mutateAsync: rpc.paySaved }) },
      },
    },
  },
}));

const gateway = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', gateway);
  let serial = 0;
  gateway.mockImplementation(async () =>
    Response.json({ TOKEN_GUID: 'token-' + ++serial })
  );
  rpc.prepare.mockResolvedValue({
    tokenUrl: 'https://gateway.invalid/token',
    apiVersion: '4.14',
    site: '2',
    credentials: [
      { uniqueId: 'a', timestamp: '1', signature: 's1' },
      { uniqueId: 'b', timestamp: '1', signature: 's2' },
    ],
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const cards = [
  { id: 'first', brand: 'visa', last4: '1111', isDefault: false },
  { id: 'second', brand: 'mastercard', last4: '4444', isDefault: true },
];
function form(props: Partial<Parameters<typeof CardPaymentForm>[0]> = {}) {
  render(
    <CardPaymentForm
      paymentId="payment"
      price="$14.99"
      country="SK"
      countries={[{ code: 'SK', name: 'Slovakia' }]}
      successUrl="/account/billing?success=true"
      cancelUrl="/account/billing"
      message={null}
      confirming={false}
      {...props}
    />
  );
}
function fill(number = '4111111111111111') {
  form();
  const type = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  type('Name on card', 'Test Person');
  type('Card number', number);
  type('Expiry (MM/YY)', '1239');
  type('Security code', '123');
  fireEvent.click(screen.getByRole('button', { name: 'Pay $14.99' }));
}

it('sends the card to the gateway and only its tokens to this server', async () => {
  rpc.pay.mockResolvedValue({ status: 'declined', message: 'Card declined.' });
  fill();
  expect((await screen.findByRole('alert')).textContent).toBe('Card declined.');
  expect(gateway).toHaveBeenCalledTimes(2);
  expect(gateway.mock.calls[0]?.[0]).toBe('https://gateway.invalid/token');
  expect(String(gateway.mock.calls[0]?.[1]?.body)).toContain(
    'CARD_PAN=4111111111111111'
  );
  const sent = JSON.stringify([rpc.prepare.mock.calls, rpc.pay.mock.calls]);
  expect(sent).toContain('"token":"token-1","spareToken":"token-2"');
  // As the server gets it: the code and the expiry, but never the number.
  expect(sent).toContain('"code":"123"');
  expect(sent).toContain('"expiry":"122039"');
  expect(sent).not.toMatch(/4111|12\/39/);
  // The code is typed again for every attempt, the button works again.
  expect(screen.getByLabelText<HTMLInputElement>('Security code').value).toBe(
    ''
  );
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Pay $14.99' })
      .disabled
  ).toBe(false);
});

it('asks nobody when the card cannot be right', async () => {
  fill('4111111111111112');
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Check the card number.'
  );
  expect(rpc.prepare).not.toHaveBeenCalled();
  expect(gateway).not.toHaveBeenCalled();
});

it('waits instead of offering a second charge when the answer is lost', async () => {
  rpc.pay.mockRejectedValue(new Error('network'));
  fill();
  expect(
    await screen.findByText('Your payment is being confirmed.')
  ).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});

it('closes the form after the last allowed card', async () => {
  rpc.pay.mockResolvedValue({ status: 'failed', message: null });
  fill();
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Pay $14.99' })
        .disabled
    ).toBe(true)
  );
  expect(screen.getByText('Back to billing')).toBeTruthy();
});

it('pays with the default saved card and sends no card data', async () => {
  rpc.paySaved.mockResolvedValue({ status: 'declined', message: 'Declined.' });
  form({ savedCards: cards, alternative: <p>Other way</p> });
  expect(screen.queryByLabelText('Card number')).toBeNull();
  expect(screen.queryByText('Other way')).toBeNull();
  const button = screen.getByRole('button', { name: 'Pay $14.99' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect((await screen.findByRole('alert')).textContent).toBe('Declined.');
  expect(rpc.paySaved).toHaveBeenCalledTimes(1);
  expect(rpc.prepare).toHaveBeenCalledWith({
    paymentId: 'payment',
    savedCardId: 'second',
  });
  expect(rpc.paySaved.mock.calls[0]?.[0].card.id).toBe('second');
  expect(gateway).not.toHaveBeenCalled();
  expect(rpc.pay).not.toHaveBeenCalled();
  // Only a declined card brings the other way to pay.
  expect(screen.getByText('Other way')).toBeTruthy();
});

it('switches between a saved and a new card', () => {
  form({ savedCards: cards });
  fireEvent.click(screen.getByText('Add New Card'));
  fireEvent.change(screen.getByLabelText('Security code'), {
    target: { value: '123' },
  });
  fireEvent.click(screen.getByText('Back to Saved Cards'));
  expect(screen.queryByLabelText('Security code')).toBeNull();
  fireEvent.click(screen.getByText('Add New Card'));
  expect(screen.getByLabelText<HTMLInputElement>('Security code').value).toBe(
    ''
  );
});
