# V3.3 — Live Co-Pilot Fib Priority Update

This build changes the Live Co-Pilot wording only. It does not rebuild or redraw the Fib logic.

## Locked behaviour

- The existing M5 Fib read remains the source of truth.
- WebSocket live price now commentates against the existing confirmed Fib zones.
- In bearish bias, the co-pilot treats a bounce/reaction upward as a possible retrace first:
  1. Golden Zone
  2. Red/Premium Zone
  3. Extreme Premium
  4. Only after fib areas are cleared does it start talking about closest Supply.
- In bullish bias, the co-pilot treats a drop/reaction downward as a possible pullback first:
  1. Golden Zone
  2. Red/Deep Zone
  3. Extreme Discount
  4. Only after fib areas are cleared does it start talking about closest Demand.

## Co-Pilot wording

The co-pilot keeps using plain commands:

- WAIT
- GET READY
- DO NOT CHASE
- SELL SETUP FORMING
- BUY SETUP FORMING
- SELL NOW
- BUY NOW

The word “valid” is not used.

## No extra setup

No new Supabase SQL is needed.
No Railway changes are needed.
Deploy this ZIP to Netlify only.
