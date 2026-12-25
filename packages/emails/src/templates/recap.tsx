import { formatMoney } from '@sp/ui/format';
import { Fragment } from 'react';

import { MonoBlock, Paragraph, SmallPrint, Subtitle, Figures, type FigureRow } from '../parts';
import { PayoutBar, type PayoutBarProps } from '../payout-bar';
import { NumbersEmail, type NumbersEmailProps } from './numbers';

/** One stream or video that a recap tells of, in the words of its card on the dashboard. */
export interface RecapPart {
  platform: 'twitch' | 'youtube';
  /** Its title, or its day. */
  name: string;
  /** What stands in place of the figures while there are none (`recapText` in @sp/domain). */
  nothing: string | null;
  /** What the amount is: "Pending", or "Your share" once some of it has cleared. */
  money: string;
  notes: readonly string[];
  /** From the ledger, like every figure here. */
  sales: number;
  cents: bigint;
  /** What one of their last streams brought; null for a video and for a first stream. */
  average: { streams: number; sales: number; cents: bigint } | null;
}

/** A stream or a video on which their link is missing, and the text that puts it right. */
export interface RecapLink {
  platform: 'twitch' | 'youtube';
  /** Null when it has no title that can be read. */
  title: string | null;
  text: string;
}

export interface RecapEmailProps extends Pick<NumbersEmailProps, 'company' | 'origin'> {
  /** What it tells of, the newest first. At least one. */
  recaps: readonly RecapPart[];
  bar: PayoutBarProps;
  links: readonly RecapLink[];
  dashboardUrl: string;
  /** A recap is mail that they can turn off. */
  unsubscribeUrl: string;
}

const noun = ({ platform }: Pick<RecapPart, 'platform'>) =>
  platform === 'twitch' ? 'stream' : 'video';
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** The one with something to tell leads, and among those the newest. */
const inOrder = (recaps: readonly RecapPart[]): readonly RecapPart[] => [
  ...recaps.filter(({ sales }) => sales > 0),
  ...recaps.filter(({ sales }) => sales === 0),
];

/** "Your stream brought 3 sales": no amount, since a subject shows on a lock screen. */
export function recapSubject(recaps: readonly Pick<RecapPart, 'platform' | 'sales'>[]): string {
  const [one, ...more] = recaps;
  if (one && more.length === 0) {
    return one.sales > 0
      ? `Your ${noun(one)} brought ${count(one.sales, 'sale')}`
      : `Your ${noun(one)} recap`;
  }
  const kinds = ['stream', 'video']
    .map((what) => ({ what, n: recaps.filter((recap) => noun(recap) === what).length }))
    .filter(({ n }) => n > 0)
    .map(({ what, n }) => count(n, what));
  return `Your recap: ${kinds.join(' and ')}`;
}

/** Its figures, each with what is usual for them. */
const figuresOf = ({ sales, money, cents, average }: RecapPart): FigureRow[] =>
  sales === 0
    ? []
    : [
        { label: 'Sales', value: String(sales) },
        ...(average ? [{ label: 'Sales, on average', value: String(average.sales) }] : []),
        { label: money, value: formatMoney(cents) },
        ...(average
          ? [{ label: 'Your share, on average', value: formatMoney(average.cents) }]
          : []),
      ];

/** What to know of its figures. */
const notesOf = ({ sales, notes, average }: RecapPart): string[] => [
  ...(sales > 0 && average
    ? [
        average.streams === 1
          ? 'The average is your stream before this one.'
          : `The averages are of your last ${average.streams} streams before this one.`,
      ]
    : []),
  ...notes,
];

/** What we know of a missing link, and where the text goes, as on the dashboard (plan 10.4). */
const MISSING = {
  twitch: {
    untitled: 'your stream',
    what: 'Nobody has come through your link since that stream started. Paste this in your chat and your About section:',
  },
  youtube: { untitled: 'your video', what: 'Paste this at the top of its description:' },
} as const;

/**
 * The recap after a stream or a new video (plan 9.10; design 10.2 Numbers): what it sold and what
 * that brings, beside the last streams, how far it is to a payout, and the text for a link that is
 * missing. Several on one day come as one message (T42). A stream without a sale gets one friendly
 * line. It tells nothing about a buyer.
 */
export function RecapEmail({
  recaps,
  bar,
  links,
  dashboardUrl,
  unsubscribeUrl,
  ...rest
}: RecapEmailProps) {
  const [lead, ...others] = inOrder(recaps);
  if (!lead) throw new RangeError('A recap tells of at least one stream or video.');
  const { sales, cents, money } = lead;
  const title = (part: RecapPart) => `Your ${noun(part)}: ${part.name}`;
  return (
    <NumbersEmail
      {...rest}
      subject={recapSubject(recaps)}
      preheader={
        sales > 0
          ? 'What it brings you, and how far that is to a payout.'
          : 'How it went, and how far you are to a payout.'
      }
      title={title(lead)}
      figure={
        sales === 0 ? '0 sales' : `${formatMoney(cents)}${money === 'Pending' ? ' pending' : ''}`
      }
      paragraphs={lead.nothing ? [lead.nothing] : []}
      rows={figuresOf(lead)}
      button={{ label: 'Open your dashboard', href: dashboardUrl }}
      unsubscribeUrl={unsubscribeUrl}
    >
      {notesOf(lead).map((note) => (
        <SmallPrint key={note}>{note}</SmallPrint>
      ))}
      {others.map((part, i) => (
        <Fragment key={i}>
          <Subtitle>{title(part)}</Subtitle>
          {part.nothing ? <Paragraph>{part.nothing}</Paragraph> : null}
          {part.sales > 0 ? <Figures rows={figuresOf(part)} /> : null}
          {notesOf(part).map((note) => (
            <SmallPrint key={note}>{note}</SmallPrint>
          ))}
        </Fragment>
      ))}
      <Subtitle>Your next payout</Subtitle>
      <PayoutBar {...bar} />
      {links.map(({ platform, title: name, text }, i) => (
        <Fragment key={i}>
          <Subtitle>
            {`Your link is missing on ${name ? `“${name}”` : MISSING[platform].untitled}`}
          </Subtitle>
          <Paragraph>{MISSING[platform].what}</Paragraph>
          <MonoBlock>{text}</MonoBlock>
        </Fragment>
      ))}
    </NumbersEmail>
  );
}
