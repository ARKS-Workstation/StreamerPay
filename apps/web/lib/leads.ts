import { findLeads, type LeadRow } from '@sp/db';
import type { DateContext } from '@sp/ui/format';
import { z } from 'zod';

import { LEAD_STATUS } from '../chrome/lead-copy';
import type { LeadListRow } from '../console-ui/lead-import';
import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { readerDateContext } from './reader';

/** How the console shows a moment: the day and the minute, as this founder reads them. */
export const consoleMoment = ({ locale, timeZone }: DateContext): ((at: Date) => string) => {
  const format = new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone,
  });
  return (at) => format.format(at);
};

/** A form date is a day and no moment: the same everywhere. */
export const formDay = (day: string, { locale }: Pick<DateContext, 'locale'>): string =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(
    new Date(`${day}T00:00:00Z`),
  );

/** A lead's line in a list of leads. */
export function leadListRow(lead: LeadRow, dates: DateContext): LeadListRow {
  const moment = consoleMoment(dates);
  return {
    id: lead.id,
    email: lead.email,
    name: lead.name ?? '',
    formDate: lead.formDate ? formDay(lead.formDate, dates) : '',
    status: lead.status,
    statusLabel: LEAD_STATUS[lead.status].label,
    statusTone: LEAD_STATUS[lead.status].tone,
    wave: lead.waveStartsAt ? moment(lead.waveStartsAt) : '—',
    imported: moment(lead.createdAt),
  };
}

/** The most leads one search shows. */
export const LEADS_FOUND = 20;

/**
 * POST `{ find }`: the leads whose address, name or channel holds what a founder typed (plan 14.2).
 * A POST, so that no address stands in a link, a browser's history or a server's log.
 */
export function findLeadsRoute(
  getDeps: () => ConsoleDeps & { dates: () => Promise<DateContext> } = () => ({
    ...webConsoleDeps(),
    dates: readerDateContext,
  }),
) {
  return (request: Request): Promise<Response> =>
    withConsole<object>(async () => {
      const { sql, dates } = getDeps();
      const body = await parse(request, z.object({ find: plainText(200) }));
      if (!body.ok) return body.response;
      const [found, reading] = await Promise.all([
        findLeads(sql, body.value.find, LEADS_FOUND + 1),
        dates(),
      ]);
      return Response.json(
        {
          leads: found.slice(0, LEADS_FOUND).map((lead) => leadListRow(lead, reading)),
          more: found.length > LEADS_FOUND,
        },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }, getDeps)(request, {});
}
