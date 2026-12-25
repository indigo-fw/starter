import '@testing-library/jest-dom/vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { DiscountCodesTable } from '@/app/dashboard/(panel)/settings/billing/components/DiscountCodesTable';
import DiscountCodesPage from '@/app/dashboard/(panel)/settings/discount-codes/page';

const state = vi.hoisted(() => ({
  query: vi.fn(),
  remove: vi.fn(),
  save: vi.fn(),
  create: vi.fn(),
  catalogue: vi.fn(),
}));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (text: string) => text,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({}),
    billing: { listDiscountCodes: { useQuery: state.query } },
    discountCodes: {
      list: {
        useQuery: () => {
          const result = state.query();
          return {
            ...result,
            data: { browserId: 'staff', codes: result.data },
          };
        },
      },
      catalogue: {
        useQuery: () => {
          const result = state.catalogue() ?? {};
          return {
            ...result,
            data: { browserId: 'staff', options: [], ...result.data },
          };
        },
      },
      create: { useMutation: () => ({ mutate: state.create }) },
      update: { useMutation: () => ({ mutate: state.save }) },
      delete: { useMutation: () => ({ mutate: state.remove }) },
    },
  },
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
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('limits managed and issued rows and drops a stale confirmation when a reservation appears', () => {
  const data = ['External', 'Used', 'Fresh'].map((code, index) => ({
    id: code,
    code,
    managed: index === 0,
    canDelete: index === 2,
    discountType: 'percentage',
    discountValue: 15,
    maxUses: null,
    currentUses: 0,
  }));
  state.query.mockReturnValue({ data });
  const view = render(<DiscountCodesPage />);
  expect(screen.getByText('Managed separately')).toBeVisible();
  expect(screen.getAllByTitle('Edit')).toHaveLength(2);
  expect(
    within(screen.getByRole('row', { name: /Used/ })).queryByTitle('Delete')
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByTitle('Delete'));
  expect(screen.getByText('Confirm')).toBeVisible();
  state.query.mockReturnValue({
    data: data.map((item) => ({ ...item, canDelete: false })),
  });
  view.rerender(<DiscountCodesPage />);
  expect(screen.queryByText('Confirm')).not.toBeInTheDocument();
  expect(screen.queryByTitle('Delete')).not.toBeInTheDocument();
  state.query.mockReturnValue({ data, isError: true });
  view.rerender(<DiscountCodesPage />);
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Could not load discount codes.'
  );
  expect(screen.queryByTitle('Edit')).not.toBeInTheDocument();
  expect(state.remove).not.toHaveBeenCalled();
});

it.each([DiscountCodesPage, DiscountCodesTable])(
  'shows the scoped euro price, not the fallback, and clears cached terms after access loss %#',
  (Page) => {
    const data = [
      {
        id: 'one',
        code: 'EXAMPLE',
        managed: true,
        currentUses: 0,
        discountType: 'fixed_price',
        discountValue: 199,
        scoped: true,
        planSpecificDiscounts: {},
        terms: [
          {
            plan: 'membership-eur',
            interval: 'monthly',
            currency: 'eur',
            rule: { type: 'fixed_price', value: 899 },
          },
          {
            plan: 'membership-usd',
            interval: 'yearly',
            currency: 'usd',
            rule: { type: 'percentage', value: 30 },
          },
        ],
      },
      {
        id: 'two',
        code: 'OTHER',
        managed: true,
        currentUses: 0,
        discountType: 'fixed_price',
        discountValue: 399,
        terms: [
          {
            plan: null,
            interval: null,
            currency: null,
            rule: { type: 'fixed_price', value: 399 },
          },
        ],
      },
    ];
    state.query.mockReturnValue({ data });
    const view = render(<Page />);
    expect(
      screen.getByText('membership-eur · Monthly · EUR 8.99')
    ).toBeVisible();
    expect(screen.getByText('membership-usd · Yearly · 30%')).toBeVisible();
    expect(screen.getByText('3.99 in plan currency')).toBeVisible();
    expect(screen.queryByText(/1\.99|\$/)).toBeNull();
    state.query.mockReturnValue({ data, isError: true });
    view.rerender(<Page />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Could not load discount codes.'
    );
    expect(screen.queryByText(/8\.99/)).toBeNull();
  }
);

