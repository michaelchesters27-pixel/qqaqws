const TD = 'https://api.twelvedata.com/time_series';
const SYMBOL = process.env.XAU_SYMBOL || 'XAU/USD';
const API_KEY = process.env.TWELVE_DATA_API_KEY || process.env.TWELVE_DATA_KEY || process.env.VITE_TWELVE_DATA_API_KEY;
// Dollar Pressure is visual-only. It never changes the gold verdict, trade logic, zones, targets or confidence.
const DXY_SYMBOL_CANDIDATES = ['DXY', 'DX-Y.NYB', 'TVC:DXY'];
const USD_PROXY_PAIRS = [
  { symbol: 'EUR/USD', invert: true },
  { symbol: 'GBP/USD', invert: true },
  { symbol: 'USD/JPY', invert: false },
  { symbol: 'USD/CHF', invert: false },
];
const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY;
const SCAN_INTERVALS = ['5min', '15min', '30min', '1h', '4h'];
const TF_LABEL = { '5min': 'M5', '15min': 'M15', '30min': 'M30', '1h': 'H1', '4h': 'H4' };
const TF_MINUTES = { M5: 5, M15: 15, M30: 30, H1: 60, H4: 240 };
// World-class/repaint-safe rule: analyse only fully closed candles.
// The server may scan frequently, but M5/M15/M30/H1/H4 should not flip from an unfinished candle.
const CLOSED_CANDLE_MODE = String(process.env.XAU_CLOSED_CANDLE_MODE || 'true').toLowerCase() !== 'false';
const TF_WEIGHT = { M5: 8, M15: 14, M30: 16, H1: 25, H4: 30 };
const OUTPUT_SIZE = Number(process.env.XAU_OUTPUT_SIZE || 220);
// Gold moves in its own dollar scale. Keep these floors small enough for XAUUSD M5 trades.
const MIN_TARGET_ROOM_FLOOR = Number(process.env.XAU_MIN_TARGET_ROOM || 3);
const ZONE_BUFFER_FLOOR = Number(process.env.XAU_ZONE_BUFFER || 1.5);
const ZONE_ATR_FLOOR = Number(process.env.XAU_ZONE_ATR_FLOOR || 2.5);
const ZONE_FINGERPRINT_BUCKET = Number(process.env.XAU_ZONE_BUCKET || 5);

function supabaseRestClient(url, key) {
  const base = `${url.replace(/\/$/, '')}/rest/v1`;
  async function request(path, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(`${base}/${path}`, {
      method,
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = text; }
    }
    if (!response.ok) {
      return { data: null, error: { message: data?.message || data?.error_description || data?.error || text || `Supabase REST error ${response.status}` } };
    }
    return { data, error: null };
  }
  const quoteIn = (values) => values.map(v => `"${String(v).replace(/"/g, '\\"')}"`).join(',');
  return {
    from(table) {
      return {
        select(columns = '*') {
          return {
            in(column, values) {
              const filter = `${encodeURIComponent(column)}=${encodeURIComponent(`in.(${quoteIn(values || [])})`)}`;
              return request(`${table}?select=${encodeURIComponent(columns)}&${filter}`);
            },
          };
        },
        insert(payload) {
          const minimalPromise = request(table, { method: 'POST', body: payload, headers: { Prefer: 'return=minimal' } });
          return {
            then(resolve, reject) { return minimalPromise.then(resolve, reject); },
            catch(reject) { return minimalPromise.catch(reject); },
            select(columns = '*') {
              return {
                async single() {
                  const result = await request(`${table}?select=${encodeURIComponent(columns)}`, { method: 'POST', body: payload, headers: { Prefer: 'return=representation' } });
                  if (result.error) return result;
                  return { data: Array.isArray(result.data) ? result.data[0] : result.data, error: null };
                },
              };
            },
          };
        },
        upsert(payload, options = {}) {
          const conflict = options.onConflict ? `?on_conflict=${encodeURIComponent(options.onConflict)}` : '';
          return request(`${table}${conflict}`, { method: 'POST', body: payload, headers: { Prefer: 'resolution=merge-duplicates,return=minimal' } });
        },
      };
    },
  };
}

const supabase = SUPABASE_URL && SERVICE_KEY ? supabaseRestClient(SUPABASE_URL, SERVICE_KEY) : null;

async function existingScanForKey(scanKey) {
  if (!SUPABASE_URL || !SERVICE_KEY || !scanKey) return null;
  const base = `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1`;
  const url = `${base}/xau_smart_money_scans?select=id,created_at,scan_key&scan_key=eq.${encodeURIComponent(scanKey)}&limit=1`;
  const response = await fetch(url, {
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'Content-Type': 'application/json',
    },
  });
  if (!response.ok) return null;
  const rows = await response.json().catch(() => []);
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

