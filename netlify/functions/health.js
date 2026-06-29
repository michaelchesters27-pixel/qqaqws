const { json } = require('./_shared');

exports.handler = async function () {
  return json(200, {
    ok: true,
    product: 'Gold Smart Money Machine Paid',
    hasTwelveDataKey: Boolean(process.env.TWELVE_DATA_API_KEY || process.env.TWELVE_DATA_KEY || process.env.VITE_TWELVE_DATA_API_KEY),
    hasSupabaseUrl: Boolean(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL),
    hasSupabaseServiceRoleKey: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY),
    hasSupabaseAnonKey: Boolean(process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY),
    hasStripeKey: Boolean(process.env.STRIPE_SECRET_KEY),
    hasAdminPassword: Boolean(process.env.ADMIN_ACCESS_PASSWORD),
    time: new Date().toISOString(),
  });
};
