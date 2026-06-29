# Gold Smart Money Machine Paid/Public Version

This package turns the current XAUUSD Smart Money Machine into a public paid product using the BTC paid product structure, with all partner/affiliate/referral features removed.

## Included

- `index.html` — public landing page
- `trial.html` — £1 / 7 Day Trial checkout page
- `create-account.html` — customer account creation after Stripe checkout
- `login.html` — customer login
- `forgot-password.html` and `reset-password.html` — customer password reset flow
- `scanner.html` — protected Gold/XAUUSD scanner page
- `app.js` / `styles.css` — current XAUUSD scanner dashboard
- `netlify/functions/scan-xau-smart-money.js` — scheduled XAUUSD scan function
- `netlify/functions/scanner-data.js` — protected data proxy
- `netlify/functions/create-checkout-session.js` — Stripe checkout
- `netlify/functions/stripe-webhook.js` — Stripe subscription access sync
- `netlify/functions/customer-status.js` — checks active subscription access
- `netlify/functions/admin-login.js` — small admin password bypass
- `supabase/paid_schema.sql` — scanner + paid access tables

## Not included

- No partners page
- No affiliate/referral links
- No partner dashboard
- No commission tracking
- No partner tables
- No referral metadata in Stripe checkout

## Core product flow

Landing page → limited live preview → £1 / 7 Day Trial → Stripe checkout → create account with the same email → login → protected scanner → £49/month after trial unless cancelled.

## Current scanner logic kept

- Gold/XAUUSD scanner logic preserved
- M5 Fib only
- M5 Fib follows bias
- Bullish bias watches BUY retracement Fib zones only
- Bearish bias watches SELL retracement Fib zones only
- Opposite-bias Fib zones are ignored
- 61.8–65 Golden Zone and 88/88.6 Big Boys Area are kept
- DXY remains visual confirmation only

## Required Netlify environment variables

Use the same names as the BTC paid product unless stated otherwise:

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`
- `TWELVE_DATA_API_KEY`
- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `STRIPE_PRICE_ID_TRIAL_FEE` — £1 one-time price
- `STRIPE_PRICE_ID_MONTHLY` — £49/month recurring price
- `ADMIN_ACCESS_PASSWORD`
- `SITE_URL` — your deployed Gold product URL
- Optional: `TURNSTILE_SITE_KEY`
- Optional: `TURNSTILE_SECRET_KEY`
- Optional: `XAU_SYMBOL` — default is `XAU/USD`
- Optional: `XAU_CLOSED_CANDLE_MODE` — default is `true`

## Supabase

Run `supabase/paid_schema.sql` in the new paid Supabase project before deploying live.

## Stripe webhook

Point the Stripe webhook to:

`https://YOUR-GOLD-SITE/.netlify/functions/stripe-webhook`

Recommended events:

- `checkout.session.completed`
- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`

## Admin access

The small Admin button on the landing page uses `ADMIN_ACCESS_PASSWORD`. A successful admin login opens the protected scanner without Stripe.

## v2.3 Best Active Zone Persistence Fix

- Best active demand and best active supply now use zone memory.
- A best active zone is kept visible if a later scan temporarily fails to re-rank/return it.
- Demand is removed only after the proper break rule: 2 closed M5 candles below the demand low plus buffer.
- Supply is removed only after the proper break rule: 2 closed M5 candles above the supply high plus buffer.
- M5 Entry Instruction prioritises best active demand/supply first; locked plotting zones are fallback/reference only.
- No Twelve Data or scanner strategy logic changes beyond zone display/persistence handling.


## V2.7 Scan Lock / Duplicate Prevention
- Scheduled scan remains `*/5 * * * 1-5`.
- Scanner now uses the closed M5 candle close time as the scan bucket.
- `scan_key` is now stable per 5-minute M5 bucket, so duplicate Netlify invocations for the same bucket are skipped.
- Recent Scan History dedupes old repeated rows in the UI.
- `created_at` is saved as the M5 bucket time so the history shows clean 00/05/10/15 timestamps going forward.


## V2.8 scan history cleanup
- Recent Scan History now dedupes by 5-minute created_at bucket first, so old duplicate rows with different scan_key values are hidden.
- Twelve Data candle requests now force timezone=UTC to stop future-dated scan buckets.
- Scanner-data ignores impossible future scan rows when choosing the latest live state/history.
- Scheduled function checks for an existing scan_key before insert, so duplicate Netlify invocations are skipped before writing.
- Displayed scan times are formatted in Europe/London.


## V2.9 hard scan-key lock fix

- Scanner refuses to save any new xau_smart_money_scans row without scan_key.
- Removed the backwards-compatible fallback that deleted scan_key and inserted anyway.
- Scanner-data endpoint now ignores old scan_key IS NULL rows for latest scan, history, and timers.
- Supabase unique index on scan_key should remain in place to block duplicate scan buckets.

---

## v3.0 Co-Pilot Command / WebSocket-Ready Update

This build adds direct trading co-pilot commands and removes confusing signal wording.

Commands used:

```text
WAIT
GET READY
SELL SETUP FORMING
BUY SETUP FORMING
SELL NOW
BUY NOW
DO NOT CHASE
```

It also adds the Live Co-Pilot panel and optional Supabase live-price hook for the one Twelve Data WebSocket backend service.

See `V3_0_COPILOT_CHANGES.md` for deployment order.
