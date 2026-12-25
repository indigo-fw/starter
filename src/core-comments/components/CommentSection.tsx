'use client';

import { useMemo } from 'react';

import '../styles/comments.css';
import { CommentForm } from './CommentForm';
import { CommentItem } from './CommentItem';

import { useSession } from '@/lib/auth-client';
import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

interface CommentSectionProps {
  targetType: string;
  targetId: string;
}

export function CommentSection({ targetType, targetId }: CommentSectionProps) {
  const __ = useBlankTranslations();
  const { data: session } = useSession();
  const currentUserId = session?.user?.id;

  const { data: commentsData, isLoading } = trpc.comments.list.useQuery({
    targetType,
    targetId,
    limit: 100,
  });

  const { data: count } = trpc.comments.count.useQuery({
    targetType,
    targetId,
  });

  // Build thread tree: group direct children by parentId. `items` lives
  // inside the memo so the dependency is the stable query result, not a
  // fresh `?? []` array identity every render.
  const { topLevel, repliesByParent } = useMemo(() => {
    const items = commentsData?.items ?? [];
    const top: typeof items = [];
    const byParent = new Map<string, typeof items>();

    for (const item of items) {
      if (!item.parentId) {
        top.push(item);
      } else {
        const list = byParent.get(item.parentId) ?? [];
        list.push(item);
        byParent.set(item.parentId, list);
      }
    }

    return { topLevel: top, repliesByParent: byParent };
  }, [commentsData]);

  return (
    <section className="comment-section">
      <h3 className="comment-section-header">
        {__('Comments')}
        {count !== undefined && (
          <span className="comment-count">
            ({__._n('%d comment', '%d comments', count)})
          </span>
        )}
      </h3>

      {currentUserId ? (
        <CommentForm targetType={targetType} targetId={targetId} />
      ) : (
        <div className="comment-login-prompt">
          {__('Sign in to leave a comment.')}
        </div>
      )}

      {isLoading ? (
        <div className="comment-empty">{__('Loading comments...')}</div>
      ) : topLevel.length === 0 ? (
        <div className="comment-empty">
          {__('No comments yet. Be the first to comment!')}
        </div>
      ) : (
        <div className="comment-list">
          {topLevel.map((comment) => (
            <CommentItem
              key={comment.id}
              comment={comment}
              targetType={targetType}
              targetId={targetId}
              currentUserId={currentUserId}
              repliesByParent={repliesByParent}
              depth={0}
            />
          ))}
        </div>
      )}
    </section>
  );
}
