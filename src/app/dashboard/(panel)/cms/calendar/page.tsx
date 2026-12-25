'use client';

import { Suspense } from 'react';

import { calendarSection } from './section';
import { Loader2 } from 'lucide-react';

import { adminPanel } from '@/config/routes';
import { ContentCalendar } from '@/core/components/cms/ContentCalendar';

export default function CalendarPage() {
  return (
    <>
      <main className="dash-main">
        <div className="dash-inner">
          <Suspense
            fallback={
              <div className="calendar-loading flex items-center justify-center py-20">
                <Loader2 className="h-6 w-6 animate-spin text-(--text-muted)" />
              </div>
            }
          >
            <ContentCalendar
              editUrlBuilder={(section, id) => adminPanel.cmsItem(section, id)}
              resolveSection={calendarSection}
            />
          </Suspense>
        </div>
      </main>
    </>
  );
}
