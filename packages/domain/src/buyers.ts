/**
 * Who counts as another buyer (plan 7.1 and 5.3, PROPOSED P30; Creator Terms, "Different Buyers"): a
 * separate account whose card, email address and device are different too. `sameBuyer` in @sp/db is
 * the same rule for two orders in the database.
 */
export interface BuyerTraits {
  accountId: string;
  /** The simplified address; null once the account was emptied. */
  email: string | null;
  cardFingerprint: string | null;
  deviceHash: string | null;
}

const shared = (a: string | null, b: string | null) => a !== null && a === b;

/** Whether two orders are one buyer's: they have the account, the card, the address or the device in common. */
export function sameBuyer(a: BuyerTraits, b: BuyerTraits): boolean {
  return (
    a.accountId === b.accountId ||
    shared(a.email, b.email) ||
    shared(a.cardFingerprint, b.cardFingerprint) ||
    shared(a.deviceHash, b.deviceHash)
  );
}

/**
 * How many different buyers there are among some orders, counted up to `enough`: the most of them
 * that all differ from each other. If one buyer shares a card with a second and a device with a
 * third, the second and the third are still two.
 */
export function differentBuyers(orders: readonly BuyerTraits[], enough: number): number {
  let most = 0;
  /** Adds buyers from `rest`, all different from the `found` ones, until there are enough. */
  const add = (found: number, rest: readonly BuyerTraits[]): void => {
    most = Math.max(most, found);
    for (const [i, buyer] of rest.entries()) {
      if (most >= enough || found + rest.length - i <= most) return;
      add(
        found + 1,
        rest.slice(i + 1).filter((other) => !sameBuyer(buyer, other)),
      );
    }
  };
  add(0, orders);
  return Math.min(most, enough);
}

/**
 * The sales that went to different buyers (plan 9.11, P16), in the order given: all those of an
 * account, unless a sale has the card, the address or the device of one that counts already for
 * another account.
 */
export function salesToDifferentBuyers<Sale extends BuyerTraits>(sales: readonly Sale[]): Sale[] {
  const counted: Sale[] = [];
  for (const sale of sales) {
    const known = counted.some((one) => one.accountId !== sale.accountId && sameBuyer(one, sale));
    if (!known) counted.push(sale);
  }
  return counted;
}
