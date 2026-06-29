-- XAUUSD live WebSocket state table for the co-pilot layer.
-- Run this once in Supabase SQL editor before deploying the Railway WebSocket service.

create table if not exists public.xau_live_price_state (
  symbol text primary key,
  price numeric,
  previous_price numeric,
  raw jsonb,
  source text default 'twelve_data_websocket',
  status text default 'LIVE',
  updated_at timestamptz default now()
);

alter table public.xau_live_price_state enable row level security;

-- Service-role backend writes to this table. Public browser reads should go through Netlify function scanner-data.
create index if not exists xau_live_price_state_updated_at_idx on public.xau_live_price_state(updated_at desc);
