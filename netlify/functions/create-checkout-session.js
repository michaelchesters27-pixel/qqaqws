const Stripe = require('stripe');
const { json, siteUrl } = require('./_shared');

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });
  try {
    const stripeKey = process.env.STRIPE_SECRET_KEY;
    const monthlyPrice = process.env.STRIPE_PRICE_ID_MONTHLY;
    const trialFeePrice = process.env.STRIPE_PRICE_ID_TRIAL_FEE;
    if (!stripeKey) return json(500, { error: 'Missing STRIPE_SECRET_KEY' });
    if (!monthlyPrice) return json(500, { error: 'Missing STRIPE_PRICE_ID_MONTHLY' });
    if (!trialFeePrice) return json(500, { error: 'Missing STRIPE_PRICE_ID_TRIAL_FEE. Create a £1 one-time Stripe price for the 7 Day Trial fee.' });

    const stripe = new Stripe(stripeKey, { apiVersion: '2024-06-20' });
    const origin = siteUrl(event);
    const body = JSON.parse(event.body || '{}');
    const email = String(body.email || '').trim().toLowerCase();
    const metadata = { product: 'Gold Smart Money Machine' };

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer_email: email || undefined,
      line_items: [
        { price: trialFeePrice, quantity: 1 },
        { price: monthlyPrice, quantity: 1 },
      ],
      subscription_data: {
        trial_period_days: 7,
        metadata,
      },
      allow_promotion_codes: true,
      success_url: `${origin}/create-account.html?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/trial.html?checkout=cancelled`,
      metadata,
    });
    return json(200, { url: session.url });
  } catch (err) {
    return json(500, { error: err.message || 'Stripe checkout failed.' });
  }
};
