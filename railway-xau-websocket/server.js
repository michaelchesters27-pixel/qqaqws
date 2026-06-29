const WebSocket = require('ws');

const API_KEY = process.env.TWELVE_DATA_API_KEY || process.env.TWELVE_DATA_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY;
const SYMBOL = process.env.SYMBOL || 'XAU/USD';
const WRITE_MS = Number(process.env.SUPABASE_WRITE_MS || 1000);
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS || 25000);
const PORT = Number(process.env.PORT || 3000);
const SCAN_TRIGGER_URL = process.env.SCAN_TRIGGER_URL || '';
const SCAN_TRIGGER_ENABLED = String(process.env.SCAN_TRIGGER_ENABLED || 'false').toLowerCase() === 'true';
const SCAN_SETTLE_SECONDS = Number(process.env.SCAN_SETTLE_SECONDS || 22);

if (!API_KEY) throw new Error('Missing TWELVE_DATA_API_KEY');
if (!SUPABASE_URL || !SERVICE_KEY) throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');

let ws = null;
let latestPrice = null;
let previousPrice = null;
let latestRaw = null;
let latestTickAt = null;
let lastWriteAt = 0;
let reconnectTimer = null;
let heartbeatTimer = null;

function nowIso() { return new Date().toISOString(); }
function n(v) { const x = Number(v); return Number.isFinite(x) ? x : null; }
function log(...args) { console.log(new Date().toISOString(), ...args); }

async function writeLiveState(force = false) {
  if (!latestPrice) return;
  const now = Date.now();
  if (!force && now - lastWriteAt < WRITE_MS) return;
  lastWriteAt = now;

  const payload = {
    symbol: SYMBOL,
    price: latestPrice,
    previous_price: previousPrice,
    raw: latestRaw,
    source: 'twelve_data_websocket',
    status: 'LIVE',
    updated_at: latestTickAt || nowIso(),
  };

  const base = `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1`;
  const res = await fetch(`${base}/xau_live_price_state?on_conflict=symbol`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Supabase live write failed ${res.status}: ${text}`);
  }
}

function subscribe() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ action: 'subscribe', params: { symbols: SYMBOL } }));
  log('Subscribed to', SYMBOL);
}


function msUntilNextM5PlusSettle() {
  const now = new Date();
  const next = new Date(now);
  next.setUTCMilliseconds(0);
  next.setUTCSeconds(SCAN_SETTLE_SECONDS);
  const mins = next.getUTCMinutes();
  const add = (5 - (mins % 5)) % 5;
  next.setUTCMinutes(mins + add);
  if (next.getTime() <= now.getTime() + 250) next.setUTCMinutes(next.getUTCMinutes() + 5);
  return next.getTime() - now.getTime();
}

function scheduleM5ScanTrigger() {
  if (!SCAN_TRIGGER_ENABLED || !SCAN_TRIGGER_URL) return;
  const wait = msUntilNextM5PlusSettle();
  setTimeout(async () => {
    try {
      log('Triggering M5 structure scan at closed candle +', SCAN_SETTLE_SECONDS, 'seconds');
      const res = await fetch(SCAN_TRIGGER_URL, { method: 'POST' });
      const text = await res.text().catch(() => '');
      log('M5 scan trigger response', res.status, text.slice(0, 250));
    } catch (err) {
      log('M5 scan trigger failed', err.message);
    } finally {
      scheduleM5ScanTrigger();
    }
  }, wait);
}

function connect() {
  clearTimeout(reconnectTimer);
  clearInterval(heartbeatTimer);

  const url = `wss://ws.twelvedata.com/v1/quotes/price?apikey=${encodeURIComponent(API_KEY)}`;
  ws = new WebSocket(url);

  ws.on('open', () => {
    log('Twelve Data WebSocket open');
    subscribe();
    heartbeatTimer = setInterval(() => {
      try {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ action: 'heartbeat' }));
        }
      } catch (_) {}
    }, HEARTBEAT_MS);
  });

  ws.on('message', async (buf) => {
    let msg = null;
    try { msg = JSON.parse(String(buf)); } catch { return; }
    latestRaw = msg;

    const price = n(msg.price ?? msg.bid ?? msg.ask ?? msg.mid ?? msg.close);
    if (!price) return;
    if (latestPrice && price !== latestPrice) previousPrice = latestPrice;
    latestPrice = price;
    latestTickAt = nowIso();

    try { await writeLiveState(false); }
    catch (err) { log(err.message); }
  });

  ws.on('close', (code, reason) => {
    log('WebSocket closed', code, String(reason || ''));
    reconnectTimer = setTimeout(connect, 5000);
  });

  ws.on('error', (err) => {
    log('WebSocket error', err.message);
    try { ws.close(); } catch (_) {}
  });
}

connect();
scheduleM5ScanTrigger();

// Tiny health server for Railway.
require('http').createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, symbol: SYMBOL, price: latestPrice, updated_at: latestTickAt, ws_state: ws?.readyState ?? null, scan_trigger_enabled: SCAN_TRIGGER_ENABLED, scan_settle_seconds: SCAN_SETTLE_SECONDS }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('XAUUSD live WebSocket co-pilot layer is running.');
}).listen(PORT, () => log('Health server listening on', PORT));
