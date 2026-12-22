-- Allow staff to edit or restart a customer's "toward next reward" (0-10) progress
-- without modifying historical session records (loyalty_visits / loyalty_carryforward).
-- Every adjustment is stored in public.loyalty_adjustments with staff name, timestamp,
-- reason/note, and supports safe undo via voided_at.
begin;

create table if not exists public.loyalty_adjustments (
  id uuid primary key default gen_random_uuid(),
  phone text not null,
  stamp_delta integer not null check (stamp_delta <> 0),
  note text,
  staff_name text not null,
  created_at timestamptz not null default now(),
  voided_at timestamptz
);

create index if not exists loyalty_adjustments_phone on public.loyalty_adjustments(phone) where voided_at is null;

alter table public.loyalty_adjustments enable row level security;
drop policy if exists loyalty_read on public.loyalty_adjustments;
create policy loyalty_read on public.loyalty_adjustments for select to anon, authenticated using (true);
revoke all on public.loyalty_adjustments from anon, authenticated;
grant select on public.loyalty_adjustments to anon, authenticated;

do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'loyalty_adjustments') then
    alter publication supabase_realtime add table public.loyalty_adjustments;
  end if;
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
    select greatest(0, coalesce(sum(stamps), 0))::bigint stamps,
           greatest(0, coalesce(sum(played_seconds), 0))::bigint seconds,
           coalesce(sum(adj_stamps), 0)::bigint adjustment_stamps
    from (
      select v.stamps, v.played_seconds, 0::bigint as adj_stamps from public.loyalty_visits v, k where k.val <> '' and v.phone = k.val
      union all
      select c.stamps, c.played_seconds, 0::bigint as adj_stamps from public.loyalty_carryforward c, k where k.val <> '' and c.phone = k.val
      union all
      select a.stamp_delta::bigint, 0::bigint, a.stamp_delta::bigint from public.loyalty_adjustments a, k where k.val <> '' and a.phone = k.val and a.voided_at is null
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
    'adjustment_stamps', adjustment_stamps,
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

create or replace function public.loyalty_set_progress(
  p_staff_id uuid,
  p_loyalty_key text,
  p_target_progress integer,
  p_note text default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  actor text;
  v_key text;
  v_target integer := coalesce(p_target_progress, 0);
  v_bal jsonb;
  v_progress integer;
  v_deficit bigint;
  v_delta bigint;
  v_note text;
begin
  select name into actor from public.staff where id = p_staff_id and active;
  if actor is null then raise exception 'An active staff member is required'; end if;

  v_key := case
    when lower(trim(coalesce(p_loyalty_key, ''))) ~ '^(name|user):' then lower(trim(p_loyalty_key))
    else public.loyalty_phone(p_loyalty_key)
  end;
  if v_key = '' then raise exception 'Valid customer key or phone is required'; end if;

  if v_target < 0 or v_target > 10 then
    raise exception 'Progress toward next reward must be between 0 and 10';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('loyalty:' || v_key, 0));

  v_bal := public.loyalty_balance(v_key);
  v_progress := coalesce((v_bal->>'progress')::integer, 0);
  v_deficit := coalesce((v_bal->>'deficit')::bigint, 0);

  if v_deficit > 0 then
    v_delta := v_target + v_deficit;
  else
    v_delta := v_target - v_progress;
  end if;

  if v_delta = 0 then
    return v_bal;
  end if;

  v_note := coalesce(
    nullif(trim(coalesce(p_note, '')), ''),
    case when v_target = 0 then 'Restarted progress to 0/10' else format('Set progress to %s/10', v_target) end
  );

  insert into public.loyalty_adjustments(phone, stamp_delta, note, staff_name)
  values (v_key, v_delta::integer, v_note, actor);

  return public.loyalty_balance(v_key);
end $$;

create or replace function public.loyalty_void_adjustment(
  p_staff_id uuid,
  p_adjustment_id uuid
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  actor text;
  adj public.loyalty_adjustments;
begin
  select name into actor from public.staff where id = p_staff_id and active;
  if actor is null then raise exception 'An active staff member is required'; end if;

  select * into adj from public.loyalty_adjustments where id = p_adjustment_id for update;
  if not found then raise exception 'Adjustment record not found'; end if;
  if adj.voided_at is not null then
    return public.loyalty_balance(adj.phone);
  end if;

  perform pg_advisory_xact_lock(hashtextextended('loyalty:' || adj.phone, 0));
  update public.loyalty_adjustments set voided_at = now() where id = adj.id;

  return public.loyalty_balance(adj.phone);
end $$;

create or replace function public.loyalty_update_customer(
  p_staff_id uuid,
  p_old_key text,
  p_name text,
  p_phone text default null,
  p_username text default null,
  p_merge boolean default false
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_old_key text := trim(coalesce(p_old_key, ''));
  v_name text := trim(coalesce(p_name, ''));
  v_phone text := public.loyalty_phone(p_phone);
  v_user text := nullif(public.loyalty_slug(p_username), '');
  v_new_key text;
  v_user_owner text;
  v_target_exists boolean;
begin
  if not exists (select 1 from public.staff where id = p_staff_id and active) then
    raise exception 'An active staff member is required';
  end if;
  if v_old_key = '' then
    raise exception 'Original customer key is required';
  end if;

  v_new_key := public.loyalty_key(v_phone, v_name, v_user);
  if v_new_key = '' then
    raise exception 'Enter a customer name, a unique username, or a valid phone number.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('loyalty:' || least(v_old_key, v_new_key), 0));
  if v_old_key <> v_new_key then
    perform pg_advisory_xact_lock(hashtextextended('loyalty:' || greatest(v_old_key, v_new_key), 0));
  end if;

  if v_user is not null then
    select loyalty_key into v_user_owner from public.loyalty_profiles where username = v_user;
    if v_user_owner is not null and v_user_owner <> v_old_key and not (p_merge and v_user_owner = v_new_key) then
      raise exception 'Username @% is already used by another customer. Choose a unique username.', v_user;
    end if;
  end if;

  v_target_exists := (v_new_key <> v_old_key) and (
    exists (select 1 from public.loyalty_visits where phone = v_new_key)
    or exists (select 1 from public.loyalty_rewards where phone = v_new_key)
    or exists (select 1 from public.loyalty_adjustments where phone = v_new_key)
    or exists (select 1 from public.loyalty_carryforward where phone = v_new_key)
    or exists (select 1 from public.loyalty_profiles where loyalty_key = v_new_key)
  );

  if v_target_exists and not p_merge then
    raise exception 'A loyalty customer already exists for this phone/name/username. Enter a unique username to keep them separate, or confirm merge.';
  end if;

  perform set_config('chillpill.loyalty_merge', 'on', true);

  if v_new_key <> v_old_key then
    update public.loyalty_visits
      set phone = v_new_key,
          customer_name = case when v_name <> '' then v_name else customer_name end,
          updated_at = now()
      where phone = v_old_key;
    update public.loyalty_rewards set phone = v_new_key where phone = v_old_key;
    update public.loyalty_adjustments set phone = v_new_key where phone = v_old_key;

    if exists (select 1 from public.loyalty_carryforward where phone = v_old_key) then
      if exists (select 1 from public.loyalty_carryforward where phone = v_new_key) then
        update public.loyalty_carryforward dst
        set customer_name = case when v_name <> '' then v_name else dst.customer_name end,
            stamps = dst.stamps + src.stamps,
            played_seconds = dst.played_seconds + src.played_seconds,
            visits = dst.visits + src.visits
        from public.loyalty_carryforward src
        where dst.phone = v_new_key and src.phone = v_old_key;
        delete from public.loyalty_carryforward where phone = v_old_key;
      else
        update public.loyalty_carryforward
          set phone = v_new_key,
              customer_name = case when v_name <> '' then v_name else customer_name end
          where phone = v_old_key;
      end if;
    end if;

    update public.sessions
    set customer_name = case when v_name <> '' then v_name else customer_name end,
        customer_phone = case when v_phone <> '' then v_phone else customer_phone end,
        loyalty_username = v_user
    where public.loyalty_key(customer_phone, customer_name, loyalty_username) = v_old_key;

    delete from public.loyalty_profiles where loyalty_key = v_old_key;
  else
    if v_name <> '' then
      update public.loyalty_visits set customer_name = v_name, updated_at = now() where phone = v_old_key;
      update public.loyalty_carryforward set customer_name = v_name where phone = v_old_key;
    end if;
    update public.sessions
    set customer_name = case when v_name <> '' then v_name else customer_name end,
        customer_phone = case when v_phone <> '' then v_phone else customer_phone end,
        loyalty_username = v_user
    where public.loyalty_key(customer_phone, customer_name, loyalty_username) = v_old_key;
  end if;

  insert into public.loyalty_profiles(loyalty_key, display_name, phone_number, username, updated_at)
  values (v_new_key, coalesce(nullif(v_name, ''), coalesce(v_user, v_phone, v_new_key)), v_phone, v_user, now())
  on conflict(loyalty_key) do update set
    display_name = coalesce(nullif(excluded.display_name, ''), public.loyalty_profiles.display_name),
    phone_number = case when excluded.phone_number <> '' then excluded.phone_number else public.loyalty_profiles.phone_number end,
    username = coalesce(excluded.username, public.loyalty_profiles.username),
    updated_at = now();

  return jsonb_build_object(
    'old_key', v_old_key,
    'new_key', v_new_key,
    'display_name', v_name,
    'phone_number', v_phone,
    'username', v_user,
    'merged', v_target_exists and p_merge
  );
end $$;

revoke all on function
  public.loyalty_balance(text),
  public.loyalty_set_progress(uuid, text, integer, text),
  public.loyalty_void_adjustment(uuid, uuid),
  public.loyalty_update_customer(uuid, text, text, text, text, boolean)
from public, anon, authenticated;

grant execute on function
  public.loyalty_balance(text),
  public.loyalty_set_progress(uuid, text, integer, text),
  public.loyalty_void_adjustment(uuid, uuid),
  public.loyalty_update_customer(uuid, text, text, text, text, boolean)
to anon, authenticated;

notify pgrst, 'reload schema';
commit;
