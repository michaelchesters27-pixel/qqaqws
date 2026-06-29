# V3.2 Live Co-Pilot Updates

## Purpose
Make the Live Co-Pilot update from the Twelve Data WebSocket live price layer, not just the slower M5 scanner state.

## Added
- New Netlify function: `/.netlify/functions/live-xau-price`
- Dashboard polls live WebSocket price every 1 second.
- Live Co-Pilot now comments from live price movement.
- Live Co-Pilot now always displays:
  - Closest Demand to live price
  - Closest Supply to live price
  - Whether price is inside, heading toward, below/above, or retesting those zones
- Trader-style commands:
  - WAIT
  - GET READY
  - SELL SETUP FORMING
  - BUY SETUP FORMING
  - DO NOT CHASE
  - SELL NOW
  - BUY NOW

## Locked rule
- WebSocket = live guidance / keep-the-user-right layer.
- Closed M5 +22 seconds = confirmed structure layer.

The WebSocket layer does not redraw Supply/Demand, BOS, CHoCH, or fib structure. It only reacts live against the latest confirmed scanner levels.
