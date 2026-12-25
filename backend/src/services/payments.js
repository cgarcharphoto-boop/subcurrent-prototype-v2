import { env } from '../env.js';

// Real the moment STRIPE_SECRET_KEY is set. Until then, mock mode marks the
// order paid immediately so the rest of the app (tickets, check-in, push)
// can be built and tested end to end without a Stripe account.
let stripeClient = null;
export const paymentsLive = Boolean(env.stripeSecretKey);
// Server-side confirmation with Stripe's test card only works in test mode.
// A live key needs a client-side card form (Checkout or Payment Element).
export const paymentsTestMode = env.stripeSecretKey.startsWith('sk_test_') || env.stripeSecretKey.startsWith('rk_test_');

async function getStripe() {
  if (!stripeClient) {
    const { default: Stripe } = await import('stripe');
    stripeClient = new Stripe(env.stripeSecretKey);
  }
  return stripeClient;
}

export async function charge({ amountCents, currency = 'usd', description, idempotencyKey }) {
  if (!paymentsLive) {
    return { ok: true, mock: true, ref: `mock_${idempotencyKey}`, status: 'succeeded' };
  }
  if (!paymentsTestMode) {
    throw Object.assign(new Error('Live Stripe keys need the card form; use a test key (sk_test_) for the prototype'), { status: 503 });
  }
  const stripe = await getStripe();
  const intent = await stripe.paymentIntents.create(
    {
      amount: amountCents, currency, description, confirm: true, payment_method: 'pm_card_visa',
      // Server-side confirm can't follow a redirect, so card-only.
      automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
    },
    { idempotencyKey }
  );
  return { ok: intent.status === 'succeeded', mock: false, ref: intent.id, status: intent.status };
}

// ---- Stripe Checkout: the fan types their own card on Stripe's page ----
// Order details ride in session metadata, so fulfillment needs nothing but
// the session id (from the webhook or the fan's return to the app).
export async function createCheckout({ orderId, fanId, eventId, tierId, tierName, eventTitle, unitCents, feeEachCents = 0, qty, holderName, email, smsOptIn, emailOptIn, successUrl, cancelUrl, policyBase }) {
  const stripe = await getStripe();
  const line_items = [{ quantity: qty, price_data: { currency: 'usd', unit_amount: unitCents, product_data: { name: `${eventTitle}: ${tierName}` } } }];
  if (feeEachCents > 0) line_items.push({ quantity: qty, price_data: { currency: 'usd', unit_amount: feeEachCents, product_data: { name: 'Service fee' } } });
  return stripe.checkout.sessions.create(
    {
      mode: 'payment',
      line_items,
      // Phone and email feed the CRM; Stripe collects both on its own page.
      phone_number_collection: { enabled: true },
      ...(email ? { customer_email: email } : {}),
      metadata: { orderId, fanId, eventId, tierId, qty: String(qty), holderName, smsOptIn: smsOptIn ? '1' : '', emailOptIn: emailOptIn ? '1' : '' },
      client_reference_id: orderId,
      success_url: successUrl,
      cancel_url: cancelUrl,
      ...(policyBase ? { custom_text: { submit: { message: `By paying you agree to the [Terms](${policyBase}/terms) and [Refund policy](${policyBase}/refunds).` } } } : {}),
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
    },
    { idempotencyKey: `checkout-${orderId}` }
  );
}

// Stripe's actual fee on a payment, from its balance transaction. Null if it
// can't be read (mock payments, or the charge hasn't settled).
export async function processorFee(paymentIntentId) {
  if (!paymentsLive || !paymentIntentId || !/^pi_/.test(paymentIntentId)) return null;
  try {
    const stripe = await getStripe();
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge.balance_transaction'] });
    const bt = pi.latest_charge?.balance_transaction;
    return bt && typeof bt === 'object' ? bt.fee : null;
  } catch {
    return null;
  }
}

// What Stripe says happened to a payment, for reconciliation.
export async function paymentStatus(paymentIntentId) {
  if (!paymentsLive || !paymentIntentId || !/^pi_/.test(paymentIntentId)) return null;
  const stripe = await getStripe();
  const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
  const ch = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  return { status: pi.status, amountReceived: pi.amount_received, refunded: ch ? ch.amount_refunded : 0 };
}

export async function getCheckout(sessionId) {
  const stripe = await getStripe();
  return stripe.checkout.sessions.retrieve(sessionId);
}

// amountCents omitted refunds the whole payment. Mock and cash payments have
// nothing to send back through Stripe, so they report mock.
export async function refund(paymentIntentId, amountCents, idempotencyKey) {
  if (!paymentsLive || !paymentIntentId || !/^pi_/.test(paymentIntentId)) return { mock: true, id: `mock_refund_${Date.now()}` };
  const stripe = await getStripe();
  return stripe.refunds.create(
    { payment_intent: paymentIntentId, ...(amountCents ? { amount: amountCents } : {}) },
    idempotencyKey ? { idempotencyKey } : undefined
  );
}

// Returns the verified event, or throws if the signature doesn't match.
export async function verifyWebhook(rawBody, signature) {
  if (!env.stripeWebhookSecret) throw Object.assign(new Error('Webhook secret not set'), { status: 503 });
  const stripe = await getStripe();
  return stripe.webhooks.constructEvent(rawBody, signature, env.stripeWebhookSecret);
}
