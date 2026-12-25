import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import AdminTicketDetailPage from '@/app/dashboard/(panel)/settings/support/[id]/page';
import type {
  SlotTicket,
  StaffTicketSlots,
} from '@/core-support/components/ticket-slots';

const ticket = {
  id: 'ticket-one',
  subject: 'Question',
  source: 'form',
  status: 'open',
  priority: 'normal',
  userId: 'customer',
  assignedTo: 'staff-one',
  assignees: [],
  createdAt: '2026-11-10T00:00:00Z',
  staffDraft: { available: false, draft: null },
  creator: null,
  messages: [
    { id: 'one', isStaff: false, body: 'Hello', createdAt: '2026-11-10' },
    { id: 'two', isStaff: true, body: 'Welcome', createdAt: '2026-11-10' },
  ],
} satisfies SlotTicket & Record<string, unknown>;

vi.mock('@/config/support-slots', () => ({
  staffTicketSlots: {
    MessageActions: ({ ticket, message, viewer }) => (
      <p>{['message', ticket.id, message.id, viewer.role].join(' ')}</p>
    ),
    ThreadExtras: ({ ticket, viewer }) => (
      <p>{['thread', ticket.source, viewer.id].join(' ')}</p>
    ),
    SidebarExtras: ({ ticket }) => <p>{'sidebar ' + ticket.userId}</p>,
  } satisfies StaffTicketSlots,
}));
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'ticket-one' }) }));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: { user: { id: 'staff-one', role: 'admin' }, session: { id: 's' } },
  }),
}));
vi.mock('@/core/lib/realtime/ws-client', () => ({ useChannel: vi.fn() }));
vi.mock('@/core-support/components/useSupportConfirm', () => ({
  useSupportConfirm: () => vi.fn(),
}));
vi.mock('@/core-support/components/SupportFile', () => ({
  useSupportFile: () => ({ field: () => null, reset: vi.fn() }),
  SupportDownload: () => null,
}));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (text: string) => text,
}));
vi.mock('@/lib/trpc/client', () => {
  const useMutation = () => ({ isPending: false, mutate: vi.fn() });
  return {
    trpc: {
      useUtils: () => ({}),
      support: {
        adminGet: { useInfiniteQuery: () => ({ data: { pages: [ticket] } }) },
        adminDraft: { useMutation },
        adminReply: { useMutation },
        changeStatus: { useMutation },
        assign: { useMutation },
      },
    },
  };
});
afterEach(cleanup);

it('gives every slot the ticket and the staff member in its own place', () => {
  render(<AdminTicketDetailPage />);
  expect(
    screen.getAllByText(/^(message|thread|sidebar) /).map((p) => p.textContent)
  ).toEqual([
    'message ticket-one one admin',
    'message ticket-one two admin',
    'thread form staff-one',
    'sidebar customer',
  ]);
});
