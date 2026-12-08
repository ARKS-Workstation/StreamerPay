import { CONSOLE_NAV } from './nav';

/** A console section that is not built yet: which task brings it, and what founders will do there. */
export interface PlannedSection {
  label: string;
  /** The task, or tasks, in docs/PROGRESS.md that build it. */
  arrives: string;
  /** What founders do there (plan 14.2). */
  what: string;
}

/**
 * The §14.2 sections still to build, by their path under `/console`. A section leaves this list
 * when its page lands: its own route then takes the path, ahead of `[section]`.
 */
export const PLANNED_SECTIONS: Readonly<Record<string, PlannedSection>> = {
  queue: {
    label: 'Queue',
    arrives: 'M1b.1b',
    what: 'The weekly digest of everything that needs a person, with the evidence: release, confirm, approve or reply.',
  },
  leads: {
    label: 'Leads',
    arrives: 'M1a.20 (import) and M1b.37',
    what: 'CSV import with a preview, the auto-reply import, lead status and wave scheduling.',
  },
  creators: {
    label: 'Creators',
    arrives: 'M1b.38a',
    what: 'Profile, tier, codes, channels, referral with the correction form, notes, pause and suspend.',
  },
  releases: {
    label: 'Releases',
    arrives: 'M3a.15',
    what: 'Builds uploaded by the release tool: publish to stable, playtest or early, mark required, roll back.',
  },
  games: {
    label: 'Games',
    arrives: 'M1b.17',
    what: 'Each game’s IGDB entry and Twitch category IDs.',
  },
  disputes: {
    label: 'Disputes',
    arrives: 'M2.15',
    what: 'Each dispute’s status and the evidence that was submitted.',
  },
  payouts: {
    label: 'Payouts',
    arrives: 'M2b.6',
    what: 'Draft, approve, export the bank file, mark paid with the reference, and failures.',
  },
  reconciliation: {
    label: 'Reconciliation',
    arrives: 'M2.35',
    what: 'Unmatched Stripe and bank items, invariant failures and the ledger export.',
  },
  messages: {
    label: 'Messages',
    arrives: 'M1a.16 (variant approval) and M1b.39',
    what: 'History per person, reply drafts and the variant approval queue.',
  },
  metrics: {
    label: 'Metrics',
    arrives: 'M1b.35',
    what: 'Each funnel metric as a tile, above its table by cohort.',
  },
  switches: {
    label: 'Kill switches',
    arrives: 'M1a.10b',
    what: 'Pause lead waves, agent nudges, checkout per game, overlay alerts and payout drafting, with a reason.',
  },
  settings: {
    label: 'Settings',
    arrives: 'M1a.10b',
    what: 'The agreed terms, read-only; they change only through a reviewed code change.',
  },
  'audit-log': {
    label: 'Audit log',
    arrives: 'M1a.10b',
    what: 'Every console action with its actor, before and after.',
  },
};

/** The slug of each sidebar section (`/console/<slug>`). */
export const CONSOLE_SECTION_SLUGS = CONSOLE_NAV.map((item) => item.href.replace('/console/', ''));
