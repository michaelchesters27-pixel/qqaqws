const Stripe = require('stripe');
const { json, upsert, normalizeEmail, subscriptionAllowsAccess, supabaseRequest } = require('./_shared');

function unixToIso(v) {
  return v ? new Date(v * 1000).toISOString() : null;
}

function isoPlusDays(days) {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

function subscriptionIdFrom(value) {
  if (!value) return '';
  return typeof value === 'string' ? value : value.id || '';
}

async function existingSubscriptionByStripeId(subscriptionId) {
  if (!subscriptionId) return null;
  const rows = await supabaseRequest(`xau_paid_subscriptions?select=*&stripe_subscription_id=eq.${encodeURIComponent(subscriptionId)}&order=updated_at.desc&limit=1`).catch(() => []);
  return Array.isArray(rows) ? rows[0] : null;
}

async function upsertSubscriptionAccess({ email, customerId, subscriptionId, status, trialStart, trialEnd, periodStart, periodEnd, cancelAtPeriodEnd }) {
  const normalisedEmail = normalizeEmail(email);
  if (!normalisedEmail || !subscriptionId) return null;

  try {
    await upsert('xau_paid_customers', [{
      email: normalisedEmail,
      stripe_customer_id: customerId || null,
      updated_at: new Date().toISOString(),
    }], 'email');
  } catch {
    await upsert('xau_paid_customers', [{
      email: normalisedEmail,
      stripe_customer_id: null,
      updated_at: new Date().toISOString(),
    }], 'email');
  }

  let finalStatus = String(status || 'trialing').toLowerCase();
  if (finalStatus === 'incomplete') {
    const existing = await existingSubscriptionByStripeId(subscriptionId);
    if (subscriptionAllowsAccess(existing)) finalStatus = String(existing.status || 'trialing').toLowerCase();
  }

  const payload = [{
    email: normalisedEmail,
    stripe_customer_id: customerId || null,
    stripe_subscription_id: subscriptionId,
    status: finalStatus,
    trial_start: trialStart || new Date().toISOString(),
    trial_end: trialEnd || isoPlusDays(7),
    current_period_start: periodStart || new Date().toISOString(),
    current_period_end: periodEnd || trialEnd || isoPlusDays(7),
    cancel_at_period_end: Boolean(cancelAtPeriodEnd),
    updated_at: new Date().toISOString(),
  }];

  return upsert('xau_paid_subscriptions', payload, 'stripe_subscription_id');
}

async function saveSubscription(stripe, subscription, fallbackEmail = '') {
  let email = normalizeEmail(fallbackEmail);
  const customerId = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id;

  if (!email && customerId) {
    try {
      const customer = await stripe.customers.retrieve(customerId);
      email = normalizeEmail(customer.email || '');
    } catch {}
  }
  if (!email) return;

  await upsertSubscriptionAccess({
    email,
    customerId,
    subscriptionId: subscription.id,
    status: subscription.status || 'trialing',
    trialStart: unixToIso(subscription.trial_start),
    trialEnd: unixToIso(subscription.trial_end),
    periodStart: unixToIso(subscription.current_period_start),
    periodEnd: unixToIso(subscription.current_period_end),
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
  });
}

async function saveCheckoutSessionAccess(stripe, session) {
  const email = normalizeEmail(session.customer_details?.email || session.customer_email || '');
  const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id;
  const subscriptionId = subscriptionIdFrom(session.subscription);
  if (!email || !subscriptionId) return;

  await upsertSubscriptionAccess({
    email,
    customerId,
    subscriptionId,
    status: 'trialing',
    trialStart: new Date().toISOString(),
    trialEnd: isoPlusDays(7),
    periodStart: new Date().toISOString(),
    periodEnd: isoPlusDays(7),
    cancelAtPeriodEnd: false,
  });

  try {
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    await saveSubscription(stripe, subscription, email);
  } catch {}
}

exports.handler = async function (event) {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!stripeKey || !webhookSecret) return json(500, { error: 'Missing Stripe webhook env vars' });
  const stripe = new Stripe(stripeKey, { apiVersion: '2024-06-20' });

  let stripeEvent;
  try {
    const signature = event.headers['stripe-signature'];
    stripeEvent = stripe.webhooks.constructEvent(event.body, signature, webhookSecret);
  } catch (err) {
    return json(400, { error: `Webhook signature failed: ${err.message}` });
  }

  try {
    const obj = stripeEvent.data.object;
    if (stripeEvent.type === 'checkout.session.completed') await saveCheckoutSessionAccess(stripe, obj);
    if (['customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted'].includes(stripeEvent.type)) await saveSubscription(stripe, obj);
    return json(200, { received: true });
  } catch (err) {
    return json(500, { error: err.message || 'Webhook handling failed' });
  }
};