it('binds a price edit and deletion to the displayed revision, dropping both after a staff change', () => {
  const offer = {
    id: 'ordinary',
    code: 'EXAMPLE',
    revision: 'a'.repeat(64),
    isActive: true,
    managed: false,
    canDelete: true,
    discountType: 'percentage',
    discountValue: 15,
    maxUses: 10,
    maxUsesPerUser: 1,
    currentUses: 0,
  };
  state.query.mockReturnValue({ data: [offer] });
  const view = render(<DiscountCodesPage />);
  fireEvent.click(screen.getByTitle('Edit'));
  fireEvent.click(screen.getByRole('button', { name: 'Update' }));
  expect(state.save).toHaveBeenCalledWith(
    expect.objectContaining({
      browserId: 'staff',
      id: offer.id,
      expectedRevision: offer.revision,
    })
  );
  fireEvent.click(screen.getByTitle('Delete'));
  expect(screen.getByText('Confirm')).toBeVisible();
  state.query.mockReturnValue({
    data: [{ ...offer, revision: 'b'.repeat(64), discountValue: 5 }],
  });
  view.rerender(<DiscountCodesPage />);
  expect(screen.queryByText('Confirm')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent('This discount changed');
  expect(state.remove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTitle('Delete'));
  fireEvent.click(screen.getByText('Confirm'));
  expect(state.remove).toHaveBeenCalledWith({
    browserId: 'staff',
    id: offer.id,
    expectedRevision: 'b'.repeat(64),
  });
});

const catalogue = {
  revision: 'c'.repeat(64),
  options: [
    { plan: 'pro-eur', interval: 'monthly', currency: 'eur', priceCents: 1200 },
    {
      plan: 'pro-eur',
      interval: 'quarterly',
      currency: 'eur',
      priceCents: 3000,
    },
  ],
};
it('offers only explicitly filled periods with a positive saving and binds the catalogue', () => {
  state.catalogue.mockReturnValue({ data: catalogue });
  state.query.mockReturnValue({ data: [] });
  const view = render(<DiscountCodesPage />);
  fireEvent.click(screen.getByText('New Code'));
  fireEvent.change(screen.getByLabelText('Code'), {
    target: { value: 'welcome' },
  });
  fireEvent.click(screen.getByLabelText('Set first prices by plan and period'));
  const create = screen.getByRole('button', { name: 'Create' });
  expect(create).toBeDisabled();
  const amount = screen.getByRole('spinbutton', {
    name: /pro-eur.*Quarterly.*EUR 30\.00/,
  });
  fireEvent.change(amount, { target: { value: '3000' } });
  expect(create).toBeDisabled();
  fireEvent.change(amount, { target: { value: '1900' } });
  expect(create).toBeEnabled();
  fireEvent.click(create);
  expect(state.create).toHaveBeenCalledWith(
    expect.objectContaining({
      code: 'WELCOME',
      discountType: 'fixed_price',
      discountValue: null,
      browserId: 'staff',
      expectedCatalogue: catalogue.revision,
      planSpecificDiscounts: {
        kind: 'plan-intervals-v1',
        plans: {
          'pro-eur': { quarterly: { type: 'fixed_price', value: 1900 } },
        },
      },
    })
  );
  state.catalogue.mockReturnValue({
    data: { ...catalogue, revision: 'd'.repeat(64) },
  });
  view.rerender(<DiscountCodesPage />);
  expect(create).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent(/catalogue changed/);
});
it('edits an existing fixed scope and never silently replaces a missing plan', () => {
  const original = {
    id: 'fixed',
    code: 'FIX',
    revision: 'a'.repeat(64),
    isActive: true,
    managed: false,
    canDelete: true,
    discountType: 'fixed_price',
    discountValue: null,
    maxUses: 10,
    maxUsesPerUser: 1,
    currentUses: 0,
    planSpecificDiscounts: {
      kind: 'plan-intervals-v1',
      plans: { 'pro-eur': { monthly: { type: 'fixed_price', value: 750 } } },
    },
    terms: [
      {
        plan: 'pro-eur',
        interval: 'monthly',
        currency: 'eur',
        rule: { type: 'fixed_price', value: 750 },
      },
    ],
  };
  state.catalogue.mockReturnValue({ data: catalogue });
  state.query.mockReturnValue({ data: [original] });
  const view = render(<DiscountCodesPage />);
  fireEvent.click(screen.getByTitle('Edit'));
  const input = screen.getByRole('spinbutton', {
    name: /pro-eur.*Monthly.*EUR 12\.00/,
  });
  expect(input).toHaveValue(750);
  fireEvent.change(input, { target: { value: '650' } });
  fireEvent.click(screen.getByRole('button', { name: 'Update' }));
  expect(state.save).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedRevision: original.revision,
      browserId: 'staff',
      expectedCatalogue: catalogue.revision,
      planSpecificDiscounts: {
        kind: 'plan-intervals-v1',
        plans: { 'pro-eur': { monthly: { type: 'fixed_price', value: 650 } } },
      },
    })
  );
  state.catalogue.mockReturnValue({
    data: {
      ...catalogue,
      options: [catalogue.options[1]],
      revision: 'd'.repeat(64),
    },
  });
  view.rerender(<DiscountCodesPage />);
  expect(screen.getByRole('button', { name: 'Update' })).toBeDisabled();
  fireEvent.click(screen.getByTitle('Edit'));
  expect(screen.getByRole('status')).toHaveTextContent(
    'Existing prices are read-only'
  );
  expect(screen.queryByRole('spinbutton', { name: /Quarterly/ })).toBeNull();
  fireEvent.click(screen.getByLabelText('Active'));
  fireEvent.click(screen.getByRole('button', { name: 'Update' }));
  expect(state.save.mock.calls.at(-1)?.[0]).not.toHaveProperty(
    'planSpecificDiscounts'
  );
});

