/**
 * How the store's prices treat sales tax and VAT (open item O6, which the accountant answers):
 * `exclusive` adds it at checkout, `inclusive` means the price already holds it. The price block's
 * tax note (design 7.2) reads it, and so will Stripe's `tax_behavior` (plan 6.1 step 5).
 */
export type PriceTaxBehavior = 'exclusive' | 'inclusive';

export const PRICE_TAX_BEHAVIOR: PriceTaxBehavior = 'exclusive';
