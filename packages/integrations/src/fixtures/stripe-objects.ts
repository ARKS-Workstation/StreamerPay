import type Stripe from 'stripe';

/**
 * Stripe's objects as its API writes them, for `StripeStandIn`: every field of the SDK's own types,
 * with the value it has on a simple card payment. The compiler holds them to those types, so a
 * new version of the SDK that changes a shape is noticed here.
 */

export interface CheckoutToMake {
  id: string;
  created: number;
  expiresAt: number;
  priceCents: number;
  automaticTax: boolean;
  clientReferenceId: string | null;
  customerEmail: string | null;
  successUrl: string;
  cancelUrl: string | null;
  metadata: Record<string, string>;
  paymentMethods: string[] | null;
  url: string;
}

export function checkoutSession(made: CheckoutToMake): Stripe.Checkout.Session {
  return {
    id: made.id,
    object: 'checkout.session',
    adaptive_pricing: { enabled: false },
    after_expiration: null,
    allow_promotion_codes: null,
    allowed_payment_method_types: made.paymentMethods,
    amount_subtotal: made.priceCents,
    amount_total: made.priceCents,
    automatic_tax: {
      enabled: made.automaticTax,
      liability: made.automaticTax ? { type: 'self' } : null,
      provider: made.automaticTax ? 'stripe' : null,
      // The buyer has not said yet where they live.
      status: made.automaticTax ? 'requires_location_inputs' : null,
    },
    billing_address_collection: null,
    cancel_url: made.cancelUrl,
    client_reference_id: made.clientReferenceId,
    client_secret: null,
    collected_information: { business_name: null, individual_name: null, shipping_details: null },
    consent: null,
    consent_collection: null,
    created: made.created,
    currency: 'usd',
    currency_conversion: null,
    custom_fields: [],
    custom_text: {
      after_submit: null,
      shipping_address: null,
      submit: null,
      terms_of_service_acceptance: null,
    },
    customer: null,
    customer_account: null,
    customer_creation: 'if_required',
    customer_details: null,
    customer_email: made.customerEmail,
    discounts: [],
    expires_at: made.expiresAt,
    integration_identifier: null,
    invoice: null,
    invoice_creation: null,
    livemode: false,
    locale: null,
    managed_payments: null,
    metadata: made.metadata,
    mode: 'payment',
    origin_context: null,
    payment_intent: null,
    payment_link: null,
    payment_method_collection: 'if_required',
    payment_method_configuration_details: null,
    payment_method_options: { card: { request_three_d_secure: 'automatic' } },
    payment_method_types: ['card'],
    payment_status: 'unpaid',
    permissions: null,
    phone_number_collection: { enabled: false },
    recovered_from: null,
    saved_payment_method_options: null,
    setup_intent: null,
    shipping_address_collection: null,
    shipping_cost: null,
    shipping_options: [],
    status: 'open',
    submit_type: null,
    subscription: null,
    success_url: made.successUrl,
    total_details: { amount_discount: 0, amount_shipping: 0, amount_tax: 0 },
    ui_mode: 'hosted_page',
    url: made.url,
    wallet_options: null,
  };
}

export function paymentIntent(made: {
  id: string;
  created: number;
  amount: number;
  metadata: Record<string, string>;
}): Stripe.PaymentIntent {
  return {
    id: made.id,
    object: 'payment_intent',
    allowed_payment_method_types: ['card'],
    amount: made.amount,
    amount_capturable: 0,
    amount_received: 0,
    application: null,
    application_fee_amount: null,
    automatic_payment_methods: null,
    canceled_at: null,
    cancellation_reason: null,
    capture_method: 'automatic_async',
    client_secret: `${made.id}_secret_standin`,
    confirmation_method: 'automatic',
    created: made.created,
    currency: 'usd',
    customer: null,
    customer_account: null,
    description: null,
    excluded_payment_method_types: null,
    last_payment_error: null,
    latest_charge: null,
    livemode: false,
    managed_payments: null,
    metadata: made.metadata,
    next_action: null,
    on_behalf_of: null,
    payment_method: null,
    payment_method_configuration_details: null,
    payment_method_options: {},
    payment_method_types: ['card'],
    payment_record: null,
    processing: null,
    receipt_email: null,
    review: null,
    setup_future_usage: null,
    shipping: null,
    source: null,
    statement_descriptor: null,
    statement_descriptor_suffix: null,
    status: 'requires_payment_method',
    transfer_data: null,
    transfer_group: null,
  };
}

