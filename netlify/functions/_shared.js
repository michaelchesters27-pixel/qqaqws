const crypto = require('crypto');

function json(statusCode, body, headers = {}) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...headers,
    },
    body: JSON.stringify(body),
  };
}

function siteUrl(event) {
  const configured = process.env.SITE_URL || process.env.URL || '';
  if (configured) return configured.replace(/\/$/, '');
  const proto = event.headers['x-forwarded-proto'] || 'https';
  const host = event.headers.host || 'localhost:8888';
  return `${proto}://${host}`;
}

function ipFromEvent(event) {
  const raw = event.headers['x-nf-client-connection-ip'] || event.headers['client-ip'] || event.headers['x-forwarded-for'] || '';
  return String(raw).split(',')[0].trim() || 'unknown';
}

function hash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function randomToken() {
  return crypto.randomBytes(32).toString('hex');
}

function supabaseEnv() {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY;
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!url) throw new Error('Missing SUPABASE_URL');
  return { url: url.replace(/\/$/, ''), serviceKey, anonKey };
}

async function supabaseRequest(path, { method = 'GET', body, key, headers = {} } = {}) {
  const { url, serviceKey } = supabaseEnv();
  const token = key || serviceKey;
  if (!token) throw new Error('Missing SUPABASE_SERVICE_ROLE_KEY');
  const res = await fetch(`${url}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: token,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  if (!res.ok) {
    const msg = data?.message || data?.error_description || data?.error || text || `Supabase error ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

async function upsert(table, payload, conflict) {
  const path = conflict ? `${table}?on_conflict=${encodeURIComponent(conflict)}` : table;
  return supabaseRequest(path, {
    method: 'POST',
    body: payload,
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
  });
}

async function verifyUserFromBearer(authHeader) {
  const token = String(authHeader || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const { url, anonKey } = supabaseEnv();
  if (!anonKey) throw new Error('Missing SUPABASE_ANON_KEY');
  const res = await fetch(`${url}/auth/v1/user`, {
    headers: { apikey: anonKey, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  return res.json();
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function isFutureDate(value) {
  if (!value) return false;
  const t = Date.parse(value);
  return Number.isFinite(t) && t > Date.now();
}

function subscriptionAllowsAccess(sub) {
  if (!sub) return false;
  const status = String(sub.status || '').toLowerCase();
  const activeStatuses = ['active', 'trialing', 'paid'];
  if (!activeStatuses.includes(status)) return false;
  return isFutureDate(sub.trial_end) || isFutureDate(sub.current_period_end);
}

async function activeAccessForEmail(email) {
  const normalisedEmail = normalizeEmail(email);
  if (!normalisedEmail) return null;

  // Primary lookup: exact normalised email.
  let rows = await supabaseRequest(`xau_paid_subscriptions?select=*&email=eq.${encodeURIComponent(normalisedEmail)}&order=updated_at.desc&limit=5`).catch(() => []);

  // Safety fallback: some browsers/auth flows can carry hidden whitespace/case differences.
  // Pull recent rows and compare in JS so a valid paid/trialing customer is not blocked.
  if (!Array.isArray(rows) || rows.length === 0) {
    const recent = await supabaseRequest('xau_paid_subscriptions?select=*&order=updated_at.desc&limit=250').catch(() => []);
    rows = Array.isArray(recent) ? recent.filter(row => normalizeEmail(row.email) === normalisedEmail) : [];
  }

  const valid = rows.find(subscriptionAllowsAccess);
  return valid || null;
}

async function validPreview(token) {
  const safeToken = encodeURIComponent(String(token || '').trim());
  if (!safeToken) return null;
  const now = new Date().toISOString();
  const rows = await supabaseRequest(`xau_paid_preview_attempts?select=*&preview_token=eq.${safeToken}&expires_at=gt.${encodeURIComponent(now)}&limit=1`);
  return Array.isArray(rows) ? rows[0] : null;
}

async function verifyTurnstileToken(token, event) {
  const secret = process.env.TURNSTILE_SECRET_KEY || '';
  if (!secret) return { success: true, skipped: true };

  const response = String(token || '').trim();
  if (!response) throw new Error('Security check missing. Refresh and try again.');

  const params = new URLSearchParams();
  params.append('secret', secret);
  params.append('response', response);
  const ip = ipFromEvent(event);
  if (ip && ip !== 'unknown') params.append('remoteip', ip);

  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) throw new Error('Security check failed. Refresh and try again.');
  return data;
}


function base64url(input) {
  return Buffer.from(input).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function adminPassword() {
  const value = process.env.ADMIN_ACCESS_PASSWORD || '';
  if (!value) throw new Error('Missing ADMIN_ACCESS_PASSWORD');
  return value;
}

function signAdminPayload(payload) {
  const secret = adminPassword();
  return crypto.createHmac('sha256', secret).update(payload).digest('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function createAdminToken() {
  const hours = Math.max(1, Math.min(72, Number(process.env.ADMIN_SESSION_HOURS || 12)));
  const now = Math.floor(Date.now() / 1000);
  const payload = base64url(JSON.stringify({ role: 'admin', iat: now, exp: now + hours * 60 * 60 }));
  const sig = signAdminPayload(payload);
  return `${payload}.${sig}`;
}

function verifyAdminToken(token) {
  try {
    const raw = String(token || '').trim();
    if (!raw || !raw.includes('.')) return false;
    const [payload, sig] = raw.split('.');
    const expected = signAdminPayload(payload);
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
    const jsonText = Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const data = JSON.parse(jsonText);
    if (data.role !== 'admin') return false;
    if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) return false;
    return true;
  } catch {
    return false;
  }
}


module.exports = { json, siteUrl, ipFromEvent, hash, randomToken, supabaseRequest, upsert, verifyUserFromBearer, activeAccessForEmail, validPreview, verifyTurnstileToken, supabaseEnv, createAdminToken, verifyAdminToken, normalizeEmail, subscriptionAllowsAccess };
