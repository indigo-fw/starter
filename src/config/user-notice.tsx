'use client';

import { BlockUserDialog } from '@/components/admin/BlockUserDialog';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { toast } from '@/store/toast-store';

/** Shows the Warn button on the account page. A project that sets it handles `kind` 'warning'. */
export const USERS_CAN_BE_WARNED: boolean = false;

/** What opens when staff block or warn an account in the administration. */
export function UserNoticeDialog({
  member,
  onDone,
  onClose,
}: {
  kind: 'block' | 'warning';
  member: { id: string; name: string | null; guest?: boolean };
  /** Current staff browser session. */
  browserId: string;
  onDone: () => void;
  onClose: () => void;
}) {
  const __ = useAdminTranslations();
  const block = trpc.users.ban.useMutation({
    onSuccess: () => {
      toast.success(__('User blocked'));
      onDone();
    },
    onError: (error) => toast.error(error.message),
  });
  return (
    <BlockUserDialog
      name={member.name || __('this member')}
      busy={block.isPending}
      onConfirm={(reason) => block.mutate({ id: member.id, reason })}
      onCancel={onClose}
    />
  );
}
