const { json } = require('./_shared');

exports.handler = async function () {
  return json(200, {
    supabaseUrl: process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '',
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '',
    productName: 'Gold Smart Money Machine',
    version: 'xau-paid-public-v1-m5-bias-fib',
    turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || '',
  });
};
