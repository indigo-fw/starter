export const ticketTopics = [
  'general',
  'image',
  'payment',
  'bug',
  'other',
  'account_deletion',
] as const;
export type TicketTopic = (typeof ticketTopics)[number];

export function topicLabel(topic: TicketTopic, __: (key: string) => string) {
  switch (topic) {
    case 'general':
      return __('General');
    case 'image':
      return __('Image issue');
    case 'payment':
      return __('Billing');
    case 'bug':
      return __('Bug report');
    case 'other':
      return __('Other');
    case 'account_deletion':
      return __('Account deletion');
  }
}
