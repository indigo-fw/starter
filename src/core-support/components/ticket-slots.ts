import type { ComponentType } from 'react';

/** The signed-in staff member. Slots only shape the page: every procedure checks access itself. */
export interface TicketViewer {
  id: string;
  role: string | null | undefined;
}

export interface SlotTicket {
  id: string;
  /** Where the ticket came from, for tickets that another feature opened. */
  source: string;
  status: string;
  userId: string;
  assignedTo: string | null;
}

export interface SlotMessage {
  id: string;
  isStaff: boolean;
  body: string;
}

/**
 * What a project may add to the staff ticket page. Fill it in `src/config/support-slots.tsx`,
 * so the page itself stays the file of the module.
 */
export interface StaffTicketSlots {
  /** Below the text of every message. */
  MessageActions?: ComponentType<{
    ticket: SlotTicket;
    message: SlotMessage;
    viewer: TicketViewer;
  }>;
  /** Between the thread and the reply form. */
  ThreadExtras?: ComponentType<{ ticket: SlotTicket; viewer: TicketViewer }>;
  /** Cards between the details and the status of the ticket. */
  SidebarExtras?: ComponentType<{ ticket: SlotTicket; viewer: TicketViewer }>;
}
