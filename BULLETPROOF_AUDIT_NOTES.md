# Gold Smart Money Machine - Bulletproof BOS/CHOCH Audit Notes

Audit performed against:
- xau_smart_money_scans_rows(1).csv
- xau_smart_money_zones_rows.csv
- xau_smart_money_zone_performance_rows.csv
- deployed ZIP: gold_smart_money_machine_paid_public_v1_no_affiliates(2).zip

## Main fixes applied

1. BOS/CHOCH level mapping corrected.
   - Bullish structure: BOS = last swing high, CHOCH warning = last swing low.
   - Bearish structure: BOS = last swing low, CHOCH warning = last swing high.
   - Range: displays range break levels without pretending trend continuation is confirmed.

2. Structure wording corrected.
   - Bullish BOS is now described as bullish continuation or range-high break.
   - Bearish BOS is now described as bearish continuation or range-low break.
   - CHOCH is now treated as a warning/weakening signal, not automatic reversal.

3. Locked zone break rule strengthened.
   - A locked demand/supply zone now needs 2 consecutive closed M5 candle closes beyond the zone boundary plus buffer before being treated as broken.
   - One close/pierce now produces a wait-for-second-close message.

4. M5 execution guidance improved.
   - The execution payload now includes the two-close zone-break rule and the current demand/supply break status.
   - The scanner warns when demand/supply is pierced but not confirmed broken yet.

5. Dashboard BOS/CHOCH display improved.
   - The frontend now reads the server-side BOS/CHOCH labels and directions instead of guessing them.
   - The structure read now uses the server's exact structure_read message.

6. Duplicate scan protection added.
   - The scan payload now includes scan_key.
   - `supabase/bulletproof_bos_choch_patch.sql` adds a scan_key column and unique index to stop duplicate scheduled-scan rows after the SQL patch is run.

## Data findings

- The scans export contained 6,289 rows, but only 3,145 unique generated scan timestamps. Most scans appeared twice, which suggests duplicate scheduled inserts/retries.
- The scans export ended at 2026-06-17 23:02 UTC, while the zones/performance exports continued into 2026-06-18. That means the uploaded exports are not perfectly time-aligned.
- The existing scanner was using closed candles, which is good, but the displayed candle timestamps are about 10 hours ahead of generated_at in the export. This appears to be a Twelve Data timezone labelling issue. Price logic can still work, but timestamp labelling should be watched in live testing.

## What was not changed

- Payment pages, Stripe logic, login/account pages, preview access and public landing page were not deliberately changed.
- DXY remains visual-only.
- Fib remains visual-only and M5 bias-controlled.


## v2.1 Timing display fix
- Fixed BOS/CHoCH stability timing on the dashboard. The previous dashboard calculation accidentally used the visible history table rows, which did not include m5_bos_level/m5_choch_level. That made the label reset around each latest scan and could stay around `unchanged 1m`. It now uses the dedicated `timerHistory` rows returned by `scanner-data.js`.
