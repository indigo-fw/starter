'use client';
import { type ReactNode, createContext, useContext } from 'react';

// A host layout supplies account panels without adding module imports to the base page.
const Sections = createContext<ReactNode>(null);
export function AccountSettingsSections({
  children,
  panels,
}: {
  children: ReactNode;
  panels: ReactNode;
}) {
  return <Sections.Provider value={panels}>{children}</Sections.Provider>;
}
export function AccountSettingsPanels({ disabled }: { disabled: boolean }) {
  const panels = useContext(Sections);
  return panels ? (
    <fieldset className="min-w-0" disabled={disabled}>
      {panels}
    </fieldset>
  ) : null;
}