it('drops the draft on mixed sessions and hides both list and controls after a rejected catalogue refresh', () => {
  const data = [
    {
      id: 'one',
      code: 'PRIVATE',
      discountType: 'percentage',
      discountValue: 15,
      managed: false,
      canDelete: true,
      revision: 'a'.repeat(64),
      maxUsesPerUser: 1,
      currentUses: 0,
    },
  ];
  state.query.mockReturnValue({ data });
  state.catalogue.mockReturnValue({ data: catalogue });
  const view = render(<DiscountCodesPage />);
  fireEvent.click(screen.getByTitle('Edit'));
  fireEvent.click(screen.getByTitle('Delete'));
  expect(screen.getByText('Confirm')).toBeVisible();
  state.catalogue.mockReturnValue({
    data: { ...catalogue, browserId: 'another' },
  });
  view.rerender(<DiscountCodesPage />);
  expect(screen.queryByText('Confirm')).toBeNull();
  expect(screen.queryByText('PRIVATE')).toBeNull();
  expect(screen.queryByText('New Code')).toBeNull();
  state.catalogue.mockReturnValue({ data: catalogue });
  view.rerender(<DiscountCodesPage />);
  expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();
  expect(screen.queryByText('Confirm')).toBeNull();
  state.catalogue.mockReturnValue({ data: catalogue, isError: true });
  view.rerender(<DiscountCodesPage />);
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Could not load discount codes.'
  );
  expect(screen.queryByText('PRIVATE')).toBeNull();
  expect(state.remove).not.toHaveBeenCalled();
});
