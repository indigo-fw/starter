import {
  ArrowRight,
  BarChart3,
  BookOpen,
  Bot,
  CreditCard,
  ExternalLink,
  FileText,
  Image,
  LayoutDashboard,
  MessageCircle,
  Mic,
  Palette,
  Settings,
  Shield,
  Users,
} from 'lucide-react';
import type { Metadata } from 'next';

import { CmsSlotContent } from '@/components/CmsSlotContent';
import { Link } from '@/components/Link';
import '@/config/canonical-init';
import { siteConfig } from '@/config/site';
import { buildCanonicalUrl } from '@/core/lib/seo/canonical';
import { withMetadataSite } from '@/core/lib/seo/metadata-site';
import { INSTALLED_MODULE_IDS } from '@/generated/module-nav';
import { getPageCmsOverride } from '@/lib/cms-override';
import { getLocale } from '@/lib/locale-server';
import { getServerTranslations } from '@/lib/translations-server';

export async function generateMetadata(): Promise<Metadata> {
  return withMetadataSite(homeMetadata);
}

async function homeMetadata(): Promise<Metadata> {
  const locale = await getLocale();
  const cms = await getPageCmsOverride('');
  return {
    title: cms?.seo.seoTitle || siteConfig.seo.title,
    description: cms?.seo.metaDescription || siteConfig.seo.description,
    ...(cms?.seo.noindex && { robots: { index: false, follow: false } }),
    openGraph: { locale },
    alternates: {
      canonical: buildCanonicalUrl('/', locale),
    },
  };
}

