-- Gold Smart Money Machine Paid Product Schema
-- Run this in the NEW paid Supabase project.

create extension if not exists pgcrypto;

create table if not exists xau_smart_money_scans (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  symbol text not null default 'XAU/USD',
  price numeric,
  verdict text,
  confidence int,
  market_state text,
  bull_score int,
  bear_score int,
  explanation text,
  m5_bos_level numeric,
  m5_choch_level numeric,
  invalidation_level numeric,
  pdh numeric,
  pdl numeric,
  buy_side_liquidity numeric,
  sell_side_liquidity numeric,
  raw jsonb
);

alter table xau_smart_money_scans add column if not exists institutional_confidence int;
alter table xau_smart_money_scans add column if not exists mtf_bias text;
alter table xau_smart_money_scans add column if not exists timeframe_agreement jsonb;
alter table xau_smart_money_scans add column if not exists liquidity_sweep jsonb;
alter table xau_smart_money_scans add column if not exists sweep_direction text;
alter table xau_smart_money_scans add column if not exists sweep_level numeric;
alter table xau_smart_money_scans add column if not exists smart_money_narrative text;
alter table xau_smart_money_scans add column if not exists smart_money_targets jsonb;
alter table xau_smart_money_scans add column if not exists target_level numeric;
alter table xau_smart_money_scans add column if not exists target_reason text;
alter table xau_smart_money_scans add column if not exists scan_key text;
create unique index if not exists xau_smm_scans_scan_key_unique on xau_smart_money_scans(scan_key) where scan_key is not null;

create table if not exists xau_smart_money_zones (
  id uuid primary key default gen_random_uuid(),
  scan_id uuid references xau_smart_money_scans(id) on delete cascade,
  created_at timestamptz not null default now(),
  type text not null check (type in ('demand','supply')),
  low numeric not null,
  high numeric not null,
  score int not null,
  reactions int default 0,
  timeframe text,
  status text default 'active',
  reason text
);

alter table xau_smart_money_zones add column if not exists zone_fingerprint text;
alter table xau_smart_money_zones add column if not exists successful_reactions int default 0;
alter table xau_smart_money_zones add column if not exists failed_breaks int default 0;
alter table xau_smart_money_zones add column if not exists max_favourable_move numeric default 0;
alter table xau_smart_money_zones add column if not exists distance_from_price numeric;
alter table xau_smart_money_zones add column if not exists freshness_score int default 0;
alter table xau_smart_money_zones add column if not exists displacement_score int default 0;
alter table xau_smart_money_zones add column if not exists mtf_alignment_score int default 0;
alter table xau_smart_money_zones add column if not exists historical_score int default 0;
alter table xau_smart_money_zones add column if not exists sweep_link boolean default false;
alter table xau_smart_money_zones add column if not exists performance jsonb;

create table if not exists xau_smart_money_zone_performance (
  id uuid primary key default gen_random_uuid(),
  zone_fingerprint text not null unique,
  symbol text not null default 'XAU/USD',
  type text not null check (type in ('demand','supply')),
  timeframe text,
  low numeric not null,
  high numeric not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  times_seen int not null default 1,
  touches int not null default 0,
  successful_reactions int not null default 0,
  failed_breaks int not null default 0,
  max_favourable_move numeric not null default 0,
  last_score int,
  last_status text,
  last_reason text
);

create index if not exists xau_smm_scans_created_idx on xau_smart_money_scans(created_at desc);
create index if not exists xau_smm_zones_scan_score_idx on xau_smart_money_zones(scan_id, score desc);
create index if not exists xau_smm_zone_perf_seen_idx on xau_smart_money_zone_performance(last_seen_at desc);

create table if not exists xau_smart_money_trading_zones (
  type text primary key check (type in ('demand','supply')),
  symbol text not null default 'XAU/USD',
  low numeric not null,
  high numeric not null,
  score int,
  timeframe text,
  zone_fingerprint text,
  status text not null default 'active',
  lock_status text not null default 'locked',
  locked_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  broken_at timestamptz,
  used_at timestamptz,
  last_scan_id uuid references xau_smart_money_scans(id) on delete set null,
  selected_at_price numeric,
  reason text,
  lock_reason text,
  metadata jsonb
);

create index if not exists xau_smm_trading_zones_updated_idx on xau_smart_money_trading_zones(updated_at desc);


-- Paid access security: browser reads are closed. Netlify functions use the service role key.
alter table xau_smart_money_scans enable row level security;
alter table xau_smart_money_zones enable row level security;
alter table xau_smart_money_zone_performance enable row level security;
alter table xau_smart_money_trading_zones enable row level security;

drop policy if exists "public read scans" on xau_smart_money_scans;
drop policy if exists "public read zones" on xau_smart_money_zones;
drop policy if exists "public read zone performance" on xau_smart_money_zone_performance;
drop policy if exists "public read trading zones" on xau_smart_money_trading_zones;

revoke all on xau_smart_money_scans from anon, authenticated;
revoke all on xau_smart_money_zones from anon, authenticated;
revoke all on xau_smart_money_zone_performance from anon, authenticated;
revoke all on xau_smart_money_trading_zones from anon, authenticated;

-- Paid preview table
create table if not exists xau_paid_preview_attempts (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  email text not null,
  email_hash text not null,
  browser_hash text not null,
  ip_hash text not null,
  preview_token text not null unique,
  starts_at timestamptz not null,
  expires_at timestamptz not null,
  user_agent text
);

create index if not exists xau_paid_preview_email_hash_idx on xau_paid_preview_attempts(email_hash);
create index if not exists xau_paid_preview_browser_hash_idx on xau_paid_preview_attempts(browser_hash);
create index if not exists xau_paid_preview_ip_hash_idx on xau_paid_preview_attempts(ip_hash);
create index if not exists xau_paid_preview_token_idx on xau_paid_preview_attempts(preview_token);
create index if not exists xau_paid_preview_expires_idx on xau_paid_preview_attempts(expires_at desc);

-- Paid customer/subscription tables
create table if not exists xau_paid_customers (
  email text primary key,
  stripe_customer_id text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists xau_paid_subscriptions (
  id uuid primary key default gen_random_uuid(),
  email text not null references xau_paid_customers(email) on delete cascade,
  stripe_customer_id text,
  stripe_subscription_id text not null unique,
  status text not null,
  trial_start timestamptz,
  trial_end timestamptz,
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists xau_paid_subscriptions_email_idx on xau_paid_subscriptions(email);
create index if not exists xau_paid_subscriptions_status_idx on xau_paid_subscriptions(status);
create index if not exists xau_paid_subscriptions_period_end_idx on xau_paid_subscriptions(current_period_end desc);

alter table xau_paid_preview_attempts enable row level security;
alter table xau_paid_customers enable row level security;
alter table xau_paid_subscriptions enable row level security;

revoke all on xau_paid_preview_attempts from anon, authenticated;
revoke all on xau_paid_customers from anon, authenticated;
revoke all on xau_paid_subscriptions from anon, authenticated;
