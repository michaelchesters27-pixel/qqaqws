# Gold Smart Money Machine v3.0 — Co-Pilot Command Update

Build name:

`gold_smart_money_machine_v3_0_copilot_command_websocket_ready`

## What changed

1. Replaced confusing signal wording with direct co-pilot commands:
   - WAIT
   - GET READY
   - SELL SETUP FORMING
   - BUY SETUP FORMING
   - SELL NOW
   - BUY NOW
   - DO NOT CHASE

2. Added a new top-level **M5 co-pilot command** card.

3. Added a new **Live Co-Pilot** panel that explains what to do against the current M5 verdict.

4. Renamed price cards:
   - `M5 decision price` → `Last confirmed M5 price`
   - `Live reference` → `Live WebSocket price`

5. Added optional Supabase live-price hook. If the Railway WebSocket service writes to `xau_live_price_state`, the scanner dashboard will show live WebSocket price and freshness.

6. Added Railway WebSocket service starter in:

`railway-xau-websocket/`

7. Added Supabase SQL for the live WebSocket price table:

`supabase/xau_live_price_state.sql`

## Important

The Netlify scanner still performs confirmed structure scans from closed M5 candles.

The WebSocket layer must not redraw structure. It only keeps the trader right live against the latest confirmed M5 scanner state.

## Locked logic

```text
WebSocket = live price / proximity / co-pilot guidance
Closed M5 + 22 seconds = confirmed structure layer
```

## Deployment order

1. Deploy this scanner ZIP to Netlify.
2. Run `supabase/xau_live_price_state.sql` once.
3. Deploy `railway-xau-websocket/` as a separate Railway service.
4. Add Railway environment variables.
5. Optional but recommended: set `SCAN_TRIGGER_ENABLED=true`, `SCAN_TRIGGER_URL` to your Netlify scan function, and `SCAN_SETTLE_SECONDS=22` so Railway triggers the structure scan at closed M5 + 22 seconds.
6. Confirm the scanner shows `Live WebSocket price` as LIVE.
