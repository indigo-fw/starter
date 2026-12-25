import { createTRPCRouter, sectionProcedure } from '../trpc';

import {
  changeTranslation,
  listTranslations,
  translationChange,
  translationList,
} from '@/core/lib/i18n/translation-editor';

const settings = sectionProcedure('settings').meta({ mcp: false });

/** Corrections of interface texts, at /dashboard/settings/translations. */
export const translationsRouter = createTRPCRouter({
  list: settings
    .input(translationList)
    .query(({ input }) => listTranslations(input)),
  change: settings
    .input(translationChange)
    .mutation(({ ctx, input }) =>
      changeTranslation(ctx.db, ctx.session.user.id, input)
    ),
});
