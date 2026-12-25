'use client';

import type { ReactNode } from 'react';

import { Finder } from './finder';
import { LeadList, type LeadListRow } from './lead-import';

interface Found {
  leads: LeadListRow[];
  /** There are more than these. */
  more: boolean;
}

function inWords(typed: string, { leads, more }: Found): string {
  if (leads.length === 0) return `No lead matches “${typed}”.`;
  if (more) return `More than ${leads.length} leads match “${typed}”. Type more of it.`;
  return `${leads.length === 1 ? '1 lead matches' : `${leads.length} leads match`} “${typed}”.`;
}

/**
 * Finds a lead by an address, a name or a channel (plan 14.2 Leads). What it finds takes the place
 * of the whole list, `children`, until the founder asks for that again.
 */
export const LeadFinder = ({ children }: { children: ReactNode }) => (
  <Finder<Found>
    label="Find a lead"
    help="By an address, a name or a channel."
    path="/console/api/leads/find"
    says={inWords}
    results={({ leads }) =>
      leads.length > 0 ? <LeadList label="Leads found" rows={leads} /> : null
    }
    back="Show all leads"
  >
    {children}
  </Finder>
);
