const Stripe = require('stripe');
const { json, verifyUserFromBearer, activeAccessForEmail, supabaseRequest, upsert, normalizeEmail, subscriptionAllowsAccess } = require('./_shared');

function unixToIso(v) {
  return v ? new Date(v * 1000).toISOString() : null;
}

function stripeStatusAllowsAccess(subscription) {
  const status = String(subscription?.status || '').toLowerCase();
  if (['active', 'trialing', 'paid'].includes(status)) return true;
  return false;
}

async function latestSubscriptionRowsForEmail(email) {
  const normalisedEmail = normalizeEmail(email);
  if (!normalisedEmail) return [];
  const rows = await supabaseRequest(`xau_paid_subscriptions?select=*&email=eq.${encodeURIComponent(normalisedEmail)}&order=updated_at.desc&limit=10`).catch(() => []);
  return Array.isArray(rows) ? rows : [];
}

async function repairAccessFromStripe(email) {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey) return null;
  const rows = await latestSubscriptionRowsForEmail(email);
  const candidates = rows.filter(row => row?.stripe_subscription_id);
  if (!candidates.length) return null;

  const stripe = new Stripe(stripeKey, { apiVersion: '2024-06-20' });
  const normalisedEmail = normalizeEmail(email);

  for (const row of candidates) {
    try {
      const subscription = await stripe.subscriptions.retrieve(row.stripe_subscription_id);
      const liveStatus = String(subscription.status || '').toLowerCase();
      if (!stripeStatusAllowsAccess(subscription)) continue;

      const customerId = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id;
      const trialEnd = unixToIso(subscription.trial_end) || row.trial_end;
      const periodEnd = unixToIso(subscription.current_period_end) || row.current_period_end || trialEnd;
      const payload = [{
        email: normalisedEmail,
        stripe_customer_id: customerId || row.stripe_customer_id || null,
        stripe_subscription_id: subscription.id,
        status: liveStatus,
        trial_start: unixToIso(subscription.trial_start) || row.trial_start || new Date().toISOString(),
        trial_end: trialEnd,
        current_period_start: unixToIso(subscription.current_period_start) || row.current_period_start || new Date().toISOString(),
        current_period_end: periodEnd,
        cancel_at_period_end: Boolean(subscription.cancel_at_period_end),
        updated_at: new Date().toISOString(),
      }];
      const updated = await upsert('xau_paid_subscriptions', payload, 'stripe_subscription_id');
      const repaired = Array.isArray(updated) ? updated[0] : payload[0];
      return subscriptionAllowsAccess(repaired) ? repaired : null;
    } catch {
      // Try the next candidate row if this subscription cannot be retrieved.
    }
  }
  return null;
}

exports.handler = async function (event) {
  try {
    const user = await verifyUserFromBearer(event.headers.authorization || '');
    if (!user?.email) return json(401, { active: false, message: 'Not logged in.' });
    let sub = await activeAccessForEmail(user.email);

    // V8: self-heal stale Supabase rows. If Stripe now says the subscription is trialing/active
    // but a previous event left Supabase as incomplete, repair the row and allow access.
    if (!sub) sub = await repairAccessFromStripe(user.email);

    if (!sub) return json(200, { active: false, email: user.email, message: 'No active subscription found for this email.' });
    return json(200, { active: true, email: user.email, subscription: sub });
  } catch (err) {
    return json(500, { active: false, error: err.message });
  }
};
