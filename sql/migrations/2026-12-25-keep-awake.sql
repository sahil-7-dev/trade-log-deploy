-- ============================================
-- TradeLog — keep the free Supabase project awake
-- Run in: Supabase Dashboard → SQL Editor. Safe to run more than once.
--
-- Supabase pauses a free project after about 7 days of low database activity.
-- api/keep-alive.js calls keep_alive_ping() several times a day so there is
-- always some. It only ever writes to the one-row table below; your trades,
-- funds and settings are not touched.
-- ============================================

create table if not exists keep_alive (
  id         boolean primary key default true check (id),  -- only one row can exist
  last_ping  timestamptz not null default now(),
  pings      bigint not null default 0
);

-- No policies on purpose: nobody can read or change the table directly,
-- only through the function below.
alter table keep_alive enable row level security;
revoke all on keep_alive from anon, authenticated;

create or replace function keep_alive_ping()
returns timestamptz
language sql
security definer
set search_path = public
as $$
  insert into keep_alive (id, last_ping, pings) values (true, now(), 1)
  on conflict (id) do update set last_ping = now(), pings = keep_alive.pings + 1
  returning last_ping;
$$;

revoke all on function keep_alive_ping() from public;
grant execute on function keep_alive_ping() to anon, authenticated;

-- Make the API see the new function straight away
notify pgrst, 'reload schema';

-- First ping: shows the current time if everything worked
select keep_alive_ping() as awake_since;
