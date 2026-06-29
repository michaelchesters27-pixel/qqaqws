# XAUUSD Railway WebSocket + M5 Trigger Layer

Purpose: one backend Twelve Data WebSocket connection for XAU/USD only, plus optional exact M5 structure-scan trigger.

It writes the live tick price to Supabase table `xau_live_price_state`. The Netlify scanner dashboard reads that through `scanner-data` and shows the Live Co-Pilot panel.

It can also call the Netlify scan function at closed M5 candle + 22 seconds. Keep the Netlify scheduled function as backup; the hard scan-key lock prevents duplicates.

Required Railway variables:

```text
TWELVE_DATA_API_KEY=your_twelve_data_key
SUPABASE_URL=your_supabase_url
SUPABASE_SERVICE_ROLE_KEY=your_service_role_key
SYMBOL=XAU/USD
SUPABASE_WRITE_MS=1000
```

Optional M5 +22 second scan trigger variables:

```text
SCAN_TRIGGER_ENABLED=true
SCAN_TRIGGER_URL=https://YOUR-NETLIFY-SITE.netlify.app/.netlify/functions/scan-xau-smart-money
SCAN_SETTLE_SECONDS=22
```

Deploy this folder as its own Railway service. Do not run multiple WebSocket services because the Twelve Data plan only has one WebSocket connection.
