import '@testing-library/jest-dom/vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import EmailTemplatesPage from '@/app/dashboard/(panel)/settings/email-templates/page';

const state = vi.hoisted(() => ({
  rows: {} as Record<string, unknown>,
  save: vi.fn(),
  remove: vi.fn(),
  retry: vi.fn(),
  error: false,
  pending: false,
}));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (key: string) => key,
}));
vi.mock('@/store/toast-store', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock('@/components/ui/ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    onConfirm,
  }: {
    open: boolean;
    onConfirm: () => void;
  }) => (open ? <button onClick={onConfirm}>Confirm</button> : null),
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({ options: { getByPrefix: { invalidate: vi.fn() } } }),
    options: {
      getByPrefix: {
        useQuery: () => ({
          data: state.rows,
          isError: state.error,
          refetch: state.retry,
        }),
      },
      set: {
        useMutation: () => ({ mutate: state.save, isPending: state.pending }),
      },
      delete: {
        useMutation: () => ({ mutate: state.remove, isPending: false }),
      },
    },
  },
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  Object.assign(state, { rows: {}, error: false, pending: false });
});
function openGerman() {
  fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), {
    target: { value: 'de' },
  });
  const card = screen.getByRole('button', { name: /Subscription Expiring/ });
  fireEvent.click(card);
}
it('edits, previews and resets only the chosen language even with an English override', () => {
  const key = 'email.template.de.subscription-expiring';
  state.rows = {
    [key]: { subject: 'Deutsch', html: '<p>Ende</p>' },
    'email.template.en.subscription-expiring': {
      subject: 'English',
      html: '<p>End</p>',
    },
  };
  render(<EmailTemplatesPage />);
  openGerman();
  expect(screen.getByLabelText('Subject')).toHaveValue('Deutsch');
  expect(screen.getByText('{{endsAt}}')).toBeInTheDocument();
  const html = '<p>Am {{endsAt}}</p><img src="https://unused.invalid/logo">';
  fireEvent.change(screen.getByLabelText('HTML Body'), {
    target: { value: html },
  });
  const frame = screen.getByTitle('Preview');
  expect(frame).toHaveAttribute('sandbox', '');
  expect(frame.getAttribute('srcdoc')).toContain("default-src 'none'");
  expect(frame.getAttribute('srcdoc')).toContain(html);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(state.save).toHaveBeenCalledExactlyOnceWith({
    key,
    value: { subject: 'Deutsch', html },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Reset to Default' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  expect(state.remove).toHaveBeenCalledExactlyOnceWith({ key });
});
it('shows fallback ownership and never offers to delete the English fallback from another language', () => {
  state.rows = {
    'email.template.en.subscription-expiring': {
      subject: 'English',
      html: '<p>End</p>',
    },
  };
  render(<EmailTemplatesPage />);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'de' } });
  const card = screen.getByRole('button', { name: /Subscription Expiring/ });
  expect(within(card).getByText(/English/)).toBeInTheDocument();
  fireEvent.click(card);
  expect(screen.getByLabelText('Subject')).toHaveValue('');
  expect(screen.queryByRole('button', { name: 'Reset to Default' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
});
it('does not edit a failed read as if no overrides existed', () => {
  state.error = true;
  render(<EmailTemplatesPage />);
  expect(screen.queryByText('Subscription Expiring')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(state.retry).toHaveBeenCalledOnce();
});
it('blocks competing operations during save', () => {
  state.rows = {
    'email.template.de.subscription-expiring': {
      subject: 'Deutsch',
      html: '<p>Ende</p>',
    },
  };
  state.pending = true;
  render(<EmailTemplatesPage />);
  openGerman();
  for (const name of ['Back', 'Reset to Default', 'Save'])
    expect(screen.getByRole('button', { name })).toBeDisabled();
  expect(screen.getByLabelText('Subject')).toBeDisabled();
});

it('preserves the draft but blocks writes if a later read fails', () => {
  state.rows = {
    'email.template.de.subscription-expiring': {
      subject: 'Deutsch',
      html: '<p>Alt</p>',
    },
  };
  const view = render(<EmailTemplatesPage />);
  openGerman();
  fireEvent.change(screen.getByLabelText('Subject'), {
    target: { value: 'Draft' },
  });
  state.error = true;
  view.rerender(<EmailTemplatesPage />);
  expect(screen.getByLabelText('Subject')).toHaveValue('Draft');
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  expect(
    screen.getByRole('button', { name: 'Reset to Default' })
  ).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(state.retry).toHaveBeenCalledOnce();
});
