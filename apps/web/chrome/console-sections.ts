import { CONSOLE_NAV } from './nav';

/** A console section that is not built yet: which task brings it, and what founders will do there. */
export interface PlannedSection {
  label: string;
  /** The task, or tasks, in docs/PROGRESS.md that build it. */
  arrives: string;
  /** What founders do there (plan 14.2). */
  what: string;
  /** A page of the section that is there already. */
  ready?: { href: string; label: string };
}

/**
 * The §14.2 sections still to build, by their path under `/console`. A section leaves this list
 * when its page lands: its own route then takes the path, ahead of `[section]`.
 */
export const PLANNED_SECTIONS: Readonly<Record<string, PlannedSection>> = {
  creators: {
    label: 'Creators',
    arrives: 'M1b.38a',
    what: 'Profile, tier, codes, channels, referral with the correction form, notes, pause and suspend.',
    ready: { href: '/console/creators/pages', label: 'Reported pages' },
  },
  releases: {
    label: 'Releases',
    arrives: 'M3a.15',
    what: 'Builds uploaded by the release tool: publish to stable, playtest or early, mark required, roll back.',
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
  metrics: {
    label: 'Metrics',
    arrives: 'M1b.35',
    what: 'Each funnel metric as a tile, above its table by cohort.',
  },
};

/** The slug of each sidebar section (`/console/<slug>`). */
export const CONSOLE_SECTION_SLUGS = CONSOLE_NAV.map((item) => item.href.replace('/console/', ''));