/** A card, as Stripe tells us about it: never its number. */
export interface StandInCard {
  brand: string;
  last4: string;
  /** The same card has the same fingerprint every time. */
  fingerprint: string;
  /** Where it was issued. */
  country: string;
  expMonth: number;
  expYear: number;
  /** A card in a phone has a number, and may have a fingerprint, of its own. */
  wallet?: 'apple_pay' | 'google_pay';
}

export interface Buyer {
  email: string | null;
  name: string;
  country: string;
  state: string | null;
  postalCode: string | null;
}

const address = (buyer: Buyer): Stripe.Address => ({
  city: null,
  country: buyer.country,
  line1: null,
  line2: null,
  postal_code: buyer.postalCode,
  state: buyer.state,
});

export function customerDetails(buyer: Buyer): Stripe.Checkout.Session.CustomerDetails {
  return {
    address: address(buyer),
    business_name: null,
    email: buyer.email,
    individual_name: null,
    name: buyer.name,
    phone: null,
    tax_exempt: 'none',
    tax_ids: [],
  };
}

export function cardCharge(made: {
  id: string;
  created: number;
  amount: number;
  paymentIntent: string;
  metadata: Record<string, string>;
  buyer: Buyer;
  card: StandInCard;
  riskLevel: string;
  riskScore: number;
}): Stripe.Charge {
  const { card, buyer } = made;
  return {
    id: made.id,
    object: 'charge',
    amount: made.amount,
    amount_captured: made.amount,
    amount_refunded: 0,
    application: null,
    application_fee: null,
    application_fee_amount: null,
    balance_transaction: null,
    billing_details: {
      address: address(buyer),
      email: buyer.email,
      name: buyer.name,
      phone: null,
      tax_id: null,
    },
    calculated_statement_descriptor: 'STREAMERPAY',
    captured: true,
    created: made.created,
    currency: 'usd',
    customer: null,
    description: null,
    disputed: false,
    failure_balance_transaction: null,
    failure_code: null,
    failure_message: null,
    fraud_details: {},
    livemode: false,
    metadata: made.metadata,
    on_behalf_of: null,
    outcome: {
      advice_code: null,
      network_advice_code: null,
      network_decline_code: null,
      network_status: 'approved_by_network',
      reason: made.riskLevel === 'elevated' ? 'elevated_risk_level' : null,
      risk_level: made.riskLevel,
      risk_score: made.riskScore,
      seller_message: 'Payment complete.',
      type: 'authorized',
    },
    paid: true,
    payment_intent: made.paymentIntent,
    payment_method: made.id.replace(/^ch_/, 'pm_'),
    payment_method_details: {
      type: 'card',
      card: {
        amount_authorized: made.amount,
        authorization_code: null,
        brand: card.brand,
        checks: {
          address_line1_check: null,
          address_postal_code_check: buyer.postalCode ? 'pass' : null,
          cvc_check: 'pass',
        },
        country: card.country,
        electronic_commerce_indicator: null,
        exp_month: card.expMonth,
        exp_year: card.expYear,
        fingerprint: card.fingerprint,
        funding: 'credit',
        installments: null,
        last4: card.last4,
        mandate: null,
        network: card.brand,
        network_transaction_id: null,
        regulated_status: 'unregulated',
        three_d_secure: null,
        transaction_link_id: null,
        wallet: card.wallet
          ? { type: card.wallet, dynamic_last4: '0099', [card.wallet]: { type: card.wallet } }
          : null,
      },
    },
    receipt_email: null,
    receipt_number: null,
    receipt_url: null,
    refunded: false,
    review: null,
    shipping: null,
    source: null,
    source_transfer: null,
    statement_descriptor: null,
    statement_descriptor_suffix: null,
    status: 'succeeded',
    transfer_data: null,
    transfer_group: null,
  };
}

/** One part of a fee; in the settlement currency. */
export interface Fee {
  type: string;
  amount: number;
  description: string;
}