function n(v) { const x = Number(v); return Number.isFinite(x) ? x : null; }
function round(v, d = 2) { return Number.isFinite(v) ? Number(v.toFixed(d)) : null; }
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
function avg(nums) { return nums.length ? nums.reduce((s, x) => s + x, 0) / nums.length : 0; }
function median(nums) { if (!nums.length) return 0; const s = [...nums].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
function latest(cs) { return cs?.[cs.length - 1] || null; }

function fiveMinuteBucketIso(date = new Date()) {
  const d = new Date(date);
  d.setUTCSeconds(0, 0);
  d.setUTCMinutes(Math.floor(d.getUTCMinutes() / 5) * 5);
  return d.toISOString();
}

function scanBucketFromM5(candle) {
  const raw = candle?.candle_close_time || candle?.time || null;
  if (raw) {
    const parsed = new Date(String(raw).replace(' ', 'T') + (String(raw).includes('Z') || /[+-]\d{2}:?\d{2}$/.test(String(raw)) ? '' : 'Z'));
    if (!Number.isNaN(parsed.getTime())) return fiveMinuteBucketIso(parsed);
  }
  return fiveMinuteBucketIso();
}
const FIB_KEY_ZONE_DISTANCE = Number(process.env.FIB_KEY_ZONE_DISTANCE || 1.0); // approx 10 XAUUSD pips / $1.00 warning band
const FIB_ALERT_ZONES = new Set(['61-65', '88']);


function detectFibPivots(cs = [], left = 3, right = 3) {
  const pivots = [];
  for (let i = left; i < cs.length - right; i++) {
    const c = cs[i];
    if (!c) continue;
    let high = true;
    let low = true;
    for (let j = i - left; j <= i + right; j++) {
      if (j === i || !cs[j]) continue;
      if (cs[j].high >= c.high) high = false;
      if (cs[j].low <= c.low) low = false;
    }
    if (high) pivots.push({ type: 'high', price: c.high, time: c.candle_close_time || c.time, index: i });
    if (low) pivots.push({ type: 'low', price: c.low, time: c.candle_close_time || c.time, index: i });
  }
  return pivots.sort((a, b) => a.index - b.index);
}


function findNearestInternalFibRange(cs = [], pivots = [], price, atrValue = 0) {
  const p = Number(price);
  if (!Array.isArray(cs) || !Array.isArray(pivots) || !Number.isFinite(p)) return null;

  // Simon-style rule:
  // Start at current price, look left, find the nearest clean high above price and nearest clean low below price.
  // The current price action must still be internal to that high/low range. If price has escaped the range, reject it.
  const tolerance = Math.max(0.05, Number(atrValue || 0) * 0.08);
  const highs = pivots.filter(x => x.type === 'high' && Number(x.price) > p + tolerance);
  const lows = pivots.filter(x => x.type === 'low' && Number(x.price) < p - tolerance);
  const candidates = [];

  for (const high of highs) {
    for (const low of lows) {
      const range = Number(high.price) - Number(low.price);
      if (!Number.isFinite(range) || range <= 0) continue;

      const latestAnchorIndex = Math.max(high.index, low.index);
      const sinceAnchor = cs.slice(latestAnchorIndex + 1);
      const stayedInternal = sinceAnchor.every(c => Number(c.high) <= high.price + tolerance && Number(c.low) >= low.price - tolerance);
      if (!stayedInternal) continue;

      const priceDistance = (high.price - p) + (p - low.price);
      const recencyPenalty = Math.max(0, (cs.length - 1) - latestAnchorIndex) * Math.max(0.01, atrValue * 0.015);
      candidates.push({
        high,
        low,
        range,
        latestAnchorIndex,
        priceDistance,
        score: priceDistance + recencyPenalty,
        internal_from_index: latestAnchorIndex + 1,
      });
    }
  }

  return candidates.sort((a, b) => a.score - b.score || b.latestAnchorIndex - a.latestAnchorIndex)[0] || null;
}

function addUniqueFibPivot(list, pivot) {
  if (!pivot || !Number.isFinite(Number(pivot.price)) || !Number.isFinite(Number(pivot.index))) return;
  const exists = list.some(x => x.type === pivot.type && Math.abs(Number(x.index) - Number(pivot.index)) <= 1 && Math.abs(Number(x.price) - Number(pivot.price)) <= 0.05);
  if (!exists) list.push(pivot);
}

function findBiasImpulseFibRange(cs = [], pivots = [], price, atrValue = 0, bias = 'neutral') {
  const p = Number(price);
  const side = String(bias || '').toLowerCase();
  if (!Array.isArray(cs) || cs.length < 30 || !Array.isArray(pivots) || !Number.isFinite(p)) return null;
  if (side !== 'bullish' && side !== 'bearish') return null;

  const tolerance = Math.max(0.10, Number(atrValue || 0) * 0.10);
  const minRange = Math.max(1.25, Number(atrValue || 0) * 1.80);
  const lookbackBars = Math.min(cs.length, 96); // 8 hours on M5. Big enough to find the real impulse, not tiny chop.
  const startIndex = Math.max(0, cs.length - lookbackBars);

  const allPivots = pivots.filter(x => Number(x.index) >= startIndex);
  const recentWindow = cs.map((c, i) => ({ ...c, index: i })).slice(-Math.min(30, cs.length));
  if (recentWindow.length) {
    const recentHigh = recentWindow.reduce((a, b) => Number(b.high) > Number(a.high) ? b : a, recentWindow[0]);
    const recentLow = recentWindow.reduce((a, b) => Number(b.low) < Number(a.low) ? b : a, recentWindow[0]);
    addUniqueFibPivot(allPivots, { type: 'high', price: Number(recentHigh.high), time: recentHigh.candle_close_time || recentHigh.time, index: recentHigh.index, provisional: true });
    addUniqueFibPivot(allPivots, { type: 'low', price: Number(recentLow.low), time: recentLow.candle_close_time || recentLow.time, index: recentLow.index, provisional: true });
  }

  const highs = allPivots.filter(x => x.type === 'high').sort((a, b) => a.index - b.index);
  const lows = allPivots.filter(x => x.type === 'low').sort((a, b) => a.index - b.index);
  const candidates = [];

  if (side === 'bullish') {
    for (const low of lows) {
      for (const high of highs) {
        if (high.index <= low.index) continue;
        const range = Number(high.price) - Number(low.price);
        if (!Number.isFinite(range) || range < minRange) continue;
        if (p > Number(high.price) + tolerance || p < Number(low.price) - tolerance) continue;
        const retrace = (Number(high.price) - p) / range;
        if (retrace < -0.05 || retrace > 1.08) continue;
        const barsSinceEnd = Math.max(0, (cs.length - 1) - high.index);
        const barsSinceStart = Math.max(0, (cs.length - 1) - low.index);
        const rangePower = range / Math.max(0.10, Number(atrValue || 0.10));
        const trendQuality = high.index - low.index;
        const score = (rangePower * 8) + Math.min(18, trendQuality * 0.30) - (barsSinceEnd * 0.16) - (barsSinceStart * 0.03);
        candidates.push({ high, low, range, latestAnchorIndex: high.index, internal_from_index: low.index, score, mode: 'bullish bias pullback', expected_direction: 'buy' });
      }
    }
  }

  if (side === 'bearish') {
    for (const high of highs) {
      for (const low of lows) {
        if (low.index <= high.index) continue;
        const range = Number(high.price) - Number(low.price);
        if (!Number.isFinite(range) || range < minRange) continue;
        if (p > Number(high.price) + tolerance || p < Number(low.price) - tolerance) continue;
        const retrace = (p - Number(low.price)) / range;
        if (retrace < -0.05 || retrace > 1.08) continue;
        const barsSinceEnd = Math.max(0, (cs.length - 1) - low.index);
        const barsSinceStart = Math.max(0, (cs.length - 1) - high.index);
        const rangePower = range / Math.max(0.10, Number(atrValue || 0.10));
        const trendQuality = low.index - high.index;
        const score = (rangePower * 8) + Math.min(18, trendQuality * 0.30) - (barsSinceEnd * 0.16) - (barsSinceStart * 0.03);
        candidates.push({ high, low, range, latestAnchorIndex: low.index, internal_from_index: high.index, score, mode: 'bearish bias retracement', expected_direction: 'sell' });
      }
    }
  }

  return candidates.sort((a, b) => b.score - a.score || b.latestAnchorIndex - a.latestAnchorIndex)[0] || null;
}

function priceDistanceToZone(price, low, high) {
  const p = Number(price);
  const lo = Math.min(Number(low), Number(high));
  const hi = Math.max(Number(low), Number(high));
  if (!Number.isFinite(p) || !Number.isFinite(lo) || !Number.isFinite(hi)) return Infinity;
  if (p >= lo && p <= hi) return 0;
  return Math.min(Math.abs(p - lo), Math.abs(p - hi));
}

function nearestFibZone(levels = {}, price, expectedDirection = '') {
  const p = n(price);
  if (p === null) return null;
  const dir = String(expectedDirection || '').toLowerCase() === 'sell' ? 'SELL' : 'BUY';
  const zones = [
    {
      key: '61-65',
      pct: '61.8–65',
      label: `${dir} 61–65 golden zone`,
      price: levels['63'],
      low: levels['65_low'],
      high: levels['618_high'],
    },
    {
      key: '88',
      pct: '88.6',
      label: `${dir} 88.6 big boys reaction area`,
      price: levels['88'],
      low: levels['88_low'],
      high: levels['88_high'],
    },
  ].filter(z => Number.isFinite(z.price));
  if (!zones.length) return null;
  const nearest = zones
    .map(z => ({ ...z, distance: priceDistanceToZone(p, z.low ?? z.price, z.high ?? z.price) }))
    .sort((a, b) => a.distance - b.distance)[0];
  return {
    ...nearest,
    price: round(nearest.price),
    low: round(Math.min(Number(nearest.low ?? nearest.price), Number(nearest.high ?? nearest.price))),
    high: round(Math.max(Number(nearest.low ?? nearest.price), Number(nearest.high ?? nearest.price))),
    distance: round(nearest.distance),
    alert_distance: round(FIB_KEY_ZONE_DISTANCE),
    expected_direction: String(expectedDirection || '').toLowerCase() === 'sell' ? 'sell' : 'buy',
  };
}

function fibZoneName(zone) {
  return zone?.key === '88' ? '88.6 Big Boys Area' : '61–65 Golden Zone';
}

function fibReactionText(zone, atrValue = 0, expectedDirection = '') {
  if (!zone) return 'Waiting for clean M5 swing';
  const dist = Number(zone.distance || 0);
  const alertBand = Math.max(FIB_KEY_ZONE_DISTANCE, Number(atrValue || 0) * 0.12);
  const directionText = String(expectedDirection || zone.expected_direction || '').toLowerCase() === 'sell' ? 'SELL' : 'BUY';
  const reactionText = directionText === 'SELL' ? 'bearish rejection' : 'bullish rejection';
  const name = fibZoneName(zone);
  if (dist <= alertBand) return `Price near ${directionText} ${name} — wait for ${reactionText}`;
  return `Watching ${directionText} ${name}`;
}

function candleReactionAtFib(cs = [], zone = null, atrValue = 0, mode = '', expectedDirection = '') {
  const wanted = String(expectedDirection || zone?.expected_direction || '').toLowerCase() === 'sell' ? 'sell' : 'buy';
  if (!zone || !FIB_ALERT_ZONES.has(String(zone.key)) || !Array.isArray(cs) || cs.length < 3) {
    return { direction: 'waiting', expected_direction: wanted, strength: 0, text: wanted === 'sell' ? 'Waiting for bearish rejection' : 'Waiting for bullish rejection' };
  }
  const last = cs[cs.length - 1];
  const prev = cs[cs.length - 2] || last;
  const zLow = Number(zone.low ?? zone.price);
  const zHigh = Number(zone.high ?? zone.price);
  const zoneLow = Math.min(zLow, zHigh);
  const zoneHigh = Math.max(zLow, zHigh);
  if (!Number.isFinite(zoneLow) || !Number.isFinite(zoneHigh)) return { direction: 'waiting', expected_direction: wanted, strength: 0, text: 'Waiting for reaction' };

  const open = Number(last.open);
  const close = Number(last.close);
  const high = Number(last.high);
  const low = Number(last.low);
  const prevOpen = Number(prev.open);
  const prevClose = Number(prev.close);
  const range = Math.max(0.01, high - low);
  const body = Math.abs(close - open);
  const upperWick = high - Math.max(open, close);
  const lowerWick = Math.min(open, close) - low;
  const band = Math.max(FIB_KEY_ZONE_DISTANCE, Number(atrValue || 0) * 0.15);
  const touched = low <= zoneHigh + band && high >= zoneLow - band;
  const closeNear = close >= zoneLow - band && close <= zoneHigh + band;

  const zoneName = fibZoneName(zone);
  const sideName = wanted === 'sell' ? 'SELL' : 'BUY';
  if (!touched && !closeNear) {
    return { direction: 'waiting', expected_direction: wanted, strength: 0, text: fibReactionText(zone, atrValue, wanted) };
  }

  const strongBody = body / range >= 0.45;
  const bearishEngulfLike = close < open && open >= prevClose && close <= prevOpen;
  const bullishEngulfLike = close > open && open <= prevClose && close >= prevOpen;
  const sellContinuationPressure = close < open && lowerWick <= body * 0.30 && strongBody;
  const buyContinuationPressure = close > open && upperWick <= body * 0.30 && strongBody;
  const bearishRejection = close < open && (upperWick >= body * 0.35 || close < zoneLow || bearishEngulfLike || sellContinuationPressure);
  const bullishRejection = close > open && (lowerWick >= body * 0.35 || close > zoneHigh || bullishEngulfLike || buyContinuationPressure);
  const strength = Math.round(Math.min(100, 50 + (strongBody ? 20 : 8) + (touched ? 18 : 10) + (String(zone.key) === '88' ? 12 : 8) + ((bearishEngulfLike || bullishEngulfLike || sellContinuationPressure || buyContinuationPressure) ? 12 : 0)));

  if (wanted === 'buy') {
    if (bullishRejection) return { direction: 'buy', expected_direction: wanted, strength, text: `Buy reaction from ${zoneName}` };
    return { direction: 'waiting', expected_direction: wanted, strength: 0, text: `In BUY ${zoneName} — wait for bullish rejection` };
  }

  if (bearishRejection) return { direction: 'sell', expected_direction: wanted, strength, text: `Sell reaction from ${zoneName}` };
  return { direction: 'waiting', expected_direction: wanted, strength: 0, text: `In SELL ${zoneName} — wait for bearish rejection` };
}

function calculateFibForTimeframe(tf, cs = [], price, bias = 'neutral') {
  const clean = (cs || []).filter(c => [c.high, c.low, c.close].every(Number.isFinite));
  const livePrice = Number(price);
  const activeBias = String(bias || '').toLowerCase();
  if (tf !== 'M5') {
    return { timeframe: tf, status: 'disabled', hint: 'Fib Read is M5 only', reason: 'Fib is M5 only so lower-timeframe noise cannot create false zones.' };
  }
  if (activeBias !== 'bullish' && activeBias !== 'bearish') {
    return { timeframe: tf, status: 'waiting', hint: 'Waiting for clear bias', reason: 'Fib is bias-controlled. No buy Fib or sell Fib is shown while bias is neutral.' };
  }
  if (clean.length < 30 || !Number.isFinite(livePrice)) {
    return { timeframe: tf, status: 'waiting', hint: 'Waiting for M5 data', reason: 'Not enough closed M5 candle data for a clean Fib read.' };
  }

  const atrValue = atr(clean, 14);
  const pivotStrength = 3;
  const pivots = detectFibPivots(clean, pivotStrength, pivotStrength);
  const rangeCandidate = findBiasImpulseFibRange(clean, pivots, livePrice, atrValue, activeBias);

  if (!rangeCandidate) {
    return {
      timeframe: tf,
      status: 'waiting',
      hint: activeBias === 'bullish' ? 'No clean BUY Fib swing' : 'No clean SELL Fib swing',
      reason: activeBias === 'bullish'
        ? 'Bias is bullish, so Fib is waiting for a clean M5 swing low to swing high. It will not show sell zones.'
        : 'Bias is bearish, so Fib is waiting for a clean M5 swing high to swing low. It will not show buy zones.',
      bias: activeBias,
      expected_direction: activeBias === 'bullish' ? 'buy' : 'sell',
      rule: 'M5 Fib is controlled by bias. Opposite-direction Fib zones are ignored completely.',
    };
  }

  const anchorHigh = rangeCandidate.high;
  const anchorLow = rangeCandidate.low;
  const range = Math.abs(anchorHigh.price - anchorLow.price);
  const minimumRange = Math.max(1.25, atrValue * 1.8);
  if (!Number.isFinite(range) || range < minimumRange) {
    return {
      timeframe: tf,
      status: 'waiting',
      hint: 'M5 swing too tight',
      reason: 'The selected M5 impulse swing is too small to give a useful Fib read.',
      bias: activeBias,
      expected_direction: activeBias === 'bullish' ? 'buy' : 'sell',
      swing_high: round(anchorHigh.price),
      swing_low: round(anchorLow.price),
      range: round(range),
      atr14: round(atrValue),
    };
  }

  const expectedDirection = activeBias === 'bullish' ? 'buy' : 'sell';
  const mode = activeBias === 'bullish' ? 'bullish bias pullback' : 'bearish bias retracement';
  const zonePad = Math.max(0.10, Number(atrValue || 0) * 0.06);
  const levels = activeBias === 'bullish'
    ? {
        '382': anchorHigh.price - range * 0.382,
        '50': anchorHigh.price - range * 0.5,
        '618': anchorHigh.price - range * 0.618,
        '63': anchorHigh.price - range * 0.63,
        '65': anchorHigh.price - range * 0.65,
        '65_low': anchorHigh.price - range * 0.65,
        '618_high': anchorHigh.price - range * 0.618,
        '786': anchorHigh.price - range * 0.786,
        '88': anchorHigh.price - range * 0.886,
        '88_low': anchorHigh.price - range * 0.886 - zonePad,
        '88_high': anchorHigh.price - range * 0.886 + zonePad,
      }
    : {
        '382': anchorLow.price + range * 0.382,
        '50': anchorLow.price + range * 0.5,
        '618': anchorLow.price + range * 0.618,
        '63': anchorLow.price + range * 0.63,
        '65': anchorLow.price + range * 0.65,
        '65_low': anchorLow.price + range * 0.618,
        '618_high': anchorLow.price + range * 0.65,
        '786': anchorLow.price + range * 0.786,
        '88': anchorLow.price + range * 0.886,
        '88_low': anchorLow.price + range * 0.886 - zonePad,
        '88_high': anchorLow.price + range * 0.886 + zonePad,
      };

  const nearest = nearestFibZone(levels, livePrice, expectedDirection);
  const reaction = candleReactionAtFib(clean, nearest, atrValue, mode, expectedDirection);
  const monitorDistance = Math.max(FIB_KEY_ZONE_DISTANCE, Number(atrValue || 0) * 0.12);
  const monitorChart = !!nearest && Number(nearest.distance || Infinity) <= monitorDistance;
  const status = monitorChart ? 'monitor_chart' : 'watching_key_zone';

  return {
    timeframe: tf,
    status,
    hint: reaction?.direction && reaction.direction !== 'waiting' ? reaction.text : fibReactionText(nearest, atrValue, expectedDirection),
    reaction,
    mode,
    bias: activeBias,
    expected_direction: expectedDirection,
    visual_only: true,
    range_rule: activeBias === 'bullish'
      ? 'Bullish bias only: M5 Fib uses the main swing low to swing high and warns only at buy pullback zones.'
      : 'Bearish bias only: M5 Fib uses the main swing high to swing low and warns only at sell retracement zones.',
    swing_high: round(anchorHigh.price),
    swing_low: round(anchorLow.price),
    swing_high_time: anchorHigh.time || null,
    swing_low_time: anchorLow.time || null,
    internal_from_index: rangeCandidate.internal_from_index,
    range: round(range),
    atr14: round(atrValue),
    nearest,
    monitor_chart: monitorChart,
    monitor_distance: round(monitorDistance),
    alert_zones: ['61-65', '88'],
    levels: Object.fromEntries(Object.entries(levels).map(([k, v]) => [k, round(v)])),
    rule: 'Bias decides Fib direction. Only Golden Zone and 88.6 are watched. Trade the reaction, not just the number.',
  };
}

function calculateFibRead(data = {}, price, bias = 'neutral') {
  const activeBias = String(bias || '').toLowerCase();
  const timeframes = ['M5'];
  const reads = { M5: calculateFibForTimeframe('M5', data.M5, price, activeBias) };
  return {
    visual_only: true,
    timeframes,
    bias: activeBias,
    reads,
    level_meanings: {
      '61-65': 'Golden Zone - main pullback/retracement reaction area in the direction of bias only',
      '88': '88.6 Big Boys Reaction Area - deep pullback/trap area in the direction of bias only',
    },
    range_rule: 'M5 only. Bias chooses the Fib direction: bullish = swing low to swing high, bearish = swing high to swing low.',
    bias_rule: 'Fib is bias-controlled. If bias is buy, sell Fib zones are ignored. If bias is sell, buy Fib zones are ignored.',
    rule: 'M5 Fib only warns when price approaches the 61.8–65 Golden Zone or the 88.6 Big Boys Area that matches the active bias. It does not create trades by itself.',
    generated_at: new Date().toISOString(),
  };
}

function parseCandleTime(value) {
  if (!value) return null;
  // Twelve Data commonly returns "YYYY-MM-DD HH:mm:ss". Treat it as UTC for close-time labelling.
  const iso = String(value).includes('T') ? String(value) : `${String(value).replace(' ', 'T')}Z`;
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d : null;
}

function withClosedCandleMeta(c, label) {
  const opened = parseCandleTime(c.time);
  const minutes = TF_MINUTES[label] || 1;
  const closed = opened ? new Date(opened.getTime() + minutes * 60_000) : null;
  return {
    ...c,
    candle_open_time: opened ? opened.toISOString() : c.time,
    candle_close_time: closed ? closed.toISOString() : null,
    candle_status: 'closed',
  };
}

async function candles(interval, count = OUTPUT_SIZE) {
  // Pull a couple extra because we deliberately remove the most recent live/unfinished candle.
  const label = TF_LABEL[interval] || interval;
  const requested = count + (CLOSED_CANDLE_MODE ? 3 : 0);
  const url = `${TD}?symbol=${encodeURIComponent(SYMBOL)}&interval=${interval}&outputsize=${requested}&apikey=${API_KEY}&format=JSON&timezone=UTC`;
  const response = await fetch(url);
  const json = await response.json();
  if (!json.values || !Array.isArray(json.values)) {
    throw new Error(json.message || json.status || `No candle data returned for ${interval}`);
  }
  let rows = json.values.reverse().map(v => ({
    time: v.datetime,
    open: n(v.open),
    high: n(v.high),
    low: n(v.low),
    close: n(v.close),
  })).filter(c => [c.open, c.high, c.low, c.close].every(Number.isFinite));

  if (CLOSED_CANDLE_MODE && rows.length > 2) {
    // Important: this removes the candle currently forming. That stops M15/H1/H4 from changing every minute.
    rows = rows.slice(0, -1);
  }

  return rows.slice(-count).map(c => withClosedCandleMeta(c, label));
}

async function candlesForSymbol(symbol, interval, count = 60) {
  const label = TF_LABEL[interval] || interval;
  const requested = count + (CLOSED_CANDLE_MODE ? 3 : 0);
  const url = `${TD}?symbol=${encodeURIComponent(symbol)}&interval=${interval}&outputsize=${requested}&apikey=${API_KEY}&format=JSON&timezone=UTC`;
  const response = await fetch(url);
  const json = await response.json();
  if (!json.values || !Array.isArray(json.values)) {
    throw new Error(json.message || json.status || `No candle data returned for ${symbol} ${interval}`);
  }
  let rows = json.values.reverse().map(v => ({
    time: v.datetime,
    open: n(v.open),
    high: n(v.high),
    low: n(v.low),
    close: n(v.close),
  })).filter(c => [c.open, c.high, c.low, c.close].every(Number.isFinite));

  if (CLOSED_CANDLE_MODE && rows.length > 2) rows = rows.slice(0, -1);
  return rows.slice(-count).map(c => withClosedCandleMeta(c, label));
}

async function fetchDxyCandles() {
  let lastError = null;
  for (const symbol of DXY_SYMBOL_CANDIDATES) {
    try {
      const rows = await candlesForSymbol(symbol, '5min', 80);
      if (rows && rows.length >= 25) return { symbol, rows };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('No DXY visual data returned');
}

function symbolDirectionFromCandles(rows = []) {
  if (!rows.length) return 'neutral';
  const closes = rows.map(c => c.close).filter(Number.isFinite);
  if (closes.length < 25) return 'neutral';
  const last = closes[closes.length - 1];
  const prior3 = closes[closes.length - 4] ?? closes[0];
  const prior8 = closes[closes.length - 9] ?? closes[0];
  const ema20 = ema(closes, 20);
  const threeMove = last - prior3;
  const eightMove = last - prior8;
  const emaDistance = ema20 ? last - ema20 : 0;

  if (emaDistance > 0 && threeMove > 0 && eightMove >= 0) return 'bullish';
  if (emaDistance < 0 && threeMove < 0 && eightMove <= 0) return 'bearish';
  if (emaDistance > 0 && eightMove > 0) return 'bullish';
  if (emaDistance < 0 && eightMove < 0) return 'bearish';
  return 'neutral';
}

async function fetchUsdProxyReadings() {
  const results = [];
  for (const pair of USD_PROXY_PAIRS) {
    const rows = await candlesForSymbol(pair.symbol, '5min', 80);
    if (rows && rows.length >= 25) results.push({ ...pair, rows });
  }
  if (!results.length) throw new Error('No USD proxy data returned');
  return results;
}

function dollarDirectionFromProxyReadings(readings = []) {
  let score = 0;
  const parts = [];
  for (const reading of readings) {
    const pairDirection = symbolDirectionFromCandles(reading.rows);
    if (pairDirection === 'neutral') continue;
    const dollarDirection = reading.invert
      ? (pairDirection === 'bullish' ? 'bearish' : 'bullish')
      : pairDirection;
    parts.push({ symbol: reading.symbol, pairDirection, dollarDirection });
    score += dollarDirection === 'bullish' ? 1 : -1;
  }
  if (score >= 2) return { direction: 'bullish', parts };
  if (score <= -2) return { direction: 'bearish', parts };
  return { direction: 'neutral', parts };
}

function buildDxyVisual(goldBias, dollarDirection, dxyMeta = {}) {
  const gb = String(goldBias || 'neutral').toLowerCase();
  const dd = String(dollarDirection || 'neutral').toLowerCase();
  const base = {
    visual_only: true,
    symbol: dxyMeta.symbol || 'USD proxy basket',
    timeframe: 'M5',
    dxy_direction: dd,
    gold_bias: gb,
    status: 'WAITING',
    message: 'No dollar read yet',
    tone: 'neutral',
    updated_at: dxyMeta.updated_at || null,
    subtitle: 'DXY-style confirmation',
    source_mode: dxyMeta.source_mode || 'proxy-basket',
  };

  if (gb === 'bullish' && dd === 'bearish') return { ...base, status: 'WITH GOLD BUY', message: 'Dollar weakness supports bullish gold', tone: 'good' };
  if (gb === 'bullish' && dd === 'bullish') return { ...base, status: 'AGAINST GOLD BUY', message: 'Dollar strength is fighting bullish gold', tone: 'warn' };
  if (gb === 'bearish' && dd === 'bullish') return { ...base, status: 'WITH GOLD SELL', message: 'Dollar strength supports bearish gold', tone: 'good' };
  if (gb === 'bearish' && dd === 'bearish') return { ...base, status: 'AGAINST GOLD SELL', message: 'Dollar weakness is fighting bearish gold', tone: 'warn' };
  if (dd === 'neutral') return { ...base, status: 'MIXED / NEUTRAL', message: 'Dollar read is mixed / neutral', tone: 'neutral' };
  return base;
}

async function getDxyVisual(goldBias) {
  try {
    const readings = await fetchUsdProxyReadings();
    const latestTimes = readings.map(r => latest(r.rows)?.candle_close_time || latest(r.rows)?.time).filter(Boolean).sort();
    const proxy = dollarDirectionFromProxyReadings(readings);
    return buildDxyVisual(goldBias, proxy.direction, {
      symbol: 'USD proxy basket',
      updated_at: latestTimes.at(-1) || null,
      source_mode: 'proxy-basket',
    });
  } catch (proxyErr) {
    try {
      const { symbol, rows } = await fetchDxyCandles();
      const latestRow = latest(rows);
      const dxyDirection = symbolDirectionFromCandles(rows);
      return buildDxyVisual(goldBias, dxyDirection, {
        symbol,
        updated_at: latestRow?.candle_close_time || latestRow?.time || null,
        source_mode: 'direct-dxy',
      });
    } catch (err) {
      return {
        visual_only: true,
        symbol: 'USD proxy basket',
        timeframe: 'M5',
        dxy_direction: 'unknown',
        gold_bias: String(goldBias || 'neutral').toLowerCase(),
        status: 'WAITING',
        message: 'No dollar read yet',
        tone: 'neutral',
        subtitle: 'DXY-style confirmation',
        error: err.message || proxyErr.message,
        updated_at: null,
      };
    }
  }
}

function ema(values, period) {
  if (!values.length) return null;
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function atr(cs, period = 14) {
  if (cs.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < cs.length; i++) {
    trs.push(Math.max(
      cs[i].high - cs[i].low,
      Math.abs(cs[i].high - cs[i - 1].close),
      Math.abs(cs[i].low - cs[i - 1].close),
    ));
  }
  return avg(trs.slice(-period));
}

function swings(cs, len = 3) {
  const highs = [];
  const lows = [];
  for (let i = len; i < cs.length - len; i++) {
    const c = cs[i];
    let isHigh = true;
    let isLow = true;
    for (let j = i - len; j <= i + len; j++) {
      if (j === i) continue;
      if (cs[j].high >= c.high) isHigh = false;
      if (cs[j].low <= c.low) isLow = false;
    }
    if (isHigh) highs.push({ price: c.high, time: c.time, index: i });
    if (isLow) lows.push({ price: c.low, time: c.time, index: i });
  }
  return { highs, lows };
}

function displacementScore(cs, index, direction) {
  const base = Math.max(1, avg(cs.slice(Math.max(0, index - 20), index).map(c => c.high - c.low)) || atr(cs, 14));
  const next = cs.slice(index + 1, index + 7);
  if (!next.length) return 0;
  const origin = cs[index]?.close || cs[index]?.open;
  const move = direction === 'up'
    ? Math.max(...next.map(c => c.high)) - origin
    : origin - Math.min(...next.map(c => c.low));
  return clamp((move / base) * 9, 0, 18);
}

function impulseAfter(cs, index, direction) {
  const next = cs.slice(index + 1, index + 5);
  if (!next.length) return false;
  const base = Math.max(1, avg(cs.slice(Math.max(0, index - 20), index).map(c => c.high - c.low)) || atr(cs, 14));
  const move = direction === 'up'
    ? Math.max(...next.map(c => c.high)) - cs[index].close
    : cs[index].close - Math.min(...next.map(c => c.low));
  return move >= base * 1.4;
}

function clusterLevels(points, tolerance) {
  if (!points.length) return [];
  const sorted = [...points].sort((a, b) => a.price - b.price);
  const clusters = [];
  let current = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const cAvg = avg(current.map(p => p.price));
    if (Math.abs(sorted[i].price - cAvg) <= tolerance) current.push(sorted[i]);
    else { clusters.push(current); current = [sorted[i]]; }
  }
  clusters.push(current);
  return clusters.map(group => ({
    price: round(avg(group.map(p => p.price)), 2),
    touches: group.length,
    first_time: group[0].time,
    last_time: group[group.length - 1].time,
  })).sort((a, b) => b.touches - a.touches);
}

function detectLiquidity(cs, label) {
  const sw = swings(cs, label === 'M5' ? 3 : 2);
  const a = Math.max(1, atr(cs, 14));
  const tolerance = a * 0.35;
  const equalHighs = clusterLevels(sw.highs.slice(-32), tolerance).filter(x => x.touches >= 2);
  const equalLows = clusterLevels(sw.lows.slice(-32), tolerance).filter(x => x.touches >= 2);
  const lastHigh = sw.highs.at(-1)?.price ?? null;
  const lastLow = sw.lows.at(-1)?.price ?? null;
  const price = latest(cs)?.close ?? null;
  const buySide = [...equalHighs.map(x => ({ ...x, type: 'equal highs' })), ...(lastHigh ? [{ price: round(lastHigh), touches: 1, type: 'swing high' }] : [])]
    .filter(x => price == null || x.price > price)
    .sort((a, b) => Math.abs(a.price - price) - Math.abs(b.price - price));
  const sellSide = [...equalLows.map(x => ({ ...x, type: 'equal lows' })), ...(lastLow ? [{ price: round(lastLow), touches: 1, type: 'swing low' }] : [])]
    .filter(x => price == null || x.price < price)
    .sort((a, b) => Math.abs(a.price - price) - Math.abs(b.price - price));
  return { equalHighs, equalLows, buySide: buySide[0] || null, sellSide: sellSide[0] || null, lastHigh, lastLow };
}

function detectSweep(cs, label) {
  const lookback = label === 'M5' ? 16 : 12;
  const a = Math.max(1, atr(cs, 14));
  const start = Math.max(lookback + 3, cs.length - 40);
  const events = [];
  for (let i = start; i < cs.length; i++) {
    const c = cs[i];
    const previous = cs.slice(Math.max(0, i - lookback), i);
    if (previous.length < 5) continue;
    const prevHigh = Math.max(...previous.map(x => x.high));
    const prevLow = Math.min(...previous.map(x => x.low));
    const buySideSweep = c.high > prevHigh + a * 0.05 && c.close < prevHigh && c.close < c.open;
    const sellSideSweep = c.low < prevLow - a * 0.05 && c.close > prevLow && c.close > c.open;
    if (buySideSweep) {
      events.push({ timeframe: label, direction: 'bearish', type: 'buy-side sweep', swept_level: round(prevHigh), candle_high: round(c.high), candle_low: round(c.low), close: round(c.close), time: c.time, strength: round(clamp(((c.high - prevHigh) / a) * 35 + 55, 0, 100), 0) });
    }
    if (sellSideSweep) {
      events.push({ timeframe: label, direction: 'bullish', type: 'sell-side sweep', swept_level: round(prevLow), candle_high: round(c.high), candle_low: round(c.low), close: round(c.close), time: c.time, strength: round(clamp(((prevLow - c.low) / a) * 35 + 55, 0, 100), 0) });
    }
  }
  return events.at(-1) || null;
}

function detectStructure(cs, label) {
  const price = latest(cs)?.close ?? null;
  const { highs, lows } = swings(cs, label === 'M5' ? 3 : 2);
  const lastHighPoint = highs.at(-1) || null;
  const prevHighPoint = highs.at(-2) || null;
  const lastLowPoint = lows.at(-1) || null;
  const prevLowPoint = lows.at(-2) || null;
  const lastHigh = lastHighPoint?.price ?? null;
  const prevHigh = prevHighPoint?.price ?? null;
  const lastLow = lastLowPoint?.price ?? null;
  const prevLow = prevLowPoint?.price ?? null;
  const recent = cs.slice(-4);

  let structure = 'range';
  if (lastHigh != null && prevHigh != null && lastLow != null && prevLow != null) {
    if (lastHigh > prevHigh && lastLow > prevLow) structure = 'bullish structure';
    else if (lastHigh < prevHigh && lastLow < prevLow) structure = 'bearish structure';
  }

  const breakEvents = [];
  for (const c of recent) {
    if (!c) continue;
    if (lastHigh != null && Number(c.close) > lastHigh) {
      breakEvents.push({
        direction: 'bullish',
        level: round(lastHigh),
        time: c.candle_close_time || c.time || null,
        close: round(c.close),
      });
    }
    if (lastLow != null && Number(c.close) < lastLow) {
      breakEvents.push({
        direction: 'bearish',
        level: round(lastLow),
        time: c.candle_close_time || c.time || null,
        close: round(c.close),
      });
    }
  }
  const latestBreak = breakEvents.at(-1) || null;

  let event = 'none';
  if (latestBreak?.direction === 'bullish') event = structure.includes('bearish') ? 'bullish CHoCH' : 'bullish BOS';
  if (latestBreak?.direction === 'bearish') event = structure.includes('bullish') ? 'bearish CHoCH' : 'bearish BOS';

  // Bulletproof structure map:
  // Bullish structure: BOS continuation is above the last swing high; CHoCH warning is below the last swing low.
  // Bearish structure: BOS continuation is below the last swing low; CHoCH warning is above the last swing high.
  // Range: show both range break levels without pretending trend continuation is confirmed yet.
  let bosLevel = lastHigh;
  let chochLevel = lastLow;
  let bosDirection = 'bullish';
  let chochDirection = 'bearish';
  let bosTime = lastHighPoint?.time || null;
  let chochTime = lastLowPoint?.time || null;
  let bosLabel = 'Bullish BOS above range high';
  let chochLabel = 'Bearish break below range low';

  if (structure === 'bullish structure') {
    bosLevel = lastHigh;
    chochLevel = lastLow;
    bosDirection = 'bullish';
    chochDirection = 'bearish';
    bosTime = lastHighPoint?.time || null;
    chochTime = lastLowPoint?.time || null;
    bosLabel = 'Bullish BOS continuation level';
    chochLabel = 'Bearish CHoCH warning level';
  } else if (structure === 'bearish structure') {
    bosLevel = lastLow;
    chochLevel = lastHigh;
    bosDirection = 'bearish';
    chochDirection = 'bullish';
    bosTime = lastLowPoint?.time || null;
    chochTime = lastHighPoint?.time || null;
    bosLabel = 'Bearish BOS continuation level';
    chochLabel = 'Bullish CHoCH warning level';
  }

  let structureRead = 'Range / rebuilding structure — wait for a clean break';
  if (event === 'bullish CHoCH') structureRead = 'Bearish trend weakening — bullish CHoCH warning detected';
  else if (event === 'bearish CHoCH') structureRead = 'Bullish trend weakening — bearish CHoCH warning detected';
  else if (event === 'bullish BOS') structureRead = structure === 'bullish structure' ? 'Bullish continuation — bullish BOS confirmed' : 'Range high broken — bullish BOS detected';
  else if (event === 'bearish BOS') structureRead = structure === 'bearish structure' ? 'Bearish continuation — bearish BOS confirmed' : 'Range low broken — bearish BOS detected';
  else if (structure === 'bullish structure') structureRead = 'Bullish structure active — BOS above high, CHoCH below low';
  else if (structure === 'bearish structure') structureRead = 'Bearish structure active — BOS below low, CHoCH above high';

  return {
    structure,
    event,
    structure_read: structureRead,
    bos_level: round(bosLevel),
    choch_level: round(chochLevel),
    bos_label: event === 'bullish BOS' || event === 'bearish BOS' ? event : bosLabel,
    choch_label: event === 'bullish CHoCH' || event === 'bearish CHoCH' ? event : chochLabel,
    bos_direction: bosDirection,
    choch_direction: chochDirection,
    bos_time: bosTime,
    choch_time: chochTime,
    bullish_break_level: round(lastHigh),
    bearish_break_level: round(lastLow),
    lastHigh: round(lastHigh),
    lastLow: round(lastLow),
    lastHighTime: lastHighPoint?.time || null,
    lastLowTime: lastLowPoint?.time || null,
    event_level: latestBreak?.level || null,
    event_direction: latestBreak?.direction || 'none',
    event_time: latestBreak?.time || null,
    event_close: latestBreak?.close || null,
    price: round(price),
  };
}

function analyseTimeframe(label, cs) {
  const closes = cs.map(c => c.close);
  const e20 = ema(closes.slice(-120), 20);
  const e50 = ema(closes.slice(-160), 50);
  const e200 = ema(closes.slice(-220), 200);
  const price = latest(cs)?.close ?? null;
  const slope = e20 != null && closes.length > 8 ? e20 - ema(closes.slice(-80, -5), 20) : 0;
  const structure = detectStructure(cs, label);
  const sweep = detectSweep(cs, label);
  const liquidity = detectLiquidity(cs, label);
  let bias = 'neutral';
  let reasons = [];
  let score = 50;

  if (price != null && e20 != null && e50 != null) {
    if (price > e20 && e20 > e50) { bias = 'bullish'; score += 18; reasons.push('price above EMA20/EMA50'); }
    else if (price < e20 && e20 < e50) { bias = 'bearish'; score -= 18; reasons.push('price below EMA20/EMA50'); }
    else reasons.push('EMA stack mixed');
  }
  if (e200 != null && price != null) {
    if (price > e200) { score += 5; if (bias === 'bullish') reasons.push('above EMA200'); }
    if (price < e200) { score -= 5; if (bias === 'bearish') reasons.push('below EMA200'); }
  }
  if (slope > 0) score += 3;
  if (slope < 0) score -= 3;
  if (structure.structure.includes('bullish')) { score += 7; if (bias !== 'bearish') reasons.push('higher-high / higher-low structure'); }
  if (structure.structure.includes('bearish')) { score -= 7; if (bias !== 'bullish') reasons.push('lower-high / lower-low structure'); }
  if (structure.event.includes('bullish')) { score += 8; reasons.push(structure.event); }
  if (structure.event.includes('bearish')) { score -= 8; reasons.push(structure.event); }
  if (sweep?.direction === 'bullish') { score += 9; reasons.push('sell-side liquidity swept'); }
  if (sweep?.direction === 'bearish') { score -= 9; reasons.push('buy-side liquidity swept'); }

  const confidence = round(Math.abs(score - 50) * 2, 0);
  if (score >= 58) bias = 'bullish';
  else if (score <= 42) bias = 'bearish';
  else bias = 'neutral';

  return {
    timeframe: label,
    latest_closed_candle: latest(cs)?.candle_close_time || latest(cs)?.time || null,
    candle_status: CLOSED_CANDLE_MODE ? 'closed-candle only' : 'live/incomplete allowed',
    bias,
    score: round(score, 0),
    confidence: clamp(confidence, 0, 100),
    ema20: round(e20),
    ema50: round(e50),
    ema200: round(e200),
    structure,
    sweep,
    liquidity,
    reason: reasons.slice(0, 4).join(', ') || 'mixed market conditions',
  };
}

function mtfAgreement(analyses) {
  let bull = 0;
  let bear = 0;
  let total = 0;
  const rows = analyses.map(a => {
    const w = TF_WEIGHT[a.timeframe] || 5;
    total += w;
    if (a.bias === 'bullish') bull += w;
    if (a.bias === 'bearish') bear += w;
    return { timeframe: a.timeframe, bias: a.bias, confidence: a.confidence, event: a.structure?.event || 'none', sweep: a.sweep?.type || 'none', reason: a.reason };
  });
  const bullPct = round((bull / Math.max(1, total)) * 100, 0);
  const bearPct = round((bear / Math.max(1, total)) * 100, 0);
  const neutralPct = Math.max(0, 100 - bullPct - bearPct);
  let bias = 'neutral';
  if (bullPct >= 58 && bullPct >= bearPct + 15) bias = 'bullish';
  if (bearPct >= 58 && bearPct >= bullPct + 15) bias = 'bearish';
  const agreementScore = Math.max(bullPct, bearPct);
  return { bias, bullPct, bearPct, neutralPct, agreementScore, rows };
}

function reactionStats(cs, low, high, type) {
  let touches = 0;
  let successful = 0;
  let failed = 0;
  let maxFavourableMove = 0;
  const zoneSize = Math.max(1, high - low);
  const base = Math.max(1, atr(cs, 14));
  for (let i = 0; i < cs.length - 6; i++) {
    const c = cs[i];
    const touched = c.low <= high && c.high >= low;
    if (!touched) continue;
    touches += 1;
    const future = cs.slice(i + 1, Math.min(cs.length, i + 18));
    if (!future.length) continue;
    if (type === 'demand') {
      const fav = Math.max(...future.map(x => x.high)) - high;
      const broken = future.some(x => x.close < low - base * 0.08);
      if (fav >= zoneSize * 1.15 || fav >= base * 0.9) successful += 1;
      if (broken) failed += 1;
      maxFavourableMove = Math.max(maxFavourableMove, fav);
    } else {
      const fav = low - Math.min(...future.map(x => x.low));
      const broken = future.some(x => x.close > high + base * 0.08);
      if (fav >= zoneSize * 1.15 || fav >= base * 0.9) successful += 1;
      if (broken) failed += 1;
      maxFavourableMove = Math.max(maxFavourableMove, fav);
    }
  }
  return { touches, successful, failed, maxFavourableMove: round(maxFavourableMove) };
}

function zoneFingerprint(type, timeframe, low, high) {
  const bucket = ZONE_FINGERPRINT_BUCKET;
  return `${SYMBOL}:${type}:${timeframe}:${Math.round(low / bucket) * bucket}:${Math.round(high / bucket) * bucket}`;
}

function buildZonesFromTf(label, cs, executionM5, price, mtfBias, latestSweeps) {
  const { highs, lows } = swings(cs, label === 'M5' ? 3 : 2);
  const a = Math.max(ZONE_ATR_FLOOR, atr(cs, 14));
  const zoneWidth = a * (label === 'H4' ? 0.55 : label === 'H1' ? 0.5 : 0.42);
  const zones = [];
  const addZone = (type, point) => {
    const low = type === 'demand' ? point.price - zoneWidth * 0.35 : point.price - zoneWidth * 0.80;
    const high = type === 'demand' ? point.price + zoneWidth * 0.80 : point.price + zoneWidth * 0.35;
    const perf = reactionStats(executionM5, low, high, type);
    const direction = type === 'demand' ? 'up' : 'down';
    const displacement = displacementScore(cs, point.index, direction);
    const freshScore = clamp(14 - perf.touches * 2.3, 0, 14);
    const reactionScore = perf.touches === 0 ? 3 : perf.touches <= 3 ? perf.touches * 5.5 : Math.max(4, 18 - (perf.touches - 3) * 4);
    const successScore = perf.successful ? clamp(perf.successful * 3 - perf.failed * 4, -8, 12) : 0;
    const mtfScore = (type === 'demand' && mtfBias === 'bullish') || (type === 'supply' && mtfBias === 'bearish') ? 13 : mtfBias === 'neutral' ? 4 : -8;
    const sweepScore = latestSweeps.some(s => (type === 'demand' && s?.direction === 'bullish') || (type === 'supply' && s?.direction === 'bearish')) ? 7 : 0;
    const distance = price != null ? Math.min(Math.abs(price - low), Math.abs(price - high)) : null;
    const m5BreakAtr = Math.max(1, atr(executionM5, 14));
    const distanceAtr = distance != null ? distance / m5BreakAtr : 99;
    const proximityScore = clamp(10 - distanceAtr * 1.8, 0, 10);
    const breakInfo = zoneBreakInfo({ type, low, high }, executionM5, m5BreakAtr, price);
    const broken = breakInfo.broken;
    const base = 25 + (TF_WEIGHT[label] || 6) * 0.5;
    let score = base + reactionScore + freshScore + displacement + successScore + mtfScore + sweepScore + proximityScore;
    if (broken) score -= 35;
    score = clamp(Math.round(score), 12, 94);
    const fingerprint = zoneFingerprint(type, label, low, high);
    const cleanLow = round(low);
    const cleanHigh = round(high);
    zones.push({
      zone_fingerprint: fingerprint,
      type,
      low: cleanLow,
      high: cleanHigh,
      score,
      reactions: perf.touches,
      successful_reactions: perf.successful,
      failed_breaks: perf.failed,
      max_favourable_move: perf.maxFavourableMove,
      timeframe: label,
      status: broken ? 'broken / invalidated' : 'active',
      distance_from_price: round(distance),
      freshness_score: round(freshScore, 0),
      displacement_score: round(displacement, 0),
      mtf_alignment_score: round(mtfScore, 0),
      sweep_link: sweepScore > 0,
      reason: `${label} ${type} formed from a swing ${type === 'demand' ? 'low' : 'high'} with ${perf.touches} touch(es), ${perf.successful} proven reaction(s), displacement score ${round(displacement, 0)}, and ${mtfBias === 'neutral' ? 'mixed' : mtfBias} multi-timeframe context.`,
      break_info: breakInfo,
      performance: { ...perf, break_info: breakInfo },
    });
  };
  lows.slice(-7).forEach(p => addZone('demand', p));
  highs.slice(-7).forEach(p => addZone('supply', p));
  return zones;
}

function mergeNearbyZones(zones) {
  const out = [];
  const sorted = [...zones].sort((a, b) => b.score - a.score);
  for (const z of sorted) {
    const existing = out.find(x => x.type === z.type && Math.abs(((x.low + x.high) / 2) - ((z.low + z.high) / 2)) <= Math.max(35, Math.abs(z.high - z.low) * 0.8));
    if (!existing) out.push(z);
    else if (z.score > existing.score) Object.assign(existing, z, { reason: `${sanitizeZoneReason(z.reason)} Confluent with nearby ${existing.timeframe} zone.` });
  }
  return out.sort((a, b) => b.score - a.score);
}

function balancedZoneBook(zones, price, max = 16) {
  const clean = [...zones].filter(z => Number.isFinite(Number(z.low)) && Number.isFinite(Number(z.high)));
  const byScore = list => [...list].sort((a, b) => b.score - a.score);
  const active = clean.filter(z => z.status === 'active');
  const demand = byScore(clean.filter(z => z.type === 'demand'));
  const supply = byScore(clean.filter(z => z.type === 'supply'));
  const activeDemand = byScore(active.filter(z => z.type === 'demand'));
  const activeSupply = byScore(active.filter(z => z.type === 'supply'));

  // Sellable-machine rule: never let a bullish tape hide supply, and never let a bearish tape hide demand.
  // The dashboard must show both sides of the order book when both exist, even if one side is weaker.
  const selected = [];
  const addMany = (items, count) => {
    for (const z of items) {
      if (selected.length >= max) break;
      if (selected.some(x => x.zone_fingerprint === z.zone_fingerprint)) continue;
      selected.push(z);
      if (selected.filter(x => items.includes(x)).length >= count) break;
    }
  };

  addMany(activeDemand, 5);
  addMany(activeSupply, 5);

  // If XAUUSD is trending so hard that one side has no active zones, still keep the best historical/broken side visible
  // and label it as invalidated rather than pretending it is tradable supply/demand.
  if (!selected.some(z => z.type === 'demand')) addMany(demand, 3);
  if (!selected.some(z => z.type === 'supply')) addMany(supply, 3);

  for (const z of byScore(clean)) {
    if (selected.length >= max) break;
    if (!selected.some(x => x.zone_fingerprint === z.zone_fingerprint)) selected.push(z);
  }

  const sideBalanced = [
    ...selected.filter(z => z.type === 'demand').sort((a, b) => b.score - a.score),
    ...selected.filter(z => z.type === 'supply').sort((a, b) => b.score - a.score),
  ];

  return sideBalanced.slice(0, max).map(z => {
    const note = z.type === 'supply' && price != null && price > z.high
      ? ' This is broken supply below current price, so it is logged for history but not treated as active sell-side resistance.'
      : z.type === 'demand' && price != null && price < z.low
        ? ' This is broken demand above current price, so it is logged for history but not treated as active buy-side support.'
        : '';
    return note && !String(z.reason || '').includes('broken supply below current price') && !String(z.reason || '').includes('broken demand above current price')
      ? { ...z, reason: `${sanitizeZoneReason(z.reason)}${note}` }
      : z;
  });
}

async function attachHistoricalPerformance(zones) {
  if (!supabase || !zones.length) return zones;
  const fingerprints = zones.map(z => z.zone_fingerprint);
  const { data, error } = await supabase
    .from('xau_smart_money_zone_performance')
    .select('*')
    .in('zone_fingerprint', fingerprints);
  if (error) return zones;
  const map = new Map((data || []).map(r => [r.zone_fingerprint, r]));
  return zones.map(z => {
    const h = map.get(z.zone_fingerprint);
    if (!h) return { ...z, historical_score: 0, history: null };
    const reliability = h.touches ? ((h.successful_reactions || 0) - (h.failed_breaks || 0)) / Math.max(1, h.touches) : 0;
    const historicalScore = clamp(Math.round(reliability * 12), -10, 12);
    return { ...z, score: clamp(z.score + historicalScore, 12, 96), historical_score: historicalScore, history: h };
  }).sort((a, b) => b.score - a.score);
}

async function updateHistoricalPerformance(zones) {
  if (!supabase || !zones.length) return;
  const fingerprints = zones.map(z => z.zone_fingerprint);
  const { data: existing } = await supabase
    .from('xau_smart_money_zone_performance')
    .select('*')
    .in('zone_fingerprint', fingerprints);
  const existingMap = new Map((existing || []).map(r => [r.zone_fingerprint, r]));
  const now = new Date().toISOString();
  const rows = zones.map(z => {
    const old = existingMap.get(z.zone_fingerprint) || {};
    return {
      zone_fingerprint: z.zone_fingerprint,
      symbol: SYMBOL,
      type: z.type,
      timeframe: z.timeframe,
      low: z.low,
      high: z.high,
      first_seen_at: old.first_seen_at || now,
      last_seen_at: now,
      times_seen: Number(old.times_seen || 0) + 1,
      touches: Math.max(Number(old.touches || 0), Number(z.reactions || 0)),
      successful_reactions: Math.max(Number(old.successful_reactions || 0), Number(z.successful_reactions || 0)),
      failed_breaks: Math.max(Number(old.failed_breaks || 0), Number(z.failed_breaks || 0)),
      max_favourable_move: Math.max(Number(old.max_favourable_move || 0), Number(z.max_favourable_move || 0)),
      last_score: z.score,
      last_status: z.status,
      last_reason: sanitizeZoneReason(z.reason),
    };
  });
  await supabase.from('xau_smart_money_zone_performance').upsert(rows, { onConflict: 'zone_fingerprint' });
}


function tradingZoneFingerprint(row) {
  if (!row) return null;
  return row.zone_fingerprint || zoneFingerprint(row.type, row.timeframe || 'M5', Number(row.low), Number(row.high));
}

function normalizeTradingZone(row) {
  if (!row) return null;
  return {
    zone_fingerprint: tradingZoneFingerprint(row),
    type: row.type,
    low: round(Number(row.low)),
    high: round(Number(row.high)),
    score: Number(row.score || 0),
    timeframe: row.timeframe || 'M5',
    status: row.status || 'active',
    lock_status: row.lock_status || 'locked',
    locked_at: row.locked_at || null,
    updated_at: row.updated_at || null,
    selected_at_price: row.selected_at_price != null ? round(Number(row.selected_at_price)) : null,
    reason: sanitizeZoneReason(row.reason || ''),
    lock_reason: row.lock_reason || '',
    metadata: row.metadata || {},
    reactions: Number(row.reactions || row.metadata?.reactions || 0),
    successful_reactions: Number(row.successful_reactions || row.metadata?.successful_reactions || 0),
  };
}

function zoneBreakBuffer(m5Atr) {
  // XAUUSD-specific break buffer. A wide crypto-style buffer would be far too wide for gold M5 zone decisions.
  // A demand/supply lock must be judged by two consecutive CLOSED M5 candles beyond the zone.
  return Math.max(ZONE_BUFFER_FLOOR, Number(m5Atr || 0) * 0.15);
}

function zoneBreakInfo(zone, m5Candles = [], m5Atr = 0, fallbackPrice = null) {
  const buffer = zoneBreakBuffer(m5Atr);
  const info = {
    broken: false,
    rule: 'Needs 2 consecutive closed M5 candle closes beyond the zone boundary + buffer',
    closes_required: 2,
    confirmed_closes: 0,
    break_buffer: round(buffer),
  };
  if (!zone) return info;
  const type = String(zone.type || '').toLowerCase();
  const low = Number(zone.low);
  const high = Number(zone.high);
  if (!Number.isFinite(low) || !Number.isFinite(high)) return info;

  const lastTwo = Array.isArray(m5Candles)
    ? m5Candles.slice(-2).map(c => Number(c?.close)).filter(Number.isFinite)
    : [];
  const isBeyond = (close) => type === 'demand' ? close < low - buffer : type === 'supply' ? close > high + buffer : false;

  if (lastTwo.length >= 2) {
    const confirmed = lastTwo.filter(isBeyond).length;
    return {
      ...info,
      broken: confirmed >= 2,
      confirmed_closes: confirmed,
      last_two_closes: lastTwo.map(x => round(x)),
    };
  }

  const p = Number(fallbackPrice);
  return {
    ...info,
    confirmed_closes: Number.isFinite(p) && isBeyond(p) ? 1 : 0,
    fallback_price: Number.isFinite(p) ? round(p) : null,
  };
}

function isZoneBroken(zone, price, m5Atr, m5Candles = []) {
  return zoneBreakInfo(zone, m5Candles, m5Atr, price).broken;
}



function sanitizeZoneReason(reason) {
  let text = String(reason || '');
  // V2.4 cleanup: older scans could append the active-zone memory note every refresh.
  // Keep the trading reason clean and store memory/break details in performance instead.
  text = text.replace(/Active-zone memory:[\s\S]*?before removing this best active (?:demand|supply)\.\s*/gi, ' ');
  text = text.replace(/Waiting for 2 closed M5 candles (?:below|above) [\d.,-]+ before removing this best active (?:demand|supply)\.\s*/gi, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  return text;
}
function normalizeStoredZone(row) {
  if (!row) return null;
  const low = Number(row.low);
  const high = Number(row.high);
  if (!Number.isFinite(low) || !Number.isFinite(high)) return null;
  return {
    zone_fingerprint: row.zone_fingerprint || zoneFingerprint(row.type, row.timeframe || 'M5', low, high),
    type: row.type,
    low: round(low),
    high: round(high),
    score: Number(row.score || 0),
    reactions: Number(row.reactions || 0),
    successful_reactions: Number(row.successful_reactions || 0),
    failed_breaks: Number(row.failed_breaks || 0),
    max_favourable_move: Number(row.max_favourable_move || 0),
    timeframe: row.timeframe || 'M5',
    status: row.status || 'active',
    reason: sanitizeZoneReason(row.reason || ''),
    distance_from_price: row.distance_from_price != null ? round(Number(row.distance_from_price)) : null,
    freshness_score: Number(row.freshness_score || 0),
    displacement_score: Number(row.displacement_score || 0),
    mtf_alignment_score: Number(row.mtf_alignment_score || 0),
    sweep_link: !!row.sweep_link,
    historical_score: Number(row.historical_score || 0),
    performance: row.performance || {},
    created_at: row.created_at || null,
  };
}

async function fetchRecentStoredZones(type, limit = 120) {
  if (!SUPABASE_URL || !SERVICE_KEY) return [];
  const base = `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1`;
  const params = new URLSearchParams({
    select: 'id,scan_id,created_at,type,low,high,score,reactions,successful_reactions,failed_breaks,max_favourable_move,timeframe,status,reason,distance_from_price,freshness_score,displacement_score,mtf_alignment_score,historical_score,sweep_link,zone_fingerprint,performance',
    type: `eq.${type}`,
    status: 'eq.active',
    order: 'created_at.desc',
    limit: String(limit),
  });
  try {
    const res = await fetch(`${base}/xau_smart_money_zones?${params.toString()}`, {
      headers: {
        apikey: SERVICE_KEY,
        Authorization: `Bearer ${SERVICE_KEY}`,
      },
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data.map(normalizeStoredZone).filter(Boolean) : [];
  } catch (_) {
    return [];
  }
}

function rankZoneForPersistence(z, price, m5Atr) {
  const tfPower = { M5: 8, M15: 12, M30: 16, H1: 22, H4: 28 };
  const distance = zoneDistanceForPlot(z, price);
  const distancePenalty = distance >= 999999 ? 0 : (distance / Math.max(1, m5Atr)) * 2;
  const provenBoost = Math.min(20, Number(z.successful_reactions || z.reactions || 0) * 0.8);
  return Number(z.score || 0) * 1.7 + (tfPower[z.timeframe] || 8) + provenBoost - distancePenalty;
}

function sameZoneArea(a, b) {
  if (!a || !b) return false;
  if (a.zone_fingerprint && b.zone_fingerprint && a.zone_fingerprint === b.zone_fingerprint) return true;
  const ac = (Number(a.low) + Number(a.high)) / 2;
  const bc = (Number(b.low) + Number(b.high)) / 2;
  const width = Math.max(Math.abs(Number(a.high) - Number(a.low)), Math.abs(Number(b.high) - Number(b.low)), 1);
  return a.type === b.type && Math.abs(ac - bc) <= Math.max(1.5, width * 0.35);
}

async function persistBestActiveZonesUntilBroken(zones, price, data) {
  // Trader-facing rule:
  // Best active demand/supply must not blink off the dashboard just because one scan re-ranks the zone book.
  // Once a strong active zone has appeared, keep it in the live zone book until the proper break rule fires:
  // demand = two closed M5 candles below the low; supply = two closed M5 candles above the high.
  const m5Atr = Math.max(ZONE_ATR_FLOOR, atr(data.M5 || [], 14));
  const output = Array.isArray(zones) ? [...zones] : [];
  const lastClosed = Array.isArray(data.M5) ? data.M5.slice(-2).map(c => Number(c?.close)).filter(Number.isFinite) : [];

  for (const type of ['demand', 'supply']) {
    const liveCandidates = output
      .filter(z => z && z.type === type && z.status === 'active')
      .filter(z => !zoneBreakInfo(z, data.M5 || [], m5Atr, price)?.broken)
      .sort((a, b) => rankZoneForPersistence(b, price, m5Atr) - rankZoneForPersistence(a, price, m5Atr));

    const recentStored = await fetchRecentStoredZones(type, 120);
    const memoryCandidates = recentStored
      .filter(z => z && z.status === 'active')
      .filter(z => !zoneBreakInfo(z, data.M5 || [], m5Atr, price)?.broken)
      .sort((a, b) => rankZoneForPersistence(b, price, m5Atr) - rankZoneForPersistence(a, price, m5Atr));

    const memory = memoryCandidates[0] || null;
    if (!memory) continue;

    const alreadyShown = output.some(z => sameZoneArea(z, memory));
    if (alreadyShown) continue;

    const brokenText = type === 'demand'
      ? `Waiting for 2 closed M5 candles below ${round(Number(memory.low) - zoneBreakBuffer(m5Atr))} before removing this best active demand.`
      : `Waiting for 2 closed M5 candles above ${round(Number(memory.high) + zoneBreakBuffer(m5Atr))} before removing this best active supply.`;

    output.push({
      ...memory,
      status: 'active',
      score: Math.max(Number(memory.score || 0), Number(liveCandidates[0]?.score || 0), 1),
      distance_from_price: round(Math.abs(zoneDistanceForPlot(memory, price)) < 999999 ? zoneDistanceForPlot(memory, price) : Math.min(Math.abs(price - Number(memory.low)), Math.abs(price - Number(memory.high)))),
      reason: sanitizeZoneReason(memory.reason) || `${memory.timeframe || 'M5'} ${type} zone.`,
      memory_status: 'memory protected until broken',
      break_rule: brokenText,
      performance: {
        ...(memory.performance || {}),
        active_zone_memory: true,
        last_two_m5_closes: lastClosed.map(x => round(x)),
        break_rule: brokenText,
      },
      active_zone_memory: true,
    });
  }

  return mergeNearbyZones(output).sort((a, b) => b.score - a.score);
}

function zoneDistanceForPlot(zone, price) {
  if (!zone || price == null) return 999999;
  if (price >= zone.low && price <= zone.high) return 0;
  if (zone.type === 'demand') return price > zone.high ? price - zone.high : 999999;
  if (zone.type === 'supply') return price < zone.low ? zone.low - price : 999999;
  return 999999;
}

function workingZoneRank(zone, price, m5Atr = 1) {
  const tfPower = { M5: 8, M15: 12, M30: 16, H1: 20, H4: 24 };
  const distance = zoneDistanceForPlot(zone, price);
  return {
    distance,
    score: Number(zone?.score || 0),
    timeframePower: tfPower[zone?.timeframe] || 8,
    distanceAtr: distance / Math.max(0.25, Number(m5Atr || 1)),
  };
}

function pickWorkingZone(zones = [], type, price, data = {}, m5Atr = 0, lockedFallback = null) {
  const p = Number(price);
  const wanted = String(type || '').toLowerCase();
  const m5 = data.M5 || [];
  if (!Number.isFinite(p) || (wanted !== 'demand' && wanted !== 'supply')) return null;

  const clean = (Array.isArray(zones) ? zones : [])
    .filter(z => z && String(z.type || '').toLowerCase() === wanted)
    .filter(z => String(z.status || 'active').toLowerCase() === 'active')
    .filter(z => !isZoneBroken(z, p, m5Atr, m5))
    .map(z => ({ ...z, working_distance: zoneDistanceForPlot(z, p), working_source: 'live-zone-book' }))
    .filter(z => Number(z.working_distance) < 999999)
    .sort((a, b) => {
      const ar = workingZoneRank(a, p, m5Atr);
      const br = workingZoneRank(b, p, m5Atr);
      return ar.distance - br.distance || br.score - ar.score || br.timeframePower - ar.timeframePower;
    });

  // Locked plotting zones are intentionally NOT used as a fallback here.
  // They can stay visible for TradingView plotting, but they must not become the trade brain's working zone.
  return clean[0] || null;
}

function zoneAbsoluteDistance(zone, price) {
  const p = Number(price);
  const low = Number(zone?.low);
  const high = Number(zone?.high);
  if (![p, low, high].every(Number.isFinite)) return 999999;
  if (p >= low && p <= high) return 0;
  return Math.min(Math.abs(p - low), Math.abs(p - high));
}

function pickConfirmedActiveZone(zones = [], type, price, data = {}, m5Atr = 0) {
  const p = Number(price);
  const wanted = String(type || '').toLowerCase();
  const m5 = data.M5 || [];
  if (!Number.isFinite(p) || (wanted !== 'demand' && wanted !== 'supply')) return null;
  return (Array.isArray(zones) ? zones : [])
    .filter(z => z && String(z.type || '').toLowerCase() === wanted)
    .filter(z => String(z.status || 'active').toLowerCase() === 'active')
    .filter(z => !isZoneBroken(z, p, m5Atr, m5))
    .map(z => ({ ...z, working_distance: zoneAbsoluteDistance(z, p), working_source: 'confirmed-active-zone-book' }))
    .sort((a, b) => Number(a.working_distance || 999999) - Number(b.working_distance || 999999) || Number(b.score || 0) - Number(a.score || 0))[0] || null;
}

function pickClosestReactionZone(demand = null, supply = null, price = null) {
  const candidates = [demand, supply]
    .filter(Boolean)
    .map(z => ({ ...z, reaction_distance: zoneAbsoluteDistance(z, price) }))
    .filter(z => Number.isFinite(Number(z.reaction_distance)) && Number(z.reaction_distance) < 999999)
    .sort((a, b) => Number(a.reaction_distance) - Number(b.reaction_distance) || Number(b.score || 0) - Number(a.score || 0));
  return candidates[0] || null;
}

function tradeDecisionZonePayload(zone, role = 'closest confirmed reaction zone', data = {}, m5Atr = 0, price = null) {
  if (!zone) return null;
  const status = zoneDecisionStatus(zone, data.M5 || [], m5Atr, price).status;
  return {
    type: zone.type,
    low: round(Number(zone.low)),
    high: round(Number(zone.high)),
    timeframe: zone.timeframe || null,
    score: zone.score || null,
    role,
    status,
  };
}

function pickTradingZone(zones, type, price, m5Atr) {
  const tfPower = { M5: 8, M15: 12, M30: 16, H1: 20, H4: 24 };
  const candidates = zones
    .filter(z => z.type === type && z.status === 'active')
    .filter(z => !isZoneBroken(z, price, m5Atr))
    .map(z => ({ ...z, plot_distance: zoneDistanceForPlot(z, price) }))
    .filter(z => z.plot_distance < 999999)
    .sort((a, b) => {
      const aRank = Number(a.score || 0) * 1.6 + (tfPower[a.timeframe] || 8) - (a.plot_distance / Math.max(1, m5Atr)) * 4;
      const bRank = Number(b.score || 0) * 1.6 + (tfPower[b.timeframe] || 8) - (b.plot_distance / Math.max(1, m5Atr)) * 4;
      return bRank - aRank;
    });
  return candidates[0] || null;
}

function lockRowFromZone(zone, price, reason, previous = null, scanId = null) {
  const now = new Date().toISOString();
  const old = previous ? normalizeTradingZone(previous) : null;
  return {
    type: zone.type,
    symbol: SYMBOL,
    low: zone.low,
    high: zone.high,
    score: zone.score,
    timeframe: zone.timeframe,
    zone_fingerprint: zone.zone_fingerprint,
    status: zone.status || 'active',
    lock_status: 'locked',
    locked_at: old && old.zone_fingerprint === zone.zone_fingerprint ? old.locked_at : now,
    updated_at: now,
    broken_at: null,
    used_at: null,
    last_scan_id: scanId,
    selected_at_price: round(price),
    reason: zone.reason,
    lock_reason: reason,
    metadata: {
      source: 'locked-m5-trading-zone',
      source_zone_fingerprint: zone.zone_fingerprint,
      previous_zone_fingerprint: old?.zone_fingerprint || null,
      reactions: zone.reactions || 0,
      successful_reactions: zone.successful_reactions || 0,
      displacement_score: zone.displacement_score || 0,
      selected_at_price: round(price),
      rule: 'Keep this trader-facing zone until it breaks, is used, or a manual/schema reset is performed. Live zone book may still re-rank separately.',
    },
  };
}

function brokenLockRow(row, price, m5Atr) {
  const old = normalizeTradingZone(row);
  const now = new Date().toISOString();
  return {
    ...row,
    status: 'broken / invalidated',
    lock_status: 'broken',
    updated_at: now,
    broken_at: row.broken_at || now,
    selected_at_price: round(price),
    lock_reason: `${old.type === 'demand' ? 'Demand' : 'Supply'} lock broken by price closing beyond the zone with buffer. Waiting for a fresh ${old.type} lock.`,
    metadata: { ...(row.metadata || {}), broken_at_price: round(price), break_buffer: round(zoneBreakBuffer(m5Atr)) },
  };
}

async function resolveLockedTradingZones({ zones, price, data, scanId = null }) {
  const m5Atr = Math.max(1, atr(data.M5 || [], 14));
  const desired = {
    demand: pickTradingZone(zones, 'demand', price, m5Atr),
    supply: pickTradingZone(zones, 'supply', price, m5Atr),
  };

  let existing = [];
  let tableAvailable = true;
  try {
    const { data: rows, error } = await supabase
      .from('xau_smart_money_trading_zones')
      .select('*')
      .in('type', ['demand', 'supply']);
    if (error) throw new Error(error.message || 'Trading zones table unavailable');
    existing = rows || [];
  } catch (e) {
    tableAvailable = false;
  }

  const byType = new Map(existing.map(r => [r.type, r]));
  const output = [];
  const upserts = [];
  const now = new Date().toISOString();

  for (const type of ['demand', 'supply']) {
    const current = byType.get(type) || null;
    const currentNorm = normalizeTradingZone(current);
    const wanted = desired[type];

    if (!currentNorm && wanted) {
      const row = lockRowFromZone(wanted, price, `Initial ${type} trading zone locked for plotting.`, null, scanId);
      output.push(normalizeTradingZone(row));
      upserts.push(row);
      continue;
    }

    const currentAlreadyBroken = currentNorm && (String(currentNorm.status || '').includes('broken') || String(currentNorm.lock_status || '').includes('broken'));
    const currentBreakInfo = currentNorm ? zoneBreakInfo(currentNorm, data.M5 || [], m5Atr, price) : null;
    if (currentNorm && (currentAlreadyBroken || currentBreakInfo?.broken)) {
      if (wanted) {
        const row = lockRowFromZone(wanted, price, `${type} trading zone replaced because the previous lock was broken.`, current, scanId);
        output.push(normalizeTradingZone(row));
        upserts.push(row);
      } else {
        const row = brokenLockRow(current, price, m5Atr);
        row.metadata = { ...(row.metadata || {}), break_info: currentBreakInfo };
        output.push(normalizeTradingZone(row));
        upserts.push(row);
      }
      continue;
    }

    if (currentNorm) {
      const row = { ...current, updated_at: now, last_scan_id: scanId, selected_at_price: round(price) };
      output.push(normalizeTradingZone(row));
      upserts.push(row);
      continue;
    }

    if (wanted) {
      const row = lockRowFromZone(wanted, price, `New ${type} trading zone locked for plotting.`, null, scanId);
      output.push(normalizeTradingZone(row));
      upserts.push(row);
    }
  }

  if (tableAvailable && upserts.length) {
    await supabase.from('xau_smart_money_trading_zones').upsert(upserts, { onConflict: 'type' });
  }

  return {
    zones: output,
    demand: output.find(z => z.type === 'demand') || null,
    supply: output.find(z => z.type === 'supply') || null,
    table_available: tableAvailable,
    rule: 'Trader-facing M5 zones stay locked until broken/invalidated. Best active demand/supply are kept visible until broken by 2 closed M5 candles; other zones can still re-rank below.',
  };
}

function previousDayFromH1(h1) {
  const lastTime = latest(h1)?.time;
  if (!lastTime) return { high: null, low: null };
  const d = new Date(lastTime.includes('T') ? lastTime : `${lastTime}Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  const key = d.toISOString().slice(0, 10);
  const prev = h1.filter(c => c.time.startsWith(key));
  if (!prev.length) return { high: null, low: null };
  return { high: round(Math.max(...prev.map(c => c.high))), low: round(Math.min(...prev.map(c => c.low))) };
}

function chooseTargets(price, zones, analyses, mtf, options = {}) {
  const minRoom = Math.max(0, Number(options.minRoom || 0));
  const decorate = (x, side) => {
    const p = Number(x.price);
    const distance = Number.isFinite(p) && price != null ? Math.abs(p - price) : null;
    return {
      ...x,
      side,
      price: round(p),
      distance: round(distance),
      tradable_room: distance != null ? distance >= minRoom : false,
      target_room_required: round(minRoom),
    };
  };

  const allBuy = analyses
    .map(a => a.liquidity?.buySide ? { ...a.liquidity.buySide, timeframe: a.timeframe, objective: `${a.timeframe} buy-side liquidity`, source: 'liquidity' } : null)
    .filter(Boolean);
  const allSell = analyses
    .map(a => a.liquidity?.sellSide ? { ...a.liquidity.sellSide, timeframe: a.timeframe, objective: `${a.timeframe} sell-side liquidity`, source: 'liquidity' } : null)
    .filter(Boolean);

  const supplyAbove = zones
    .filter(z => z && z.type === 'supply' && Number(z.low) > price && z.status === 'active')
    .map(z => ({ price: Number(z.low), touches: z.reactions, objective: `${z.timeframe || 'locked'} supply`, source: 'zone', score: z.score, zone_fingerprint: z.zone_fingerprint }));
  const demandBelow = zones
    .filter(z => z && z.type === 'demand' && Number(z.high) < price && z.status === 'active')
    .map(z => ({ price: Number(z.high), touches: z.reactions, objective: `${z.timeframe || 'locked'} demand`, source: 'zone', score: z.score, zone_fingerprint: z.zone_fingerprint }));

  const byDistance = (a, b) => Math.abs(Number(a.price) - price) - Math.abs(Number(b.price) - price);
  const buyTargets = [...allBuy, ...supplyAbove].filter(x => Number(x.price) > price).sort(byDistance).map(x => decorate(x, 'upside'));
  const sellTargets = [...allSell, ...demandBelow].filter(x => Number(x.price) < price).sort(byDistance).map(x => decorate(x, 'downside'));

  const chooseTradable = (list) => {
    // Important trader fix: do not let a tiny nearby micro-liquidity pool become the full trade target.
    // First choose the nearest target with enough room; only fall back to the nearest target when no tradable target exists.
    const tradable = list.find(x => Number(x.distance) >= minRoom);
    return tradable || list[0] || null;
  };

  const bias = String(mtf.bias || '').toLowerCase();
  const directionalList = bias === 'bullish' ? buyTargets : bias === 'bearish' ? sellTargets : [];

  // Important fix: in a clear bullish/bearish bias, never promote the opposite-side
  // liquidity pool as the main Smart Money Target. That confused the dashboard by
  // showing buy-side liquidity while still saying "bearish downside objective".
  let primary = directionalList.length ? chooseTradable(directionalList) : null;
  if (!primary && bias !== 'bullish' && bias !== 'bearish') {
    const neutralNearest = [buyTargets[0], sellTargets[0]].filter(Boolean).sort((a, b) => Number(a.distance) - Number(b.distance));
    const neutralTradable = [...buyTargets, ...sellTargets].filter(x => Number(x.distance) >= minRoom).sort((a, b) => Number(a.distance) - Number(b.distance));
    primary = neutralTradable[0] || neutralNearest[0] || null;
  }

  const nearestInDirection = directionalList[0] || null;
  const oppositeReference = bias === 'bearish' ? (buyTargets[0] || null) : bias === 'bullish' ? (sellTargets[0] || null) : null;
  const reason = primary
    ? primary.side === 'upside'
      ? primary.tradable_room
        ? 'Bullish objective: using the nearest upside liquidity with enough tradable room.'
        : 'Bullish objective found, but the upside target is very close.'
      : primary.side === 'downside'
        ? primary.tradable_room
          ? 'Bearish objective: using the nearest downside liquidity with enough tradable room.'
          : 'Bearish objective found, but the downside target is very close.'
        : primary.tradable_room
          ? 'Mixed bias: using the nearest liquidity objective with enough tradable room.'
          : 'Mixed bias: nearest liquidity objective is very close.'
    : bias === 'bearish'
      ? 'Bearish bias, but no downside Smart Money Target is available on this scan. Do not use upside liquidity as a sell target. Wait for a retest or a fresh sell-side objective.'
      : bias === 'bullish'
        ? 'Bullish bias, but no upside Smart Money Target is available on this scan. Do not use downside liquidity as a buy target. Wait for a retest or a fresh buy-side objective.'
        : null;

  return {
    primary: primary ? { ...primary, reason, target_mode: primary.tradable_room ? 'tradable target' : 'nearest target only / too close' } : null,
    nearest_directional: nearestInDirection,
    nearest_opposite: oppositeReference,
    no_primary_reason: primary ? null : reason,
    nearest_upside: buyTargets[0] || null,
    nearest_downside: sellTargets[0] || null,
    target_room_required: round(minRoom),
    upside: buyTargets.slice(0, 5),
    downside: sellTargets.slice(0, 5),
  };
}


function pickRelevantSweep(analyses, direction) {
  const wanted = direction === 'buy' ? 'bullish' : 'bearish';
  const priority = ['M5', 'M15', 'M30', 'H1', 'H4'];
  for (const tf of priority) {
    const sweep = analyses.find(a => a.timeframe === tf)?.sweep;
    if (sweep?.direction === wanted) return { ...sweep, execution_relevance: tf === 'M5' ? 'primary M5 sweep' : `${tf} context sweep` };
  }
  return null;
}

function directionFromBias(bias) {
  if (bias === 'bullish') return 'buy';
  if (bias === 'bearish') return 'sell';
  return 'wait';
}


function copilotCommandFromExecution(verdict, direction, status, action, reason) {
  const text = `${verdict || ''} ${action || ''} ${reason || ''}`.toLowerCase();
  const dir = String(direction || '').toLowerCase();
  const st = String(status || '').toLowerCase();
  if (st === 'ready' && dir === 'sell') return 'SELL NOW';
  if (st === 'ready' && dir === 'buy') return 'BUY NOW';
  if (text.includes('do not chase') || text.includes('target too close')) return 'DO NOT CHASE';
  if (st === 'setup building' && dir === 'sell') return 'SELL SETUP FORMING';
  if (st === 'setup building' && dir === 'buy') return 'BUY SETUP FORMING';
  if (text.includes('retest watch') || text.includes('break watch') || text.includes('watch supply break') || text.includes('watch demand break')) return 'GET READY';
  if (st === 'watch' && (dir === 'sell' || dir === 'buy')) return 'GET READY';
  if (dir === 'sell' && text.includes('forming')) return 'SELL SETUP FORMING';
  if (dir === 'buy' && text.includes('forming')) return 'BUY SETUP FORMING';
  return 'WAIT';
}

function copilotModeFromCommand(command) {
  const cmd = String(command || '').toUpperCase();
  if (cmd === 'SELL NOW') return 'sell_now';
  if (cmd === 'BUY NOW') return 'buy_now';
  if (cmd.includes('FORMING')) return 'forming';
  if (cmd === 'GET READY') return 'ready_watch';
  if (cmd === 'DO NOT CHASE') return 'no_chase';
  return 'wait';
}

function candleTimeMs(candle = null) {
  const raw = candle?.candle_close_time || candle?.time || null;
  if (!raw) return null;
  const d = new Date(String(raw).includes('T') ? raw : `${raw}Z`);
  const ms = d.getTime();
  return Number.isFinite(ms) ? ms : null;
}

function marketDataStatus(data = {}) {
  const lastM5 = latest(data.M5 || []);
  const lastMs = candleTimeMs(lastM5);
  const now = Date.now();
  const day = new Date(now).getUTCDay();
  const hour = new Date(now).getUTCHours();
  const weekendClosed = day === 6 || (day === 0 && hour < 22) || (day === 5 && hour >= 22);
  const ageMinutes = lastMs ? (now - lastMs) / 60000 : Infinity;
  if (weekendClosed) {
    return { status: 'CLOSED', fresh: false, reason: 'Market closed or live price data stale.', last_m5_close: lastM5?.candle_close_time || lastM5?.time || null, age_minutes: round(ageMinutes, 1) };
  }
  if (!lastM5 || !Number.isFinite(ageMinutes) || ageMinutes > 20) {
    return { status: 'STALE', fresh: false, reason: 'Market closed or live price data stale.', last_m5_close: lastM5?.candle_close_time || lastM5?.time || null, age_minutes: round(ageMinutes, 1) };
  }
  return { status: 'OPEN', fresh: true, reason: 'M5 data is fresh.', last_m5_close: lastM5?.candle_close_time || lastM5?.time || null, age_minutes: round(ageMinutes, 1) };
}

function activeBosCount(cs = [], direction = 'bullish') {
  const clean = (cs || []).filter(c => [c.high, c.low, c.close].every(Number.isFinite));
  if (clean.length < 12) return { count: 0, state: 'no structure', warning: null };
  const { highs, lows } = swings(clean, 3);
  const recent = clean.slice(-36);
  const points = direction === 'bullish' ? highs : lows;
  const recentBreaks = [];
  for (const point of points.slice(-12)) {
    const after = recent.filter(c => candleTimeMs(c) >= candleTimeMs(point));
    const broken = after.some(c => direction === 'bullish' ? Number(c.close) > Number(point.price) : Number(c.close) < Number(point.price));
    if (broken) recentBreaks.push(point);
  }
  const count = recentBreaks.length;
  const state = count >= 3 ? 'extended structure' : count === 2 ? 'confirmed structure' : count === 1 ? 'early structure' : 'no active BOS';
  const warning = count >= 3 ? 'Trend extended. Do not chase; only trade after retrace into the correct zone and M5 rejection close.' : null;
  return { count, state, warning };
}

function zoneDecisionStatus(zone, m5Candles = [], m5Atr = 0, price = null) {
  if (!zone) return { status: 'none', failed: false };
  const breakInfo = zoneBreakInfo(zone, m5Candles, m5Atr, price);
  if (breakInfo.broken) return { status: 'failed', failed: true, break_info: breakInfo };
  const p = Number(price);
  const low = Number(zone.low);
  const high = Number(zone.high);
  const last = latest(m5Candles || []);
  const touchedByLast = last && Number(last.low) <= high && Number(last.high) >= low;
  if (Number.isFinite(p) && p >= low && p <= high) return { status: touchedByLast ? 'touched' : 'fresh', failed: false, break_info: breakInfo };
  if (touchedByLast) return { status: 'pierced', failed: false, break_info: breakInfo };
  return { status: 'fresh', failed: false, break_info: breakInfo };
}

function m5RejectionFromZone({ zone, direction, data, m5Atr }) {
  const last = latest(data.M5 || []);
  if (!zone || !last) return { confirmed: false, extended: false, reason: 'No closed M5 rejection candle available.' };
  const open = Number(last.open);
  const close = Number(last.close);
  const high = Number(last.high);
  const low = Number(last.low);
  const zLow = Number(zone.low);
  const zHigh = Number(zone.high);
  if (![open, close, high, low, zLow, zHigh].every(Number.isFinite)) return { confirmed: false, extended: false, reason: 'M5 candle or zone data is incomplete.' };
  const range = Math.max(0.01, high - low);
  const body = Math.abs(close - open);
  const bodyShare = body / range;
  const zoneWidth = Math.max(0.01, zHigh - zLow);
  const breakBuffer = zoneBreakBuffer(m5Atr);
  const extended = range > Math.max(m5Atr * 2.2, zoneWidth * 2.4);

  if (direction === 'BUY') {
    const touchedDemand = low <= zHigh && high >= zLow;
    const failedDemand = close < zLow - breakBuffer;
    const buyersSteppedIn = close > open || close >= zLow + zoneWidth * 0.35;
    const closedBackInOrAbove = close >= zLow;
    const confirmed = touchedDemand && !failedDemand && buyersSteppedIn && closedBackInOrAbove && bodyShare >= 0.22;
    return { confirmed, extended: confirmed && extended, reason: confirmed ? 'M5 bullish rejection closed from demand.' : 'Demand touched, waiting for M5 bullish rejection close.', candle: { low: round(low), high: round(high), close: round(close), time: last.candle_close_time || last.time || null } };
  }

  const touchedSupply = high >= zLow && low <= zHigh;
  const failedSupply = close > zHigh + breakBuffer;
  const sellersSteppedIn = close < open || close <= zHigh - zoneWidth * 0.35;
  const closedBackInOrBelow = close <= zHigh;
  const confirmed = touchedSupply && !failedSupply && sellersSteppedIn && closedBackInOrBelow && bodyShare >= 0.22;
  return { confirmed, extended: confirmed && extended, reason: confirmed ? 'M5 bearish rejection closed from supply.' : 'Supply touched, waiting for M5 bearish rejection close.', candle: { low: round(low), high: round(high), close: round(close), time: last.candle_close_time || last.time || null } };
}

function buildTradeOrderDecision({ mtf, analyses, price, targets, zones, tradingZones = null, executionSetup = {}, fibRead = null, data = {} }) {
  const p = Number(price);
  const activeBias = String(mtf?.bias || '').toLowerCase();
  const byTf = Object.fromEntries((analyses || []).map(a => [a.timeframe, a]));
  const m5 = byTf.M5 || {};
  const structure = m5.structure || {};
  const activeStructure = structure.structure_read || structure.event || structure.structure || 'unknown';
  const event = String(structure.event || '').toLowerCase();
  const m5Atr = Math.max(0.25, atr(data.M5 || [], 14));
  const breakBuffer = zoneBreakBuffer(m5Atr);
  const zoneBuffer = Math.max(ZONE_BUFFER_FLOOR, m5Atr * 0.35);
  const target = targets?.primary || null;
  const takeProfit = target?.price != null ? round(Number(target.price)) : null;
  const market = marketDataStatus(data);
  const direction = activeBias === 'bullish' ? 'BUY' : activeBias === 'bearish' ? 'SELL' : 'NONE';
  const structureDirection = String(structure.bos_direction || structure.event_direction || structure.structure || '').toLowerCase();
  const expectedDirection = activeBias === 'bullish' ? 'buy' : activeBias === 'bearish' ? 'sell' : 'none';
  const bos = activeBias === 'bullish' || activeBias === 'bearish' ? activeBosCount(data.M5 || [], activeBias) : { count: 0, state: 'no structure', warning: null };
  const activeStructureSide = activeBias === 'bullish' ? 'bullish' : activeBias === 'bearish' ? 'bearish' : 'unclear';

  const base = {
    orderType: 'NO TRADE',
    direction: 'NONE',
    entry: null,
    stopLoss: null,
    takeProfit: null,
    status: 'NO TRADE',
    reason: 'No valid market execution setup.',
    activeBias: activeBias || 'neutral',
    activeStructure,
    activeZoneUsed: null,
    invalidationReason: null,
    marketStatus: market.status,
    currentState: 'no valid setup',
    trigger: activeBias === 'bullish' ? 'M5 bullish rejection close' : activeBias === 'bearish' ? 'M5 bearish rejection close' : 'Clear bias and M5 rejection close',
    bosCount: bos.count,
    bosState: bos.state,
    warning: bos.warning,
    fibConfluence: fibRead?.reads?.M5?.nearest ? fibRead.reads.M5.nearest.label || fibRead.reads.M5.hint || null : null,
  };

  const wait = (reason, extra = {}) => ({
    ...base,
    orderType: 'WAIT',
    direction,
    status: 'WAIT CONFIRMATION',
    reason,
    invalidationReason: null,
    ...extra,
  });

  const noTrade = (reason, extra = {}) => ({
    ...base,
    orderType: 'NO TRADE',
    direction: 'NONE',
    status: 'NO TRADE',
    reason,
    invalidationReason: reason,
    ...extra,
  });

  if (!market.fresh) return noTrade('Market closed or live M5 price data stale.', {
    marketStatus: market.status,
    marketData: market,
    activeBias: 'neutral',
    activeStructure: 'Ignored - market closed/stale data.',
    activeZoneUsed: null,
    currentState: 'no valid setup',
    trigger: 'Market must reopen and fresh M5 candle data must resume.',
    bosCount: 0,
    bosState: 'ignored while market closed',
    warning: null,
  });
  if (!Number.isFinite(p)) return noTrade('No valid decision price is available.');
  if (activeBias !== 'bullish' && activeBias !== 'bearish') {
    return noTrade('Bias is neutral or mixed. Bias must be clear before any market execution decision.');
  }

  const lockedDemand = tradingZones?.demand && tradingZones.demand.status === 'active' ? tradingZones.demand : null;
  const lockedSupply = tradingZones?.supply && tradingZones.supply.status === 'active' ? tradingZones.supply : null;
  // Single source of truth: closest confirmed active demand/supply from the live Zone Book.
  // These are the same visible zones the user copies into TradingView. They are not cleared mid-scan.
  // Locked plotting zones are display-only and never become the trade brain fallback.
  const bestDemand = pickConfirmedActiveZone(zones, 'demand', p, data, m5Atr);
  const bestSupply = pickConfirmedActiveZone(zones, 'supply', p, data, m5Atr);
  const closestReaction = pickClosestReactionZone(bestDemand, bestSupply, p);
  const relevantZone = activeBias === 'bullish' ? bestDemand : bestSupply;
  const zoneType = activeBias === 'bullish' ? 'demand' : 'supply';
  const m5Direction = directionFromBias(m5.bias);
  const fibM5 = fibRead?.reads?.M5 || null;
  const fibExpected = String(fibM5?.expected_direction || '').toLowerCase();
  const fibSupportsBias = !fibM5 || fibExpected === expectedDirection || fibM5.status === 'waiting';
  const structureOk = String(activeStructure || '').toLowerCase().includes(activeStructureSide)
    || event.includes(`${activeStructureSide} bos`)
    || structureDirection.includes(activeStructureSide);

  if (closestReaction) {
    const closestType = String(closestReaction.type || '').toLowerCase();
    const closestPayload = tradeDecisionZonePayload(closestReaction, 'closest confirmed reaction zone', data, m5Atr, p);
    if (activeBias === 'bearish' && closestType === 'demand') {
      return wait('Closest confirmed zone is DEMAND. Bearish bias means no buy; watch demand hold/fail first. Two closed M5 candles below demand turns it into a broken-demand retest sell watch.', {
        activeZoneUsed: closestPayload,
        currentState: 'closest demand reaction watch',
        trigger: 'Demand reaction, demand failure, or underside retest after confirmed break.',
      });
    }
    if (activeBias === 'bullish' && closestType === 'supply') {
      return wait('Closest confirmed zone is SUPPLY. Bullish bias means no sell; watch supply hold/fail first. Two closed M5 candles above supply turns it into a broken-supply retest buy watch.', {
        activeZoneUsed: closestPayload,
        currentState: 'closest supply reaction watch',
        trigger: 'Supply reaction, supply failure, or top-side retest after confirmed break.',
      });
    }
  }

  if (!relevantZone) {
    return noTrade(`No active ${zoneType} zone is available for the ${direction} market setup.`, {
      activeZoneUsed: closestReaction ? tradeDecisionZonePayload(closestReaction, 'closest confirmed reaction zone', data, m5Atr, p) : null,
    });
  }

  const zLow = Number(relevantZone.low);
  const zHigh = Number(relevantZone.high);
  const inZone = p >= zLow && p <= zHigh;
  const nearZone = activeBias === 'bullish'
    ? p > zHigh && (p - zHigh) <= zoneBuffer
    : p < zLow && (zLow - p) <= zoneBuffer;
  const touchedOrPierced = activeBias === 'bullish'
    ? p <= zHigh + zoneBuffer && p >= zLow - breakBuffer
    : p >= zLow - zoneBuffer && p <= zHigh + breakBuffer;
  const movedPastZone = activeBias === 'bullish' ? p < zLow : p > zHigh;
  const zoneState = zoneDecisionStatus(relevantZone, data.M5 || [], m5Atr, p);
  const zoneUsed = relevantZone ? {
    type: relevantZone.type,
    low: round(Number(relevantZone.low)),
    high: round(Number(relevantZone.high)),
    timeframe: relevantZone.timeframe || null,
    score: relevantZone.score || null,
    role: `${zoneType} market-execution zone`,
    status: zoneState.status,
  } : null;
  const rejection = m5RejectionFromZone({ zone: relevantZone, direction, data, m5Atr });

  if (!fibSupportsBias) {
    return noTrade('Fib read does not support the active bias direction.', { activeZoneUsed: zoneUsed });
  }

  if (!structureOk) {
    return wait(`${activeBias.toUpperCase()} bias active, but M5 structure has not confirmed in the bias direction yet.`, {
      activeZoneUsed: zoneUsed,
      currentState: 'waiting for structure confirmation',
    });
  }

  if (zoneState.failed || movedPastZone) {
    return noTrade(`The active ${zoneType} zone has failed or price closed beyond it. Failed zones are not used for entries.`, {
      activeZoneUsed: zoneUsed,
      currentState: 'no valid setup',
    });
  }

  if (!touchedOrPierced && !inZone && !nearZone) {
    return wait(activeBias === 'bullish'
      ? 'Bullish setup only. Waiting for price to pull back into valid demand and close M5 bullish rejection.'
      : 'Bearish setup only. Waiting for price to retrace into valid supply and close M5 bearish rejection.', {
        activeZoneUsed: zoneUsed,
        currentState: activeBias === 'bullish' ? 'waiting for pullback' : 'waiting for retrace',
      });
  }

  if (!rejection.confirmed || m5Direction !== expectedDirection) {
    return wait(activeBias === 'bullish'
      ? 'Demand touched. Waiting for M5 bullish rejection close.'
      : 'Supply touched. Waiting for M5 bearish rejection close.', {
        activeZoneUsed: zoneUsed,
        currentState: 'zone touched, waiting for rejection',
        rejection,
      });
  }

  if (rejection.extended) {
    return wait('Rejection confirmed but candle is extended. Wait for cleaner entry.', {
      activeZoneUsed: zoneUsed,
      currentState: 'rejection confirmed but extended',
      rejection,
    });
  }

  const stopLoss = activeBias === 'bullish'
    ? round(Math.min(Number(rejection.candle?.low ?? zLow), zLow) - breakBuffer)
    : round(Math.max(Number(rejection.candle?.high ?? zHigh), zHigh) + breakBuffer);
  const fallbackRisk = Math.abs(p - stopLoss);
  const directionalTakeProfit = takeProfit != null
    && ((activeBias === 'bullish' && takeProfit > p) || (activeBias === 'bearish' && takeProfit < p))
    ? takeProfit
    : activeBias === 'bullish' ? round(p + fallbackRisk) : round(p - fallbackRisk);
  const reward = Math.abs(directionalTakeProfit - p);
  if (!Number.isFinite(fallbackRisk) || fallbackRisk <= 0 || reward < fallbackRisk) {
    return noTrade('Take-profit room is not sensible against stop-loss risk. Need nearest target or at least 1:1.', {
      activeZoneUsed: zoneUsed,
      currentState: 'no valid setup',
      rejection,
    });
  }

  return {
      ...base,
      orderType: activeBias === 'bullish' ? 'BUY MARKET' : 'SELL MARKET',
      direction,
      entry: round(p),
      stopLoss,
      takeProfit: directionalTakeProfit,
      status: 'PLACE NOW',
      reason: activeBias === 'bullish'
        ? 'BUY MARKET: bullish bias, bullish structure/BOS, valid demand touch, and closed M5 bullish rejection are aligned.'
        : 'SELL MARKET: bearish bias, bearish structure/BOS, valid supply touch, and closed M5 bearish rejection are aligned.',
      activeBias,
      activeStructure,
      activeZoneUsed: zoneUsed,
      currentState: 'rejection confirmed',
      trigger: activeBias === 'bullish' ? 'M5 bullish rejection close' : 'M5 bearish rejection close',
      rejection,
      invalidationReason: null,
    };
}

function buildM5ExecutionSetup({ analyses, mtf, price, targets, zones, data, tradingZones = null }) {
  const byTf = Object.fromEntries(analyses.map(a => [a.timeframe, a]));
  const m5 = byTf.M5 || {};
  const m15 = byTf.M15 || {};
  const m30 = byTf.M30 || {};
  const h1 = byTf.H1 || {};
  const h4 = byTf.H4 || {};
  const m5Atr = Math.max(0.25, atr(data.M5 || [], 14));
  const minTargetRoom = Math.max(MIN_TARGET_ROOM_FLOOR, m5Atr * 0.7);
  const lockedDemand = tradingZones?.demand && tradingZones.demand.status === 'active' ? tradingZones.demand : null;
  const lockedSupply = tradingZones?.supply && tradingZones.supply.status === 'active' ? tradingZones.supply : null;
  // Single source of truth for the trader-facing read. Use closest confirmed active Zone Book zones.
  // These stay visible until proven broken by the 2 closed M5 candle rule.
  const bestDemand = pickConfirmedActiveZone(zones, 'demand', price, data, m5Atr);
  const bestSupply = pickConfirmedActiveZone(zones, 'supply', price, data, m5Atr);

  const zoneBuffer = Math.max(ZONE_BUFFER_FLOOR, m5Atr * 0.35);
  const breakBuffer = zoneBreakBuffer(m5Atr);
  const demandBreakInfo = bestDemand ? zoneBreakInfo(bestDemand, data.M5 || [], m5Atr, price) : null;
  const supplyBreakInfo = bestSupply ? zoneBreakInfo(bestSupply, data.M5 || [], m5Atr, price) : null;
  const inDemand = bestDemand && price >= bestDemand.low && price <= bestDemand.high;
  const nearDemand = bestDemand && price > bestDemand.high && (price - bestDemand.high) <= zoneBuffer;
  const belowDemand = bestDemand && price < bestDemand.low;
  const demandBroken = !!demandBreakInfo?.broken;
  const inSupply = bestSupply && price >= bestSupply.low && price <= bestSupply.high;
  const nearSupply = bestSupply && price < bestSupply.low && (bestSupply.low - price) <= zoneBuffer;
  const aboveSupply = bestSupply && price > bestSupply.high;
  const supplyBroken = !!supplyBreakInfo?.broken;

  const zonePosition = (() => {
    if (inDemand) return { name: 'demand', side: 'buy-zone', relation: 'inside', zone: bestDemand, distance: 0 };
    if (nearDemand) return { name: 'demand', side: 'buy-zone', relation: 'near above', zone: bestDemand, distance: round(price - bestDemand.high) };
    if (demandBroken) return { name: 'demand', side: 'buy-zone', relation: 'broken below', zone: bestDemand, distance: round(bestDemand.low - price) };
    if (belowDemand) return { name: 'demand', side: 'buy-zone', relation: 'below', zone: bestDemand, distance: round(bestDemand.low - price) };
    if (inSupply) return { name: 'supply', side: 'sell-zone', relation: 'inside', zone: bestSupply, distance: 0 };
    if (nearSupply) return { name: 'supply', side: 'sell-zone', relation: 'near below', zone: bestSupply, distance: round(bestSupply.low - price) };
    if (supplyBroken) return { name: 'supply', side: 'sell-zone', relation: 'broken above', zone: bestSupply, distance: round(price - bestSupply.high) };
    if (aboveSupply) return { name: 'supply', side: 'sell-zone', relation: 'above', zone: bestSupply, distance: round(price - bestSupply.high) };

    const dDist = bestDemand ? zoneDistanceForPlot(bestDemand, price) : 999999;
    const sDist = bestSupply ? zoneDistanceForPlot(bestSupply, price) : 999999;
    if (dDist < sDist) return { name: 'demand', side: 'buy-zone', relation: 'closest below', zone: bestDemand, distance: round(dDist) };
    if (sDist < 999999) return { name: 'supply', side: 'sell-zone', relation: 'closest above', zone: bestSupply, distance: round(sDist) };
    return { name: 'none', side: 'none', relation: 'between zones', zone: null, distance: null };
  })();

  const buyContextScore = (m15.bias === 'bullish' ? 2 : 0) + (m30.bias === 'bullish' ? 1 : 0) + (h1.bias === 'bullish' ? 2 : 0) + (h4.bias === 'bullish' ? 2 : 0);
  const sellContextScore = (m15.bias === 'bearish' ? 2 : 0) + (m30.bias === 'bearish' ? 1 : 0) + (h1.bias === 'bearish' ? 2 : 0) + (h4.bias === 'bearish' ? 2 : 0);
  const m5Direction = directionFromBias(m5.bias);
  const target = targets.primary || null;
  const targetDistance = target && Number.isFinite(Number(target.price)) ? Math.abs(Number(target.price) - price) : null;
  const targetAbove = target && target.price > price;
  const targetBelow = target && target.price < price;
  const bearishControl = mtf.bias === 'bearish' || mtf.bearPct >= 65 || sellContextScore >= 4;
  const bullishControl = mtf.bias === 'bullish' || mtf.bullPct >= 65 || buyContextScore >= 4;

  const priceLocationText = inDemand ? 'inside demand'
    : nearDemand ? 'near demand'
      : demandBroken ? 'demand broken below'
        : belowDemand ? 'below demand'
          : inSupply ? 'inside supply'
            : nearSupply ? 'near supply'
              : supplyBroken ? 'supply broken above'
                : aboveSupply ? 'above supply'
                  : 'between zones';

  const make = (verdict, direction, status, action, reason, extra = {}) => {
    const copilotCommand = copilotCommandFromExecution(verdict, direction, status, action, reason);
    return ({
    verdict,
    direction,
    status,
    action,
    reason,
    copilot_command: copilotCommand,
    copilot_mode: copilotModeFromCommand(copilotCommand),
    copilot_instruction: action,
    entry_timeframe: 'M5 closed candle',
    target_room_required: round(minTargetRoom),
    target_distance: round(targetDistance),
    target_has_room: targetDistance != null ? targetDistance >= minTargetRoom : false,
    price_location: priceLocationText,
    nearest_zone_focus: zonePosition.zone ? {
      type: zonePosition.zone.type,
      low: zonePosition.zone.low,
      high: zonePosition.zone.high,
      timeframe: zonePosition.zone.timeframe,
      score: zonePosition.zone.score,
      relation: zonePosition.relation,
      distance: zonePosition.distance,
      locked: zonePosition.zone.type === 'demand' ? !!lockedDemand : !!lockedSupply,
    } : null,
    best_demand: bestDemand ? { low: bestDemand.low, high: bestDemand.high, score: bestDemand.score, timeframe: bestDemand.timeframe, locked: !!lockedDemand } : null,
    best_supply: bestSupply ? { low: bestSupply.low, high: bestSupply.high, score: bestSupply.score, timeframe: bestSupply.timeframe, locked: !!lockedSupply } : null,
    context: {
      M5: m5.bias || 'neutral',
      M15: m15.bias || 'neutral',
      M30: m30.bias || 'neutral',
      H1: h1.bias || 'neutral',
      H4: h4.bias || 'neutral',
      buyContextScore,
      sellContextScore,
      mtfBias: mtf.bias,
      bullPct: mtf.bullPct,
      bearPct: mtf.bearPct,
    },
    zone_break_rule: 'A locked demand/supply zone is only broken after 2 consecutive closed M5 candles beyond the boundary + buffer.',
    demand_break_info: demandBreakInfo,
    supply_break_info: supplyBreakInfo,
    ...extra,
  });
  };

  // Nearest-zone awareness layer: the verdict should speak to the zone price is dealing with now,
  // not always tell the trader to wait for the ideal opposite-side pullback.
  if (bearishControl && (inDemand || nearDemand)) {
    return make(
      'BEARISH / DEMAND BREAK WATCH',
      'sell',
      'watch',
      'Do not buy this demand blindly. Watch for an M5 close below demand. If demand breaks, wait for the retest and look for sell continuation.',
      'Bearish control is strong and price is at/near demand, so the immediate trader question is whether the buy zone fails.',
      { watched_zone: bestDemand, required_break: bestDemand ? round(Number(bestDemand.low) - breakBuffer) : null, next_step: 'M5 close below demand, then retest from underneath' },
    );
  }

  if (bearishControl && demandBroken) {
    return make(
      'SELL RETEST WATCH / DEMAND BROKEN',
      'sell',
      'watch',
      'Demand has broken on the M5 decision price. Do not chase the first drop. Wait for price to retest the old demand zone from underneath and reject.',
      'Bearish control is active and the locked/nearest demand zone has failed, so old demand can become supply on a retest.',
      { watched_zone: bestDemand, retest_zone: bestDemand, next_step: 'Retest broken demand, then M5 bearish rejection' },
    );
  }

  if (bullishControl && (inSupply || nearSupply)) {
    return make(
      'BULLISH / SUPPLY BREAK WATCH',
      'buy',
      'watch',
      'Do not sell this supply blindly. Watch for an M5 close above supply. If supply breaks, wait for the retest and look for buy continuation.',
      'Bullish control is strong and price is at/near supply, so the immediate trader question is whether the sell zone fails.',
      { watched_zone: bestSupply, required_break: bestSupply ? round(Number(bestSupply.high) + breakBuffer) : null, next_step: 'M5 close above supply, then retest from above' },
    );
  }

  if (bullishControl && supplyBroken) {
    return make(
      'BUY RETEST WATCH / SUPPLY BROKEN',
      'buy',
      'watch',
      'Supply has broken on the M5 decision price. Do not chase the first push. Wait for price to retest the old supply zone from above and hold.',
      'Bullish control is active and the locked/nearest supply zone has failed, so old supply can become demand on a retest.',
      { watched_zone: bestSupply, retest_zone: bestSupply, next_step: 'Retest broken supply, then M5 bullish reaction' },
    );
  }

  if (bearishControl && belowDemand && !demandBroken) {
    return make(
      'BEARISH / WAIT SECOND M5 CLOSE',
      'sell',
      'watch',
      'Demand has been pierced, but one close is not enough. Wait for a second consecutive M5 close below demand, then look for the retest from underneath.',
      'Bulletproof zone rule: demand is not treated as broken until 2 closed M5 candles confirm below the zone.',
      { watched_zone: bestDemand, break_info: demandBreakInfo, required_break: bestDemand ? round(Number(bestDemand.low) - breakBuffer) : null, next_step: 'Second closed M5 candle below demand, then retest' },
    );
  }

  if (bullishControl && aboveSupply && !supplyBroken) {
    return make(
      'BULLISH / WAIT SECOND M5 CLOSE',
      'buy',
      'watch',
      'Supply has been pierced, but one close is not enough. Wait for a second consecutive M5 close above supply, then look for the retest from above.',
      'Bulletproof zone rule: supply is not treated as broken until 2 closed M5 candles confirm above the zone.',
      { watched_zone: bestSupply, break_info: supplyBreakInfo, required_break: bestSupply ? round(Number(bestSupply.high) + breakBuffer) : null, next_step: 'Second closed M5 candle above supply, then retest' },
    );
  }

  // Trader-first rule: the big verdict is for M5 execution. Lower-timeframe noise is not used.
  if (m5Direction === 'wait') {
    const lean = buyContextScore > sellContextScore ? 'buy' : sellContextScore > buyContextScore ? 'sell' : 'wait';
    if (bearishControl && zonePosition.name === 'demand') {
      return make('BEARISH / WATCH DEMAND', 'sell', 'watch', 'M5 is neutral, but bearish control is strong and demand is the nearest zone. Wait for M5 to either break demand or reject upward.', 'Closest-zone logic: bearish bias makes demand the zone under pressure.', { watched_zone: bestDemand });
    }
    if (bullishControl && zonePosition.name === 'supply') {
      return make('BULLISH / WATCH SUPPLY', 'buy', 'watch', 'M5 is neutral, but bullish control is strong and supply is the nearest zone. Wait for M5 to either break supply or reject downward.', 'Closest-zone logic: bullish bias makes supply the zone under pressure.', { watched_zone: bestSupply });
    }
    return make('WAIT / M5 NOT READY', lean, 'wait', 'Do not enter. Wait for M5 to choose a side on a closed candle.', 'M5 is neutral, so there is no clean 5-minute entry trigger yet.');
  }

  if (m5Direction === 'buy') {
    const sweep = pickRelevantSweep(analyses, 'buy');
    const contextOk = buyContextScore >= 2 || mtf.bias === 'bullish';
    if (!contextOk) {
      if (mtf.bias === 'bearish' || sellContextScore >= 4) {
        return make(
          'NO BUY / BEARISH BIAS',
          'sell',
          'wait',
          'Do not buy. M5 is only bouncing against bearish higher-timeframe control. Wait for a sell setup, supply reaction, or confirmed demand break/retest.',
          'The number one rule is bias first: M5 bullish movement is not enough while the bigger read is bearish.',
          { execution_sweep: sweep, counter_trend_warning: true },
        );
      }
      return make('WAIT / BUY CONTEXT WEAK', 'buy', 'wait', 'Do not buy yet. M5 is trying to turn up but higher-timeframe support is weak.', 'M5 is bullish, but the supporting timeframes are not strong enough yet.', { execution_sweep: sweep });
    }
    if (target && !targetAbove) return make('WAIT / BUY TARGET WRONG SIDE', 'buy', 'wait', 'Do not buy. The next smart-money target is not above price.', 'For a buy, the target must be above current price.', { execution_sweep: sweep });
    if (targetDistance != null && targetDistance < minTargetRoom) return make('WAIT / BUY TARGET TOO CLOSE', 'buy', 'wait', 'Do not chase the buy. The upside target is too close.', 'Price is already close to the buy-side objective, so reward is poor.', { execution_sweep: sweep });
    if (!(inDemand || nearDemand)) {
      if (bullishControl && zonePosition.name === 'supply') {
        return make('BUY BIAS / WATCH SUPPLY BREAK', 'buy', 'watch', 'Price is dealing with supply, not demand. Watch for M5 close above supply; if it breaks and retests, look for buy continuation.', 'Bullish bias is active and the closest relevant zone is supply.', { execution_sweep: sweep, watched_zone: bestSupply });
      }
      return make('WAIT / BUY PULLBACK NEEDED', 'buy', 'setup building', 'Wait for price to pull back into demand, then re-check the machine.', 'M5 is bullish but price is not at the correct demand location for a clean entry.', { execution_sweep: sweep });
    }
    if (!sweep && !(m5.structure?.event || '').includes('bullish')) return make('BUY WATCH / WAIT FOR M5 REJECTION', 'buy', 'setup building', 'Price is near demand. Wait for sell-side sweep or bullish BOS/CHoCH on M5.', 'Price is near demand, but the machine still needs entry confirmation.', { execution_sweep: sweep });
    return make('BUY NOW', 'buy', 'ready', 'Buy from the M5 reaction. SL reference below Demand / invalidation. Target the next buy-side liquidity.', 'M5 is bullish, price is near demand, target has room, and confirmation is present.', { execution_sweep: sweep });
  }

  if (m5Direction === 'sell') {
    const sweep = pickRelevantSweep(analyses, 'sell');
    const contextOk = sellContextScore >= 2 || mtf.bias === 'bearish';
    if (!contextOk) {
      if (mtf.bias === 'bullish' || buyContextScore >= 4) {
        return make(
          'NO SELL / BULLISH BIAS',
          'buy',
          'wait',
          'Do not sell. M5 is only pulling back against bullish higher-timeframe control. Wait for a buy setup, demand reaction, or confirmed supply break/retest.',
          'The number one rule is bias first: M5 bearish movement is not enough while the bigger read is bullish.',
          { execution_sweep: sweep, counter_trend_warning: true },
        );
      }
      return make('WAIT / SELL CONTEXT WEAK', 'sell', 'wait', 'Do not sell yet. M5 is trying to turn down but higher-timeframe support is weak.', 'M5 is bearish, but the supporting timeframes are not strong enough yet.', { execution_sweep: sweep });
    }
    if (target && !targetBelow) return make('WAIT / SELL TARGET WRONG SIDE', 'sell', 'wait', 'Do not sell. The next smart-money target is not below price.', 'For a sell, the target must be below current price.', { execution_sweep: sweep });
    if (targetDistance != null && targetDistance < minTargetRoom) return make('WAIT / SELL TARGET TOO CLOSE', 'sell', 'wait', 'Do not chase the sell. The downside target is too close.', 'Price is already close to the sell-side objective, so reward is poor.', { execution_sweep: sweep });
    if (!(inSupply || nearSupply)) {
      if (bearishControl && zonePosition.name === 'demand') {
        return make('SELL BIAS / WATCH DEMAND BREAK', 'sell', 'watch', 'Price is dealing with demand, not supply. Watch for M5 close below demand; if it breaks and retests, look for sell continuation.', 'Bearish bias is active and the closest relevant zone is demand.', { execution_sweep: sweep, watched_zone: bestDemand });
      }
      return make('WAIT / SELL PULLBACK NEEDED', 'sell', 'setup building', 'Wait for price to pull back into supply, then re-check the machine.', 'M5 is bearish but price is not at the correct supply location for a clean entry.', { execution_sweep: sweep });
    }
    if (!sweep && !(m5.structure?.event || '').includes('bearish')) return make('SELL WATCH / WAIT FOR M5 REJECTION', 'sell', 'setup building', 'Price is near supply. Wait for buy-side sweep or bearish BOS/CHoCH on M5.', 'Price is near supply, but the machine still needs entry confirmation.', { execution_sweep: sweep });
    return make('SELL NOW', 'sell', 'ready', 'Sell from the M5 reaction. SL reference above Supply / invalidation. Target the next sell-side liquidity.', 'M5 is bearish, price is near supply, target has room, and confirmation is present.', { execution_sweep: sweep });
  }

  return make('WAIT / NO M5 EDGE', 'wait', 'wait', 'Stand down.', 'No clean M5 execution condition was found.');
}
function buildNarrative({ mtf, sweeps, price, targets, zones }) {
  const latestSweep = sweeps.find(Boolean) || null;
  const bestDemand = zones.find(z => z.type === 'demand' && z.status === 'active');
  const bestSupply = zones.find(z => z.type === 'supply' && z.status === 'active');
  const parts = [];
  if (mtf.bias === 'bullish') parts.push(`XAUUSD is showing bullish institutional control with ${mtf.bullPct}% weighted timeframe agreement.`);
  else if (mtf.bias === 'bearish') parts.push(`XAUUSD is showing bearish institutional control with ${mtf.bearPct}% weighted timeframe agreement.`);
  else parts.push(`XAUUSD is mixed: bull/bear agreement is ${mtf.bullPct}% / ${mtf.bearPct}%, so the machine is treating this as a liquidity-hunt/range environment.`);
  if (latestSweep) parts.push(`${latestSweep.timeframe} printed a ${latestSweep.type} at ${latestSweep.swept_level}, which suggests institutions may have cleared ${latestSweep.direction === 'bullish' ? 'sell-side stops before repricing higher' : 'buy-side stops before repricing lower'}.`);
  if (targets.primary) parts.push(`The next likely smart-money objective is ${targets.primary.objective} around ${targets.primary.price}.`);
  if (bestDemand && mtf.bias !== 'bearish') parts.push(`Demand to defend: ${bestDemand.timeframe} ${bestDemand.low}–${bestDemand.high} scored ${bestDemand.score}/100.`);
  if (bestSupply && mtf.bias !== 'bullish') parts.push(`Supply to defend: ${bestSupply.timeframe} ${bestSupply.low}–${bestSupply.high} scored ${bestSupply.score}/100.`);
  if (price && bestDemand && bestSupply) parts.push(`Price is currently between ranked demand and supply, so confirmation comes from sweep + BOS/CHoCH rather than blind zone touching.`);
  return parts.join(' ');
}

function finalVerdict(mtf, confidence, sweeps) {
  const sweep = sweeps.find(Boolean);
  if (mtf.bias === 'bullish') return sweep?.direction === 'bullish' ? 'BUY / SELL-SIDE SWEEP CONFIRMED' : 'BUY BIAS';
  if (mtf.bias === 'bearish') return sweep?.direction === 'bearish' ? 'SELL / BUY-SIDE SWEEP CONFIRMED' : 'SELL BIAS';
  if (confidence < 45) return 'NO CLEAR INSTITUTIONAL EDGE';
  return 'LIQUIDITY HUNT / WAIT';
}

exports.handler = async function(event) {
  try {
    if (!API_KEY) throw new Error('Missing TWELVE_DATA_API_KEY');
    if (!supabase) throw new Error('Missing Supabase server environment variables');

    const fetched = await Promise.all(SCAN_INTERVALS.map(async interval => [TF_LABEL[interval], await candles(interval)]));
    const data = Object.fromEntries(fetched);
    const liveReferencePrice = latest(data.M5)?.close || null;
    const decisionPrice = latest(data.M5)?.close || liveReferencePrice || null;
    const price = decisionPrice;
    if (!price) throw new Error('No XAUUSD price available from Twelve Data');

    const analyses = ['M5', 'M15', 'M30', 'H1', 'H4'].map(tf => analyseTimeframe(tf, data[tf]));
    const mtf = mtfAgreement(analyses);
    const dxyVisual = await getDxyVisual(mtf.bias);
    const fibRead = calculateFibRead(data, price, mtf.bias);
    const sweepOrder = ['M5', 'M15', 'M30', 'H1', 'H4'];
    const sweeps = analyses.map(a => a.sweep).filter(Boolean).sort((a, b) => sweepOrder.indexOf(a.timeframe) - sweepOrder.indexOf(b.timeframe));
    const m5AtrForTargets = Math.max(0.25, atr(data.M5 || [], 14));
    const minTradableTargetRoom = Math.max(MIN_TARGET_ROOM_FLOOR, m5AtrForTargets * 0.7);
    const allCandidateZones = mergeNearbyZones([
      ...buildZonesFromTf('M5', data.M5, data.M5, price, mtf.bias, sweeps),
      ...buildZonesFromTf('M15', data.M15, data.M5, price, mtf.bias, sweeps),
      ...buildZonesFromTf('M30', data.M30, data.M5, price, mtf.bias, sweeps),
      ...buildZonesFromTf('H1', data.H1, data.M5, price, mtf.bias, sweeps),
      ...buildZonesFromTf('H4', data.H4, data.M5, price, mtf.bias, sweeps),
    ]);
    const candidateZones = balancedZoneBook(allCandidateZones, price, 16);
    const zonesWithHistory = await attachHistoricalPerformance(candidateZones);
    const zonesWithMemory = await persistBestActiveZonesUntilBroken(balancedZoneBook(zonesWithHistory, price, 16), price, data);
    const zones = balancedZoneBook(zonesWithMemory, price, 16);
    const tradingZones = await resolveLockedTradingZones({ zones, price, data });
    // Targets must be based on the live Zone Book / structure, not stale locked plotting zones.
    const targetZones = zones;
    const targets = chooseTargets(price, targetZones, analyses, mtf, { minRoom: minTradableTargetRoom });
    const executionSetup = buildM5ExecutionSetup({ analyses, mtf, price, targets, zones, data, tradingZones });
    const tradeOrderDecision = buildTradeOrderDecision({ mtf, analyses, price, targets, zones, tradingZones, executionSetup, fibRead, data });
    const strongestSideScore = mtf.bias === 'bullish' ? mtf.bullPct : mtf.bias === 'bearish' ? mtf.bearPct : Math.max(mtf.bullPct, mtf.bearPct);
    const bestZoneScore = zones[0]?.score || 45;
    const sweepBoost = sweeps.some(s => (mtf.bias === 'bullish' && s.direction === 'bullish') || (mtf.bias === 'bearish' && s.direction === 'bearish')) ? 8 : 0;
    const institutionalConfidence = clamp(Math.round(strongestSideScore * 0.48 + bestZoneScore * 0.34 + (targets.primary ? 10 : 3) + sweepBoost), 0, 100);
    const broadVerdict = finalVerdict(mtf, institutionalConfidence, sweeps);
    const verdict = executionSetup.verdict;
    const prevDay = previousDayFromH1(data.H1);
    const m5Structure = analyses.find(a => a.timeframe === 'M5')?.structure || {};
    const nearestBuy = chooseTargets(price, zones, analyses, { ...mtf, bias: 'bullish' }, { minRoom: 0 }).primary;
    const nearestSell = chooseTargets(price, zones, analyses, { ...mtf, bias: 'bearish' }, { minRoom: 0 }).primary;
    const invalidation = mtf.bias === 'bullish'
      ? zones.find(z => z.type === 'demand' && z.status === 'active')?.low || m5Structure.lastLow
      : mtf.bias === 'bearish'
        ? zones.find(z => z.type === 'supply' && z.status === 'active')?.high || m5Structure.lastHigh
        : null;
    const broadNarrative = buildNarrative({ mtf, sweeps, price, targets, zones: targetZones });
    const narrative = `${executionSetup.action} ${executionSetup.reason} Market read: ${broadNarrative}`;
    const generatedAt = new Date().toISOString();
    const m5BucketIso = scanBucketFromM5(latest(data.M5));
    const scanKey = `${SYMBOL}:M5:${m5BucketIso}`;

    const scanPayload = {
      scan_key: scanKey,
      created_at: m5BucketIso,
      symbol: SYMBOL,
      price: round(price),
      verdict,
      confidence: institutionalConfidence,
      institutional_confidence: institutionalConfidence,
      market_state: mtf.bias === 'neutral' ? 'Mixed / liquidity hunt' : `${mtf.bias.toUpperCase()} smart-money bias`,
      mtf_bias: mtf.bias,
      bull_score: mtf.bullPct,
      bear_score: mtf.bearPct,
      explanation: narrative,
      smart_money_narrative: narrative,
      timeframe_agreement: mtf,
      liquidity_sweep: sweeps[0] || null,
      sweep_direction: sweeps[0]?.direction || null,
      sweep_level: sweeps[0]?.swept_level || null,
      smart_money_targets: targets,
      target_level: targets.primary?.price || null,
      target_reason: targets.primary?.reason || null,
      m5_bos_level: m5Structure.bos_level || null,
      m5_choch_level: m5Structure.choch_level || null,
      invalidation_level: invalidation ? round(invalidation) : null,
      pdh: prevDay.high,
      pdl: prevDay.low,
      buy_side_liquidity: nearestBuy?.price || null,
      sell_side_liquidity: nearestSell?.price || null,
      raw: {
        mode: 'server-side-xau-v3.0-copilot-command-no-valid-wording',
        trader_mode: 'M5 co-pilot command with nearest-zone awareness, locked trader zones and tradable target selection',
        decision_price: round(decisionPrice),
        live_reference_price: round(liveReferencePrice),
        price_logic: 'M5 co-pilot command, zones, target-room and zone-break logic use the latest closed M5 candle. Lower-timeframe noise is not used.',
        target_logic: 'Smart Money Target prefers the nearest objective with enough tradable room. Co-Pilot and Trade Order Decision use the closest valid live Zone Book demand/supply only. Locked plotting zones are display-only.',
        broad_machine_verdict: broadVerdict,
        execution_setup: executionSetup,
        trade_order_decision: tradeOrderDecision,
        trade_order_decision_rule: 'Read-only market-execution layer. Allowed final decisions are BUY MARKET, SELL MARKET, WAIT, and NO TRADE only. It does not place trades, connect to MT5, change BOS/CHoCH detection, change zones, change Fib, or alter scanner timing.',
        m5_structure_info: m5Structure,
        dxy_visual: dxyVisual,
        fib_read: fibRead,
        fib_read_rule: 'Fib Read is M5 only and bias-controlled. Bullish bias shows only buy pullback Fib zones. Bearish bias shows only sell retracement Fib zones. It warns near Golden Zone or 88.6 and waits for reaction. It does not create trades, cancel trades, change confidence, change zones, change targets, or alter the Gold Smart Money Machine verdict.',
        dxy_visual_rule: 'Dollar Pressure is visual only. It does not create trades, cancel trades, block trades, change confidence, change zones, change targets, or alter the Gold Smart Money Machine verdict.',
        locked_trading_zones: tradingZones,
        closed_candle_mode: CLOSED_CANDLE_MODE,
        generated_at: generatedAt,
        scan_bucket: m5BucketIso,
        scan_key: scanKey,
        scan_lock_rule: 'One saved scanner row per closed M5 candle bucket. Rows without scan_key are refused; Supabase unique index blocks duplicate scan_key rows.',
        zone_break_rule: '2 consecutive closed M5 candles beyond zone boundary + buffer',
        latest_closed_candles: Object.fromEntries(Object.entries(data).map(([tf, cs]) => [tf, latest(cs)])),
        scan_heartbeat: 'Scheduled closed-candle scan',
        timeframe_update_rule: 'Scanner uses M5, M15, M30, H1 and H4 only. Fib Read uses M5 closed candles and follows the active bias.',
        analyses,
      },
    };

    const existingScan = await existingScanForKey(scanKey);
    if (existingScan?.id) {
      return json(200, { ok: true, duplicate_skipped: true, scan_key: scanKey, existing_id: existingScan.id, message: 'Duplicate scheduled scan skipped before insert.' });
    }

    if (!scanKey || !m5BucketIso) {
      throw new Error('Scan lock failed: missing M5 scan_key. Refusing to save an unlocked scan row.');
    }

    const insertPayload = scanPayload;
    const { data: scan, error: scanError } = await supabase.from('xau_smart_money_scans').insert(insertPayload).select().single();

    // Hard rule: never insert a scanner row without scan_key. Supabase unique index now blocks duplicates.
    if (scanError && /duplicate key|unique/i.test(String(scanError.message || ''))) {
      return json(200, { ok: true, duplicate_skipped: true, scan_key: scanKey, message: 'Duplicate scheduled scan skipped by Supabase scan_key lock.' });
    }
    if (scanError) throw scanError;

    if (zones.length) {
      const rows = zones.slice(0, 16).map(z => ({
        scan_id: scan.id,
        zone_fingerprint: z.zone_fingerprint,
        type: z.type,
        low: z.low,
        high: z.high,
        score: z.score,
        reactions: z.reactions,
        successful_reactions: z.successful_reactions,
        failed_breaks: z.failed_breaks,
        max_favourable_move: z.max_favourable_move,
        timeframe: z.timeframe,
        status: z.status,
        reason: sanitizeZoneReason(z.reason),
        distance_from_price: z.distance_from_price,
        freshness_score: z.freshness_score,
        displacement_score: z.displacement_score,
        mtf_alignment_score: z.mtf_alignment_score,
        sweep_link: z.sweep_link,
        historical_score: z.historical_score || 0,
        performance: { ...z.performance, history: z.history || null },
      }));
      const { error: zoneError } = await supabase.from('xau_smart_money_zones').insert(rows);
      if (zoneError) throw zoneError;
      await updateHistoricalPerformance(zones.slice(0, 16));
    }

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: true, version: 'xau-v3.0-copilot-command-no-valid-wording', scan_id: scan.id, verdict, institutional_confidence: institutionalConfidence, mtf_bias: mtf.bias, target: targets.primary, zones_saved: zones.slice(0, 16).length, demand_zones: zones.filter(z => z.type === 'demand').length, supply_zones: zones.filter(z => z.type === 'supply').length }),
    };
  } catch (error) {
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: false, error: error.message }),
    };
  }
}
