import type { ComponentType } from 'react';

export interface UserDetailPanelProps {
  userId: string;
  /** Current staff browser session. Actions that change money or access send it back. */
  browserId: string;
}

/** Project sections of the account page in the administration, shown below the profile. */
export const USER_DETAIL_PANELS: readonly ComponentType<UserDetailPanelProps>[] =
  [];

/** Offered when staff block an account. Staff may always write their own reason. */
export const BLOCK_REASONS: readonly { value: string; label: string }[] = [];