export default async function DemoHomePage() {
  const _locale = await getLocale();
  const __ = await getServerTranslations();
  const _cms = await getPageCmsOverride('');

  // The free version has no paid modules, so their pages must not be offered.
  const installed = new Set<string>(INSTALLED_MODULE_IDS);

  const features = [
    {
      icon: Bot,
      module: 'core-chat',
      title: __('Browse Characters'),
      description: __(
        '30 AI characters with filters, pagination, and video hover.'
      ),
      href: '/characters',
    },
    {
      icon: MessageCircle,
      module: 'core-chat',
      title: __('AI Chat'),
      description: __(
        'Real-time text chat with LLM streaming and typing animation.'
      ),
      href: '/chat',
      badge: 'WebSocket',
    },
    {
      icon: Image,
      module: 'core-chat',
      title: __('Image Generation'),
      description: __(
        'Full keyword orchestration — type "send me a photo" in chat.'
      ),
      href: '/chat',
    },
    {
      icon: Mic,
      module: 'core-chat',
      title: __('Voice Calls'),
      description: __(
        'Call AI characters — STT → LLM → TTS with per-minute billing.'
      ),
      href: '/chat',
      badge: __('New'),
    },
    {
      icon: LayoutDashboard,
      title: __('Admin Dashboard'),
      description: __(
        'Content, users, settings, analytics, provider management.'
      ),
      href: '/dashboard',
    },
    {
      icon: FileText,
      title: __('CMS'),
      description: __(
        'Blog, pages, portfolio, categories, tags — config-driven.'
      ),
      href: '/blog',
    },
    {
      icon: CreditCard,
      module: 'core-subscriptions',
      title: __('Billing & Tokens'),
      description: __('Stripe subscriptions, token balance, discount codes.'),
      href: '/account/billing',
    },
    {
      icon: Users,
      title: __('Organizations'),
      description: __('Multi-tenant with roles for billing scoping.'),
      href: '/account',
    },
    {
      icon: Shield,
      module: 'core-chat',
      title: __('Moderation'),
      description: __('Keyword filter + audit log + auto-block.'),
      href: '/dashboard/settings/chat/flagged',
    },
    {
      icon: BarChart3,
      module: 'core-chat',
      title: __('Analytics'),
      description: __('Character stats, user activity, provider health.'),
      href: '/dashboard/settings/chat/stats',
    },
    {
      icon: Settings,
      module: 'core-chat',
      title: __('AI Providers'),
      description: __('DB-stored with encryption, round-robin, fallback.'),
      href: '/dashboard/settings/chat/providers',
    },
    {
      icon: Palette,
      title: __('Theme & Branding'),
      description: __('OKLCH design tokens, dark mode, CSS variables.'),
      href: '/dashboard/settings',
    },
  ].filter((feature) => !feature.module || installed.has(feature.module));

  return (
    <div className="flex flex-col">
      {/* Hero */}
      <section className="relative overflow-hidden py-16 sm:py-24">
        <div className="relative z-10 app-container text-center">
          <div className="mb-6 inline-flex items-center rounded-full bg-brand-500/10 px-3 py-1 text-xs font-medium text-brand-500">
            {__('Live Demo — resets hourly')}
          </div>

          <h1 className="mx-auto max-w-3xl text-4xl leading-tight font-bold tracking-tight text-(--text-primary) sm:text-5xl">
            {siteConfig.name}
          </h1>

          <p className="mx-auto mt-4 max-w-2xl text-lg text-(--text-secondary)">
            {__(
              'Describe what you want. Your agent ships it — one open-source foundation your coding agent shapes into a website, a blog, a shop, or a full SaaS.'
            )}
          </p>

          <div className="mt-6 flex flex-wrap justify-center gap-3">
            {installed.has('core-chat') && (
              <Link
                href="/characters"
                className="btn btn-primary rounded-xl px-6 py-3 text-sm font-semibold shadow-lg shadow-brand-500/20"
              >
                {__('Browse Characters')}
              </Link>
            )}
            <Link
              href="/dashboard"
              className={`btn ${installed.has('core-chat') ? 'btn-secondary' : 'btn-primary'} rounded-xl px-6 py-3 text-sm font-semibold`}
            >
              {__('Admin Dashboard')}
            </Link>
          </div>
        </div>
      </section>

      {/* Feature grid */}
      <section className="app-section-alt py-16">
        <div className="app-container">
          <h2 className="mb-3 text-center text-2xl font-bold text-(--text-primary)">
            {__('Explore the Features')}
          </h2>
          <p className="mx-auto mb-12 max-w-lg text-center text-sm text-(--text-secondary)">
            {__(
              'Click any card to see it in action. Everything is live and functional.'
            )}
          </p>

          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {features.map((f) => (
              <Link
                key={f.href + f.title}
                href={f.href}
                className="group relative rounded-xl border border-(--border-primary) bg-(--surface-primary) p-5 transition-all hover:border-brand-500/30 hover:shadow-lg hover:shadow-brand-500/5"
              >
                {f.badge && (
                  <span className="absolute top-3 right-3 rounded-full bg-brand-500/10 px-2 py-0.5 text-[10px] font-semibold text-brand-500">
                    {f.badge}
                  </span>
                )}
                <div className="mb-3 flex h-9 w-9 items-center justify-center rounded-lg bg-brand-500/10 text-brand-500 transition-colors group-hover:bg-brand-500 group-hover:text-white">
                  <f.icon size={18} />
                </div>
                <h3 className="text-sm font-semibold text-(--text-primary)">
                  {f.title}
                </h3>
                <p className="mt-1.5 text-xs leading-relaxed text-(--text-secondary)">
                  {f.description}
                </p>
                <div className="mt-3 flex items-center gap-1 text-xs text-brand-500 opacity-0 transition-opacity group-hover:opacity-100">
                  <span>{__('Explore')}</span>
                  <ArrowRight size={12} />
                </div>
              </Link>
            ))}
          </div>
        </div>
      </section>

      {/* Tech stack */}
      <section className="py-16">
        <div className="app-container">
          <h2 className="mb-10 text-center text-2xl font-bold text-(--text-primary)">
            {__('Built With')}
          </h2>
          <div className="mx-auto flex max-w-3xl flex-wrap justify-center gap-3">
            {[
              'Next.js 16',
              'React 19',
              'TypeScript',
              'tRPC',
              'Drizzle ORM',
              'PostgreSQL',
              'Better Auth',
              'Tailwind CSS v4',
              'WebSocket',
              'BullMQ',
              'Redis',
              'Stripe',
              'Bun',
              'Zod',
            ].map((tech) => (
              <span
                key={tech}
                className="rounded-lg border border-(--border-primary) bg-(--surface-secondary) px-3 py-1.5 text-xs font-medium text-(--text-secondary)"
              >
                {tech}
              </span>
            ))}
          </div>
        </div>
      </section>

      {/* Modules */}
      <section className="app-section-alt py-16">
        <div className="app-container max-w-3xl">
          <h2 className="mb-3 text-center text-2xl font-bold text-(--text-primary)">
            {__('Modular Architecture')}
          </h2>
          <p className="mb-8 text-center text-sm text-(--text-secondary)">
            {__(
              'Install only what you need. Each module is a self-contained git subtree.'
            )}
          </p>
          <div className="space-y-2">
            {[
              {
                name: 'core-chat',
                desc: __('AI character chat, image/video gen, voice calls'),
                free: false,
              },
              {
                name: 'core-subscriptions',
                desc: __('Stripe subscriptions, tokens, discounts'),
                free: true,
              },
              {
                name: 'core-support',
                desc: __('AI support chat + ticket system'),
                free: true,
              },
              {
                name: 'core-docs',
                desc: __('Documentation system'),
                free: true,
              },
              {
                name: 'core-store',
                desc: __('E-commerce (products, cart, checkout)'),
                free: false,
              },
              {
                name: 'core-affiliates',
                desc: __('Referral tracking, commissions'),
                free: true,
              },
            ].map((mod) => (
              <div
                key={mod.name}
                className="flex items-center gap-3 rounded-lg border border-(--border-primary) bg-(--surface-primary) px-4 py-3"
              >
                <code className="min-w-[140px] font-mono text-xs text-brand-500">
                  {mod.name}
                </code>
                <span className="flex-1 text-xs text-(--text-secondary)">
                  {mod.desc}
                </span>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${mod.free ? 'bg-green-500/10 text-green-500' : 'bg-(--surface-secondary) text-(--text-tertiary)'}`}
                >
                  {mod.free ? __('Free') : __('Premium')}
                </span>
              </div>
            ))}
          </div>
          <p className="mt-6 text-center">
            <code className="text-xs text-(--text-tertiary)">
              bun run indigo add core-support
            </code>
          </p>
        </div>
      </section>

      {/* CTA */}
      <section className="py-16">
        <div className="app-container text-center">
          <h2 className="text-2xl font-bold text-(--text-primary)">
            {__('Ready to build?')}
          </h2>
          <p className="mt-2 text-sm text-(--text-secondary)">
            {__(
              'One prompt from clone to running product — hand the repo to your coding agent.'
            )}
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <a
              href="https://github.com/indigo-fw/starter"
              className="btn btn-primary inline-flex items-center gap-2 rounded-xl px-6 py-3 text-sm font-semibold shadow-lg shadow-brand-500/20"
            >
              <ExternalLink size={16} /> {__('Clone on GitHub')}
            </a>
            <a
              href="https://indigo-fw.dev"
              className="btn btn-secondary inline-flex items-center gap-2 rounded-xl px-6 py-3 text-sm font-semibold"
            >
              <Bot size={16} /> {__('What is Indigo?')}
            </a>
            <a
              href="https://indigo-fw.dev/docs"
              className="btn btn-secondary inline-flex items-center gap-2 rounded-xl px-6 py-3 text-sm font-semibold"
            >
              <BookOpen size={16} /> {__('Documentation')}
            </a>
          </div>
          <p className="mt-8 text-xs text-(--text-tertiary)">
            {__('Open core — Apache-2.0 framework, commercial premium modules')}
          </p>
        </div>
      </section>

      <CmsSlotContent slug="" />
    </div>
  );
}
