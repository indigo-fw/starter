import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import NewTicketPage from '@/app/(public)/account/support/new/page';

const state = vi.hoisted(() => ({
  query: '',
  owner: 'customer',
  banned: false,
  impersonatedBy: null as string | null,
  org: 'org',
  pending: false,
  sid: 'session',
  key: 'a'.repeat(64),
  receipt: null as string | null,
  lookupError: false,
  lookup: vi.fn(),
  placeholder: false,
  topics: true as boolean | undefined,
  refetch: vi.fn(),
  mutate: vi.fn(),
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: state.owner
      ? {
          user: { id: state.owner, banned: state.banned },
          session: {
            id: state.sid,
            userId: state.owner,
            impersonatedBy: state.impersonatedBy,
            activeOrganizationId: state.org,
          },
        }
      : null,
  }),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(state.query),
}));
vi.mock('@/components/Link', () => ({ Link: 'a' }));
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({}) }));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (s: string) => s,
}));
vi.mock('@/core-support/components/SupportFile', () => ({
  useSupportFile: () => ({ busy: false, field: () => null, drop: () => ({}) }),
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    support: {
      formStatus: {
        useQuery: ({
          attempt,
        }: {
          attempt?: { key: string; requestId: string };
        }) => {
          if (attempt) state.lookup(attempt);
          return {
            data: { key: state.key, id: state.receipt },
            isError: !!attempt && state.lookupError,
            refetch: state.refetch,
          };
        },
      },
      topicAvailability: {
        useQuery: () => ({
          data: state.topics,
          isPlaceholderData: state.placeholder,
          isError: state.topics === undefined,
          refetch: state.refetch,
        }),
      },
      create: {
        useMutation: () => ({ mutate: state.mutate, isPending: state.pending }),
      },
    },
  },
}));
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  state.receipt = null;
  state.sid = 'session';
  state.key = 'a'.repeat(64);
  state.lookupError = false;
  state.query = '';
  state.org = 'org';
  state.owner = 'customer';
  state.banned = false;
  state.impersonatedBy = null;
  state.pending = false;
  state.topics = true;
  vi.clearAllMocks();
});
it.each([
  '',
  'topic=payment&topic=payment',
  'topic=other',
  'topic=Payment',
  'subject=attack&text=attack',
])('ignores unknown or ambiguous topics %s', (q) => {
  state.query = q;
  render(<NewTicketPage />);
  expect(screen.getByLabelText('Subject')).toHaveProperty('value', '');
  expect(screen.getByLabelText('Description')).toHaveProperty('value', '');
  expect(state.mutate).not.toHaveBeenCalled();
});
it('offers a local editable subject and does not send on navigation or accept a blank payment request', () => {
  state.query = 'topic=payment&text=attack&subject=attack&priority=urgent';
  const view = render(<NewTicketPage />);
  expect(screen.getByLabelText('Subject')).toHaveProperty(
    'value',
    'Payment issue'
  );
  const field = screen.getByLabelText('Description');
  expect(field).toHaveProperty('value', '');
  expect(screen.getByText(/Never share card numbers/)).toBeTruthy();
  fireEvent.change(field, { target: { value: '   ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Submit Ticket' }));
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(state.mutate).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: '  Question  ' } });
  fireEvent.change(screen.getByLabelText('Subject'), {
    target: { value: ' My subject ' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Submit Ticket' }));
  expect(state.mutate).toHaveBeenCalledExactlyOnceWith(
    {
      formKey: state.key,
      requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
      subject: 'My subject',
      viewer: { owner: 'customer', organization: 'org' },
      topic: 'payment',
      body: 'Question',
      priority: 'normal',
      fileId: undefined,
    },
    expect.any(Object)
  );
  state.pending = true;
  view.rerender(<NewTicketPage />);
  fireEvent.submit(screen.getByRole('button', { name: 'Submitting...' }));
  expect(state.mutate).toHaveBeenCalledTimes(1);
  sessionStorage.clear();
  state.query = '';
  view.rerender(<NewTicketPage />);
  expect(screen.getByLabelText('Subject')).toHaveProperty('value', '');
  expect(screen.getByLabelText('Description')).toHaveProperty('value', '');
});

it('reuses the same attempt for a lost response and rotates it on edits', () => {
  render(<NewTicketPage />);
  const submit = () =>
    fireEvent.click(screen.getByRole('button', { name: 'Submit Ticket' }));
  fireEvent.change(screen.getByLabelText('Subject'), {
    target: { value: 'Synthetic' },
  });
  const field = screen.getByLabelText('Description');
  fireEvent.change(field, { target: { value: 'Original' } });
  submit();
  submit();
  fireEvent.change(field, { target: { value: 'Changed' } });
  submit();
  const ids = state.mutate.mock.calls.map(([v]) => v.requestId);
  expect(ids).toHaveLength(3);
  expect(ids[0]).toBe(ids[1]);
  expect(ids[1]).not.toBe(ids[2]);
});

it('keeps edits on topic changes and uses a separate request for a changed topic', () => {
  state.query = 'topic=payment';
  render(<NewTicketPage />);
  const subject = screen.getByLabelText('Subject');
  const topic = screen.getByLabelText('Topic');
  const submit = () =>
    fireEvent.click(screen.getByRole('button', { name: 'Submit Ticket' }));
  expect(topic).toHaveProperty('value', 'payment');
  fireEvent.change(topic, { target: { value: 'image' } });
  expect(subject).toHaveProperty('value', '');
  expect(screen.queryByText(/Never share card numbers/)).toBeNull();
  fireEvent.change(subject, { target: { value: 'Question' } });
  fireEvent.change(screen.getByLabelText('Description'), {
    target: { value: 'Details' },
  });
  submit();
  fireEvent.change(topic, { target: { value: 'account_deletion' } });
  expect(screen.getByText(/sends a request to support/)).toBeTruthy();
  expect(state.mutate).toHaveBeenCalledTimes(1);
  submit();
  const calls = state.mutate.mock.calls.map(([payload]) => payload);
  expect(calls[0]).toMatchObject({
    topic: 'image',
    subject: 'Question',
    body: 'Details',
  });
  expect(calls[1]).toMatchObject({
    topic: 'account_deletion',
    subject: 'Question',
    body: 'Details',
  });
  expect(calls[1].requestId).not.toBe(calls[0].requestId);
});
it('fills an empty deletion request and leaves it for the customer to send', () => {
  render(<NewTicketPage />);
  fireEvent.change(screen.getByLabelText('Topic'), {
    target: { value: 'account_deletion' },
  });
  expect(screen.getByLabelText('Subject')).toHaveProperty(
    'value',
    'Account deletion request'
  );
  expect(screen.getByLabelText('Description')).toHaveProperty(
    'value',
    'I would like to permanently delete my account and all personal data.'
  );
  expect(state.mutate).not.toHaveBeenCalled();
});
it('keeps the plain form working without topic storage', () => {
  state.topics = false;
  state.query = 'topic=payment';
  render(<NewTicketPage />);
  expect(screen.queryByLabelText('Topic')).toBeNull();
  fireEvent.change(screen.getByLabelText('Description'), {
    target: { value: 'Details' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Submit Ticket' }));
  expect(state.mutate.mock.calls[0]?.[0]).not.toHaveProperty('topic');
});

it('cannot send a payment form without knowing whether topics are installed', () => {
  state.topics = undefined;
  state.query = 'topic=payment';
  const view = render(<NewTicketPage />);
  fireEvent.change(screen.getByLabelText('Description'), {
    target: { value: 'Retain this draft' },
  });
  fireEvent.submit(screen.getByRole('button', { name: 'Submit Ticket' }));
  expect(state.mutate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(state.refetch).toHaveBeenCalledOnce();
  state.topics = true;
  state.placeholder = true;
  view.rerender(<NewTicketPage />);
  fireEvent.submit(screen.getByRole('button', { name: 'Submit Ticket' }));
  expect(state.mutate).not.toHaveBeenCalled();
  state.placeholder = false;
  view.rerender(<NewTicketPage />);
  fireEvent.click(screen.getByRole('button', { name: 'Submit Ticket' }));
  expect(state.mutate.mock.calls[0]?.[0]).toMatchObject({
    topic: 'payment',
    body: 'Retain this draft',
  });
});

it('clears private form fields on organization change and sign-out', () => {
  const view = render(<NewTicketPage />);
  fireEvent.change(screen.getByLabelText('Description'), {
    target: { value: 'Private' },
  });
  state.org = 'changed';
  view.rerender(<NewTicketPage />);
  expect(screen.getByLabelText('Description')).toHaveProperty('value', '');
  state.owner = '';
  view.rerender(<NewTicketPage />);
  expect(screen.queryByLabelText('Description')).toBeNull();
  expect(state.mutate).not.toHaveBeenCalled();
});

function sendForm() {
  const view = render(<NewTicketPage />);
  fireEvent.change(screen.getByLabelText('Subject'), {
    target: { value: 'Private topic' },
  });
  fireEvent.change(screen.getByLabelText('Description'), {
    target: { value: 'Private information' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Submit Ticket' }));
  return view;
}
it('recovers only the operation on reload and ignores stale success after a failed check', () => {
  const view = sendForm();
  const requestId = state.mutate.mock.calls[0]?.[0].requestId;
  expect(sessionStorage.length).toBe(1);
  expect(sessionStorage.getItem('support-form:' + state.key)).toBe(requestId);
  view.unmount();
  state.receipt = crypto.randomUUID();
  state.lookupError = true;
  const check = render(<NewTicketPage />);
  expect(state.lookup).toHaveBeenCalledWith({ key: state.key, requestId });
  expect(screen.queryByText('Open support ticket')).toBeNull();
  expect(screen.queryByText('New Ticket')).toBeNull();
  expect(screen.queryByLabelText('Description')).toBeNull();
  fireEvent.click(screen.getByText('Check again'));
  expect(state.refetch).toHaveBeenCalledOnce();
  state.lookupError = false;
  check.rerender(<NewTicketPage />);
  expect(
    screen.getByText('Open support ticket').getAttribute('href')
  ).toContain(state.receipt);
  fireEvent.click(screen.getByText('New Ticket'));
  expect(screen.getByLabelText('Subject')).toHaveProperty('value', '');
  expect(sessionStorage.length).toBe(0);
  expect(state.mutate).toHaveBeenCalledOnce();
});
it('only dismisses an absent ticket explicitly and never resubmits after a reload', () => {
  sendForm().unmount();
  render(<NewTicketPage />);
  expect(screen.getByText(/may still arrive/)).toBeTruthy();
  expect(screen.queryByLabelText('Description')).toBeNull();
  fireEvent.click(screen.getByText('New Ticket'));
  expect(screen.getByLabelText('Description')).toHaveProperty('value', '');
  expect(state.mutate).toHaveBeenCalledOnce();
});
it('does not resume across a changed browser session even for the same account', () => {
  const view = sendForm();
  state.key = 'b'.repeat(64);
  state.sid = 'other';
  view.rerender(<NewTicketPage />);
  expect(screen.getByLabelText('Description')).toHaveProperty('value', '');
  expect(state.lookup).not.toHaveBeenCalled();
});

it('keeps the original form and request on uncertain delivery without exposing internal details', () => {
  state.query = 'topic=payment';
  state.mutate.mockImplementationOnce((_, options) =>
    options.onError(new Error('private service response'))
  );
  render(<NewTicketPage />);
  const field = screen.getByLabelText('Description');
  fireEvent.change(field, { target: { value: 'My receipt' } });
  const send = screen.getByRole('button', { name: 'Submit Ticket' });
  fireEvent.click(send);
  expect(screen.getByRole('alert').textContent).toContain(
    'Could not confirm the ticket'
  );
  expect(document.body.textContent).not.toContain('private service response');
  expect(field).toHaveProperty('value', 'My receipt');
  fireEvent.click(send);
  expect(state.mutate.mock.calls[1]?.[0]).toEqual(
    state.mutate.mock.calls[0]?.[0]
  );
});

it('allows an owner appeal with a valid session and clears earlier form contents when the restriction changes', () => {
  const view = render(<NewTicketPage />);
  fireEvent.change(screen.getByLabelText('Subject'), {
    target: { value: 'Original draft' },
  });
  state.banned = true;
  view.rerender(<NewTicketPage />);
  expect(screen.getByLabelText('Subject')).toHaveProperty('value', '');
  fireEvent.change(screen.getByLabelText('Subject'), {
    target: { value: 'Appeal' },
  });
  fireEvent.change(screen.getByLabelText('Description'), {
    target: { value: 'Please review this restriction.' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Submit Ticket' }));
  expect(state.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      subject: 'Appeal',
      viewer: { owner: 'customer', organization: 'org' },
    }),
    expect.any(Object)
  );
  state.impersonatedBy = 'operator';
  view.rerender(<NewTicketPage />);
  expect(screen.queryByLabelText('Subject')).toBeNull();
});

it('distinguishes ticket limits from lost replies and links the inbox without discarding the receipt', () => {
  state.banned = true;
  state.mutate.mockImplementationOnce((_, options) =>
    options.onError({
      data: { code: 'TOO_MANY_REQUESTS' },
      message: 'Internal account detail',
    })
  );
  sendForm();
  expect(
    screen.getByText(
      'Ticket limit reached. Check your open tickets or try again later.'
    )
  ).toBeTruthy();
  expect(
    screen
      .getAllByRole('link', { name: 'Back to tickets' })
      .every((link) => link.getAttribute('href') === '/account/support')
  ).toBe(true);
  expect(document.body.textContent).not.toContain('Internal account detail');
  expect(screen.getByLabelText('Description')).toHaveProperty(
    'value',
    'Private information'
  );
  expect(sessionStorage.getItem('support-form:' + state.key)).toBe(
    state.mutate.mock.calls[0]?.[0].requestId
  );
});
