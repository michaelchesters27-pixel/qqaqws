const { json, ipFromEvent, hash, randomToken, supabaseRequest } = require('./_shared');

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });
  try {
    const body = JSON.parse(event.body || '{}');
    const email = String(body.email || '').trim().toLowerCase();
    const browserId = String(body.browser_id || '').trim();
    if (!email || !email.includes('@')) return json(400, { error: 'Enter a valid email address.' });
    const ip = ipFromEvent(event);
    const emailHash = hash(email);
    const browserHash = hash(browserId || 'missing');
    const ipHash = hash(ip || 'unknown');
    const existing = await supabaseRequest(
      `xau_paid_preview_attempts?select=id,email,created_at&or=(${[
        `email_hash.eq.${encodeURIComponent(emailHash)}`,
        `browser_hash.eq.${encodeURIComponent(browserHash)}`,
        `ip_hash.eq.${encodeURIComponent(ipHash)}`,
      ].join(',')})&limit=1`
    );
    if (Array.isArray(existing) && existing.length) {
      return json(403, { error: 'Preview already used.', message: 'Your live preview has already been used. Start the 7 Day Trial for £1 to unlock full access.' });
    }
    const token = randomToken();
    const now = new Date();
    const expires = new Date(now.getTime() + 90_000);
    await supabaseRequest('xau_paid_preview_attempts', {
      method: 'POST',
      body: [{ email, email_hash: emailHash, browser_hash: browserHash, ip_hash: ipHash, preview_token: token, starts_at: now.toISOString(), expires_at: expires.toISOString(), user_agent: event.headers['user-agent'] || '' }],
      headers: { Prefer: 'return=minimal' },
    });
    return json(200, { preview_token: token, seconds: 90, expires_at: expires.toISOString() });
  } catch (err) {
    return json(500, { error: err.message || 'Preview could not be started.' });
  }
};
