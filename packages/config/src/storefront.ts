/**
 * How the store's prices treat sales tax and VAT (open item O6, which the accountant answers):
 * `exclusive` adds it at checkout, `inclusive` means the price already holds it. The price block's
 * tax note (design 7.2) reads it, and so will Stripe's `tax_behavior` (plan 6.1 step 5).
 */
export type PriceTaxBehavior = 'exclusive' | 'inclusive';

export const PRICE_TAX_BEHAVIOR: PriceTaxBehavior = 'exclusive';

/**
 * How long a buyer's browser keeps the creator code it carries, in seconds. `null` keeps it until
 * the browser closes, which is the plan's "kept in the session" (6.1 step 1) for a visitor who has
 * not signed in. The owners decide it, against T11 (cookies alone earn nothing) and with the
 * lawyer's cookie decision (M1a.44).
 */
export const CODE_COOKIE_SECONDS: number | null = null;
