-- Ensure all payment, billing, and loyalty columns referenced by loyalty_checkout()
-- and session checkout/collect flows exist on public.sessions.
-- Fixes: could not record payment: record "r" has no field "cash_amount"
-- Safe and idempotent to run on existing databases.
begin;

alter table public.sessions add column if not exists staff_id uuid references public.staff(id) on delete set null;
alter table public.sessions add column if not exists staff_name text;
alter table public.sessions add column if not exists payment_method text;
alter table public.sessions add column if not exists cash_amount numeric default 0;
alter table public.sessions add column if not exists online_amount numeric default 0;
alter table public.sessions add column if not exists paid_amount numeric default 0;
alter table public.sessions add column if not exists due_amount numeric default 0;
alter table public.sessions add column if not exists paid boolean not null default false;
alter table public.sessions add column if not exists paid_at timestamptz;
alter table public.sessions add column if not exists game text;
alter table public.sessions add column if not exists overtime_amount numeric not null default 0;
alter table public.sessions add column if not exists discount_amount numeric not null default 0;
alter table public.sessions add column if not exists discount_type text;
alter table public.sessions add column if not exists discount_value numeric not null default 0;
alter table public.sessions add column if not exists extra_stations jsonb not null default '[]'::jsonb;
alter table public.sessions add column if not exists loyalty_pauses jsonb not null default '[]'::jsonb;
alter table public.sessions add column if not exists loyalty_completed_at timestamptz;
alter table public.sessions add column if not exists loyalty_historical boolean not null default false;
alter table public.sessions add column if not exists loyalty_discount numeric(12,2) not null default 0;
alter table public.sessions add column if not exists loyalty_username text;

do $$ begin
  alter table public.sessions drop constraint if exists sessions_payment_method_check;
  alter table public.sessions add constraint sessions_payment_method_check check (payment_method in ('Cash', 'Online', 'Split'));
exception when others then null;
end $$;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'sessions_discount_type_check') then
    alter table public.sessions add constraint sessions_discount_type_check check (discount_type in ('percent', 'amount', 'minutes'));
  end if;
exception when others then null;
end $$;

notify pgrst, 'reload schema';
commit;