export function balanceTransaction(made: {
  id: string;
  created: number;
  availableOn: number;
  type: Stripe.BalanceTransaction.Type;
  reportingCategory: string;
  amount: number;
  fees: Fee[];
  currency: string;
  exchangeRate: number | null;
  description: string | null;
  source: string | null;
  status: string;
}): Stripe.BalanceTransaction {
  const fee = made.fees.reduce((total, one) => total + one.amount, 0);
  return {
    id: made.id,
    object: 'balance_transaction',
    amount: made.amount,
    available_on: made.availableOn,
    balance_type: 'payments',
    created: made.created,
    currency: made.currency,
    description: made.description,
    exchange_rate: made.exchangeRate,
    fee,
    fee_details: made.fees.map((one) => ({
      amount: one.amount,
      application: null,
      currency: made.currency,
      description: one.description,
      type: one.type,
    })),
    net: made.amount - fee,
    reporting_category: made.reportingCategory,
    source: made.source,
    status: made.status,
    type: made.type,
  };
}

export function refund(made: {
  id: string;
  created: number;
  amount: number;
  charge: string;
  paymentIntent: string | null;
  reason: string | null;
  metadata: Record<string, string>;
  status: string;
}): Stripe.Refund {
  return {
    id: made.id,
    object: 'refund',
    amount: made.amount,
    application: null,
    balance_transaction: null,
    charge: made.charge,
    created: made.created,
    currency: 'usd',
    customer: null,
    customer_account: null,
    destination_details: {
      type: 'card',
      card: {
        type: 'refund',
        reference_status: 'pending',
        reference_type: 'acquirer_reference_number',
      },
    },
    metadata: made.metadata,
    payment_intent: made.paymentIntent,
    payment_method: made.charge.replace(/^ch_/, 'pm_'),
    reason: made.reason as Stripe.Refund.Reason | null,
    receipt_number: null,
    source_transfer_reversal: null,
    status: made.status,
    transfer_reversal: null,
  };
}

export function dispute(made: {
  id: string;
  created: number;
  dueBy: number;
  amount: number;
  charge: string;
  paymentIntent: string | null;
  reason: string;
  status: Stripe.Dispute.Status;
}): Stripe.Dispute {
  return {
    id: made.id,
    object: 'dispute',
    amount: made.amount,
    balance_transactions: [],
    charge: made.charge,
    created: made.created,
    currency: 'usd',
    enhanced_eligibility_types: [],
    evidence: {
      access_activity_log: null,
      appeal: null,
      billing_address: null,
      cancellation_policy: null,
      cancellation_policy_disclosure: null,
      cancellation_rebuttal: null,
      customer_communication: null,
      customer_email_address: null,
      customer_name: null,
      customer_purchase_ip: null,
      customer_signature: null,
      duplicate_charge_documentation: null,
      duplicate_charge_explanation: null,
      duplicate_charge_id: null,
      enhanced_evidence: {},
      product_description: null,
      receipt: null,
      refund_policy: null,
      refund_policy_disclosure: null,
      refund_refusal_explanation: null,
      service_date: null,
      service_documentation: null,
      shipping_address: null,
      shipping_carrier: null,
      shipping_date: null,
      shipping_documentation: null,
      shipping_tracking_number: null,
      uncategorized_file: null,
      uncategorized_text: null,
    },
    evidence_details: {
      due_by: made.dueBy,
      enhanced_eligibility: {},
      has_evidence: false,
      past_due: false,
      submission_count: 0,
      submission_method: 'manual',
    },
    intended_submission_method: null,
    is_charge_refundable: false,
    livemode: false,
    metadata: {},
    payment_intent: made.paymentIntent,
    reason: made.reason,
    status: made.status,
  };
}

export function earlyFraudWarning(made: {
  id: string;
  created: number;
  charge: string;
  paymentIntent: string | null;
}): Stripe.Radar.EarlyFraudWarning {
  return {
    id: made.id,
    object: 'radar.early_fraud_warning',
    actionable: true,
    charge: made.charge,
    created: made.created,
    fraud_type: 'made_with_stolen_card',
    livemode: false,
    ...(made.paymentIntent ? { payment_intent: made.paymentIntent } : {}),
  };
}

export function webhookEndpoint(made: {
  id: string;
  created: number;
  url: string;
  events: string[];
}): Stripe.WebhookEndpoint {
  return {
    id: made.id,
    object: 'webhook_endpoint',
    api_version: null,
    application: null,
    created: made.created,
    description: null,
    enabled_events: made.events,
    livemode: false,
    metadata: {},
    status: 'enabled',
    url: made.url,
  };
}
