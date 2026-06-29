const { json, createAdminToken, verifyTurnstileToken } = require('./_shared');

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });
  try {
    const expected = process.env.ADMIN_ACCESS_PASSWORD || '';
    if (!expected) return json(500, { error: 'Admin access is not configured.' });
    const body = JSON.parse(event.body || '{}');
    await verifyTurnstileToken(body.turnstile_token || body.captchaToken || '', event);
    const password = String(body.password || '');
    if (!password || password !== expected) return json(401, { error: 'Incorrect password.' });
    const token = createAdminToken();
    return json(200, { token });
  } catch (err) {
    return json(500, { error: err.message || 'Admin login failed.' });
  }
};
