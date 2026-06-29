const { json, supabaseRequest, verifyUserFromBearer, activeAccessForEmail, validPreview, verifyAdminToken } = require('./_shared');

async function readOptionalLiveState() {
  const symbol = encodeURIComponent('XAU/USD');
  const candidates = [
    `xau_live_price_state?select=*&symbol=eq.${symbol}&order=updated_at.desc&limit=1`,
    `xau_websocket_live_state?select=*&symbol=eq.${symbol}&order=updated_at.desc&limit=1`,
    `xau_live_state?select=*&symbol=eq.${symbol}&order=updated_at.desc&limit=1`,
  ];
  for (const path of candidates) {
    try {
      const rows = await supabaseRequest(path);
      if (Array.isArray(rows) && rows[0]) return rows[0];
    } catch (_) {}
  }
  return null;
}

async function isAllowed(event) {
  const adminToken = event.headers['x-admin-token'] || '';
  if (adminToken && verifyAdminToken(adminToken)) return { ok: true, type: 'admin' };

  const previewToken = event.headers['x-preview-token'] || '';
  if (previewToken) {
    const preview = await validPreview(previewToken);
    if (preview) return { ok: true, type: 'preview' };
  }

  const user = await verifyUserFromBearer(event.headers.authorization || '');
  if (user?.email) {
    const sub = await activeAccessForEmail(user.email);
    if (sub) return { ok: true, type: 'subscriber' };
  }

  return { ok: false, message: 'Access required.' };
}

exports.handler = async function(event) {
  try {
    const access = await isAllowed(event);
    if (!access.ok) return json(401, { allowed: false, message: access.message });
    const live = await readOptionalLiveState();
    return json(200, { allowed: true, live });
  } catch (err) {
    return json(500, { error: err.message || 'Live price failed.' });
  }
};
