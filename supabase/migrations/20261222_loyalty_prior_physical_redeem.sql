-- Allow staff to mark available free-hour rewards as already redeemed via a
-- physical stamp card before the customer's historical records were added.
-- Uses source = 'prior_physical_card' so it:
--   1. Decrements available free hours (unlike live untracked 'physical_card' checkout redemptions).
--   2. Records staff, timestamp, and optional card reference/note in loyalty_rewards.
--   3. Never creates fake sessions or alters revenue/accounting.
begin;

alter table public.loyalty_rewards drop constraint if exists loyalty_rewards_source_check;
alter table public.loyalty_rewards
  add constraint loyalty_rewards_source_check
  check (source in ('digital', 'physical_card', 'prior_physical_card'));

do $$
declare
  c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.loyalty_rewards'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%discount%'
  loop
    execute format('alter table public.loyalty_rewards drop constraint %I', c.conname);
  end loop;
  alter table public.loyalty_rewards
    add constraint loyalty_rewards_discount_check check (discount >= 0);
end $$;

create or replace function public.loyalty_balance(p_phone text) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with k as (
    select case
      when lower(trim(coalesce(p_phone, ''))) ~ '^(name|user):' then lower(trim(p_phone))
      else public.loyalty_phone(p_phone)
    end as val
  ),
  s as (
    select coalesce(sum(stamps), 0)::bigint stamps,
           coalesce(sum(played_seconds), 0)::bigint seconds
    from (
      select v.stamps, v.played_seconds from public.loyalty_visits v, k where k.val <> '' and v.phone = k.val
      union all
      select c.stamps, c.played_seconds from public.loyalty_carryforward c, k where k.val <> '' and c.phone = k.val
    ) v
  ),
  r as (
    select count(*) filter (where coalesce(rw.source, 'digital') <> 'physical_card')::bigint digital_redeemed,
           count(*) filter (where rw.source in ('physical_card', 'prior_physical_card'))::bigint physical_redeemed,
           count(*) filter (where rw.source = 'prior_physical_card')::bigint prior_physical_redeemed,
           count(*)::bigint redeemed
    from public.loyalty_rewards rw, k
    where k.val <> '' and rw.phone = k.val and rw.voided_at is null
  )
  select jsonb_build_object(
    'stamps', stamps,
    'played_seconds', seconds,
    'redeemed', redeemed,
    'digital_redeemed', digital_redeemed,
    'physical_redeemed', physical_redeemed,
    'prior_physical_redeemed', prior_physical_redeemed,
    'available', greatest(0, floor(stamps / 10.0)::bigint - digital_redeemed),
    'progress', greatest(0, stamps - digital_redeemed * 10) % 10,
    'deficit', greatest(0, digital_redeemed * 10 - stamps)
  ) from s, r
$$;

create or replace function public.loyalty_mark_redeemed(
  p_staff_id uuid,
  p_loyalty_key text,
  p_count integer default 1,
  p_note text default null,
  p_discount numeric default 0
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  actor text;
  v_key text;
  v_available bigint;
  v_count integer := greatest(0, coalesce(p_count, 1));
  v_discount numeric := round(greatest(0, coalesce(p_discount, 0)), 2);
  v_note text := coalesce(nullif(trim(coalesce(p_note, '')), ''), 'Redeemed via physical card before records were added');
  i integer;
begin
  select name into actor from public.staff where id = p_staff_id and active;
  if actor is null then raise exception 'An active staff member is required'; end if;

  v_key := case
    when lower(trim(coalesce(p_loyalty_key, ''))) ~ '^(name|user):' then lower(trim(p_loyalty_key))
    else public.loyalty_phone(p_loyalty_key)
  end;
  if v_key = '' then raise exception 'Valid customer key or phone is required'; end if;
  if v_count < 1 then raise exception 'Select at least 1 free hour to mark as redeemed'; end if;

  perform pg_advisory_xact_lock(hashtextextended('loyalty:' || v_key, 0));

  v_available := coalesce((public.loyalty_balance(v_key)->>'available')::bigint, 0);
  if v_count > v_available then
    raise exception 'Only % free hour(s) available to mark as redeemed', v_available;
  end if;

  for i in 1..v_count loop
    insert into public.loyalty_rewards(
      session_id, phone, station_name, discount, staff_name, source, note
    ) values (
      null, v_key, 'Physical card (prior)', v_discount, actor, 'prior_physical_card', v_note
    );
  end loop;

  return public.loyalty_balance(v_key);
end $$;

create or replace function public.loyalty_void_manual_reward(
  p_staff_id uuid,
  p_reward_id uuid
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  actor text;
  rw public.loyalty_rewards;
begin
  select name into actor from public.staff where id = p_staff_id and active;
  if actor is null then raise exception 'An active staff member is required'; end if;

  select * into rw from public.loyalty_rewards where id = p_reward_id for update;
  if not found then raise exception 'Reward record not found'; end if;
  if rw.session_id is not null or rw.source <> 'prior_physical_card' then
    raise exception 'Only manually marked prior physical-card rewards can be reversed here';
  end if;
  if rw.voided_at is not null then
    return public.loyalty_balance(rw.phone);
  end if;

  perform pg_advisory_xact_lock(hashtextextended('loyalty:' || rw.phone, 0));
  update public.loyalty_rewards set voided_at = now() where id = rw.id;

  return public.loyalty_balance(rw.phone);
end $$;

revoke all on function
  public.loyalty_balance(text),
  public.loyalty_mark_redeemed(uuid, text, integer, text, numeric),
  public.loyalty_void_manual_reward(uuid, uuid)
from public, anon, authenticated;

grant execute on function
  public.loyalty_balance(text),
  public.loyalty_mark_redeemed(uuid, text, integer, text, numeric),
  public.loyalty_void_manual_reward(uuid, uuid)
to anon, authenticated;

notify pgrst, 'reload schema';
commit;
