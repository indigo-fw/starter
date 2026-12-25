'use client';

import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

interface CommentCountProps {
  targetType: string;
  targetId: string;
  className?: string;
}

export function CommentCount({
  targetType,
  targetId,
  className,
}: CommentCountProps) {
  const __ = useBlankTranslations();
  const { data: count } = trpc.comments.count.useQuery({
    targetType,
    targetId,
  });

  if (count === undefined) return null;

  return (
    <span className={className ?? 'comment-count'}>
      {__._n('%d comment', '%d comments', count)}
    </span>
  );
}
