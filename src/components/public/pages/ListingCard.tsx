import { ContentLink } from './ContentLink';
import './pages.css';
import Image from 'next/image';

/** One page or article of a list. */
export function ListingCard({
  title,
  href,
  image,
  description,
  date,
}: {
  title: string;
  href: string;
  image?: string | null;
  description?: string | null;
  /** Already written in the language of the page. */
  date?: string;
}) {
  return (
    <ContentLink href={href} className="page-card group h-full">
      {image && /^(?:https?:\/)?\//.test(image) && (
        <span className="relative block aspect-video overflow-hidden border-b border-gray-700/30">
          <Image
            src={image}
            alt=""
            fill
            sizes="(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw"
            className="object-cover motion-safe:transition-transform motion-safe:duration-300 motion-safe:group-hover:scale-105"
          />
        </span>
      )}
      <span className="block p-6">
        <span
          role="heading"
          aria-level={2}
          className="page-card-title block text-xl font-bold"
        >
          {title}
        </span>
        {description && (
          <span className="mt-2 line-clamp-3 text-sm leading-relaxed text-gray-400">
            {description}
          </span>
        )}
        {date && (
          <span className="mt-4 inline-block rounded-full border border-brand-500/30 bg-linear-to-r from-brand-500/20 to-accent-500/20 px-2.5 py-1 text-xs text-brand-300">
            {date}
          </span>
        )}
      </span>
    </ContentLink>
  );
}
