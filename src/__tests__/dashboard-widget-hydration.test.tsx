import { type ReactNode } from 'react';

import { cleanup, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

import { DashboardWidgetGrid } from '@/components/admin/DashboardWidgetGrid';

vi.mock('@/core/store/preferences-store', () => ({
  usePreferencesStore: (
    select: (store: {
      hydrated: boolean;
      data: Record<string, unknown>;
    }) => unknown
  ) => select({ hydrated: false, data: {} }),
}));
vi.mock('@/config/dashboard-widgets', () => ({
  DASHBOARD_WIDGETS: [{ id: 'one', label: 'One', colSpan: 12 }],
  DEFAULT_WIDGET_ORDER: ['one'],
  DEFAULT_HIDDEN_WIDGETS: [],
  DASHBOARD_WIDGET_COMPONENTS: {
    one: ({ dragHandle }: { dragHandle: ReactNode }) => <div>{dragHandle}</div>,
  },
}));
afterEach(cleanup);
it('keeps keyboard instructions stable across server renders and unique for each grid', () => {
  const grids = (
    <>
      <DashboardWidgetGrid />
      <DashboardWidgetGrid />
    </>
  );
  const describe = () =>
    Array.from(
      renderToString(grids).matchAll(/aria-describedby="([^"]+)"/g),
      (match) => match[1]
    );
  const first = describe();
  expect(first).toHaveLength(2);
  expect(new Set(first).size).toBe(2);
  expect(describe()).toEqual(first);
  render(grids);
  const buttons = screen.getAllByRole('button', {
    name: 'Drag to reorder One',
  });
  for (const button of buttons) {
    const id = button.getAttribute('aria-describedby');
    expect(id && document.getElementById(id)?.textContent).toMatch(/space/i);
  }
});
