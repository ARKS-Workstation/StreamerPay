/** A share in basis points as a percentage: 3000 is `30%`, 250 is `2.5%`. */
export function formatShare(bps: number): string {
  if (!Number.isInteger(bps) || bps < 0) throw new RangeError('a share is whole basis points');
  const whole = Math.trunc(bps / 100);
  const fraction = String(bps % 100)
    .padStart(2, '0')
    .replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}%` : `${whole}%`;
}
