import { ApiKeyManager } from '../components/ApiKeyManager';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const ui = vi.hoisted(() => ({ mutate: vi.fn() }));
vi.mock('@/core/hooks', () => ({ useConfirm: () => vi.fn() }));
vi.mock('../components/AgentConnectPanel', () => ({
  AgentConnectPanel: () => null,
}));
vi.mock('@/lib/trpc/client', () => {
  const command = { useMutation: () => ({ mutate: ui.mutate }) };
  return {
    trpc: {
      useUtils: () => ({}),
      apiKeys: {
        list: { useQuery: () => ({ data: [] }) },
        getScopes: {
          useQuery: () => ({
            data: [{ id: 'read:posts', label: 'Read posts' }],
          }),
        },
        create: command,
        revoke: command,
        roll: command,
        updateScopes: command,
      },
    },
  };
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it('requires deliberate scope selection for new keys', () => {
  render(<ApiKeyManager __={(x) => x} />);
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'My key' },
  });
  const create = screen.getByRole('button', { name: 'Create Key' });
  expect(create.hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByText('Read posts'));
  fireEvent.click(create);
  expect(ui.mutate).toHaveBeenCalledWith({
    name: 'My key',
    scopes: ['read:posts'],
  });
});
