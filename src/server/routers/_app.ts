import { createTRPCRouter } from '../trpc';
import { ageVerificationRouter } from './age-verification';
import { aiRouter } from './ai';
import { analyticsRouter } from './analytics';
import { auditRouter } from './audit';
import { authRouter } from './auth';
import { categoriesRouter } from './categories';
import { cmsRouter } from './cms';
import { cmsLinkRouter } from './cms-link';
import { contentSearchRouter } from './content-search';
import { customFieldsRouter } from './custom-fields';
import { formsRouter } from './forms';
import { jobQueueRouter } from './job-queue';
import { mediaRouter } from './media';
import { menusRouter } from './menus';
import { notificationsRouter } from './notifications';
import { optionsRouter } from './options';
import { organizationsRouter } from './organizations';
import { portfolioRouter } from './portfolio';
import { projectsRouter } from './projects';
import { reactionsRouter } from './reactions';
import { redirectsRouter } from './redirects';
import { revisionsRouter } from './revisions';
import { showcaseRouter } from './showcase';
import { tagsRouter } from './tags';
import { usersRouter } from './users';
import { webhooksRouter } from './webhooks';

import { projectRouters } from '@/config/trpc-routers';
import { moduleRouters } from '@/generated/module-routers';

/**
 * Root tRPC router — combines all sub-routers.
 * Module routers are auto-generated from indigo.config.ts via `bun run indigo:sync`.
 */
export const appRouter = createTRPCRouter({
  // ─── Core routers (always present) ────────────────────────────────────────
  ageVerification: ageVerificationRouter,
  ai: aiRouter,
  analytics: analyticsRouter,
  audit: auditRouter,
  auth: authRouter,
  categories: categoriesRouter,
  cms: cmsRouter,
  cmsLink: cmsLinkRouter,
  contentSearch: contentSearchRouter,
  customFields: customFieldsRouter,
  forms: formsRouter,
  jobQueue: jobQueueRouter,
  media: mediaRouter,
  menus: menusRouter,
  notifications: notificationsRouter,
  options: optionsRouter,
  organizations: organizationsRouter,
  portfolio: portfolioRouter,
  projects: projectsRouter,
  reactions: reactionsRouter,
  redirects: redirectsRouter,
  revisions: revisionsRouter,
  showcase: showcaseRouter,
  tags: tagsRouter,
  users: usersRouter,
  webhooks: webhooksRouter,
  // ─── Module routers (from indigo.config.ts) ───────────────────────────────
  ...moduleRouters,
  // ─── Project routers (from src/config/trpc-routers.ts) ─────────────────────
  ...projectRouters,
});

export type AppRouter = typeof appRouter;
