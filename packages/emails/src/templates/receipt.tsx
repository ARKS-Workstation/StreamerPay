import type { CompanyIdentity } from '@sp/config';
import { formatMoney } from '@sp/ui/format';

import { BaseLayout } from '../base-layout';
import {
  Capsule,
  Figures,
  InlineLink,
  Paragraph,
  PrimaryButton,
  Rule,
  SmallPrint,
  Subtitle,
  Title,
  type FigureRow,
} from '../parts';
import { MONO } from '../styles';

/** What somebody bought and what they paid: amounts from the order's row, never worked out here. */
export interface ReceiptOrder {
  id: string;
  /** The game's name. */
  game: string;
  /** Its store picture's address; null when there is none, or none we can show. */
  capsuleUrl: string | null;
  paidAt: Date;
  listPriceCents: bigint;
  /** The streamer's code and what it took off; null without one. */
  code: { code: string; discountCents: bigint } | null;
  taxCents: bigint;
  /** Whether the price has the tax in it already, and nothing was added (O6). */
  taxIncluded: boolean;
  totalCents: bigint;
}

/** A clause or a point of a list, with its own number or letter. */
export interface PrintedLine {
  mark: string;
  text: string;
  /** A point of the clause before it. */
  point: boolean;
}

export interface PrintedSection {
  number: string;
  title: string;
  lines: readonly PrintedLine[];
}

/** What the law wants in the receipt of somebody who may withdraw (plan 6.1 step 4). */
export interface ReceiptWithdrawal {
  /** The version of the text that these words are from, and where it stands whole. */
  version: string;
  url: string;
  /** That they asked for the download at once, and what it does; empty when they did not. */
  confirmation: readonly PrintedLine[];
  /** The information and the form. */
  sections: readonly PrintedSection[];
}

export interface ReceiptEmailProps {
  company: CompanyIdentity;
  origin?: string;
  order: ReceiptOrder;
  libraryUrl: string;
  withdrawal: ReceiptWithdrawal | null;
}

export const receiptSubject = ({ game }: Pick<ReceiptOrder, 'game'>): string =>
  `Your receipt for ${game}`;

/** "Mar 4, 2027, 09:00 UTC": an email cannot know its reader's time zone, so it names one. */
const utc = (date: Date): string =>
  `${new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
    hourCycle: 'h23',
    timeZone: 'UTC',
  }).format(date)} UTC`;

function figures(order: ReceiptOrder): FigureRow[] {
  const tax = formatMoney(order.taxCents);
  return [
    { label: 'Game', value: order.game },
    { label: 'List price', value: formatMoney(order.listPriceCents) },
    ...(order.code
      ? [{ label: `Code ${order.code.code}`, value: formatMoney(-order.code.discountCents) }]
      : []),
    ...(order.taxIncluded ? [] : [{ label: 'Tax', value: tax }]),
    { label: 'Total', value: formatMoney(order.totalCents), total: true },
    ...(order.taxIncluded ? [{ label: 'Tax, included', value: tax }] : []),
  ];
}

const printed = (lines: readonly PrintedLine[]) =>
  lines.map(({ mark, text, point }) => (
    <SmallPrint key={`${mark} ${text}`} indent={point}>
      {mark} {text}
    </SmallPrint>
  ));

/**
 * Receipt (design 10.2): what a buyer bought, what it cost line by line, the order's ID and the way
 * to their library. A buyer in the EU or the UK also finds here what the law wants them to have in
 * writing: what they agreed to at checkout, and how to withdraw (`content/legal/withdrawal.md`). It
 * is not commercial mail, so it has no unsubscribe link.
 */
export function ReceiptEmail({
  company,
  origin,
  order,
  libraryUrl,
  withdrawal,
}: ReceiptEmailProps) {
  return (
    <BaseLayout
      subject={receiptSubject(order)}
      preheader={`You paid ${formatMoney(order.totalCents)}. The game is in your library.`}
      company={company}
      {...(origin ? { origin } : {})}
    >
      {order.capsuleUrl ? <Capsule src={order.capsuleUrl} game={order.game} /> : null}
      <Title>It&apos;s yours.</Title>
      <Paragraph>
        {order.game} is in your library. Download it there and play. This email is your receipt.
      </Paragraph>
      <Figures rows={figures(order)} />
      <SmallPrint>Paid on {utc(order.paidAt)}</SmallPrint>
      <SmallPrint>
        Order ID
        <br />
        <span style={{ fontFamily: MONO }}>{order.id}</span>
      </SmallPrint>
      <PrimaryButton href={libraryUrl}>Go to your library</PrimaryButton>
      {withdrawal ? (
        <>
          <Rule />
          {withdrawal.confirmation.length > 0 ? (
            <>
              <Subtitle>What you agreed to at checkout</Subtitle>
              {printed(withdrawal.confirmation)}
            </>
          ) : null}
          {withdrawal.sections.map(({ number, title, lines }) => (
            <div key={number}>
              <Subtitle>
                {number}. {title}
              </Subtitle>
              {printed(lines)}
            </div>
          ))}
          <SmallPrint>
            These words are from version {withdrawal.version} of our{' '}
            <InlineLink href={withdrawal.url}>Withdrawal Wording</InlineLink>.
          </SmallPrint>
        </>
      ) : null}
    </BaseLayout>
  );
}
