-- Allow loyalty tracking for customers with only a name or only a phone number,
-- support unique usernames to disambiguate duplicate names, and allow updating/merging
-- customer details later from ChillPill Loyalty without breaking reward history or archives.
begin;

create table if not exists public.loyalty_profiles (
  loyalty_key text primary key,
  display_name text not null default '',
  phone_number text not null default '',
  username text unique,
  updated_at timestamptz not null default now()
);

alter table public.sessions
  add column if not exists loyalty_username text;

create or replace function public.loyalty_slug(p text) returns text
language sql immutable as $$
  select trim(both '-' from regexp_replace(lower(trim(coalesce(p, ''))), '[^a-z0-9]+', '-', 'g'))
$$;

create or replace function public.loyalty_name_clean(p text) returns text
language sql immutable as $$
  select case
    when lower(trim(coalesce(p, ''))) in (
      '', '-', '—', '–', 'n/a', 'na', 'none', 'nil', 'null',
      'internal', 'internal sale', 'owner', 'owner use', 'staff',
      'walk-in', 'walk in', 'walk-in customer', 'counter', 'counter sale',
      'unknown', 'guest', 'customer', 'cash', 'cash sale'
    ) then ''
    when lower(trim(coalesce(p, ''))) like 'internal sale%' then ''
    else trim(coalesce(p, ''))
  end
$$;

create or replace function public.loyalty_key(p_phone text, p_name text, p_username text default null) returns text
language sql immutable as $$
  select case
    when public.loyalty_phone(p_phone) <> '' then public.loyalty_phone(p_phone)
    when public.loyalty_slug(p_username) <> '' then 'user:' || public.loyalty_slug(p_username)
    when public.loyalty_name_clean(p_name) <> '' then 'name:' || public.loyalty_slug(p_name)
    else ''
  end
$$;

create or replace function public.loyalty_capture() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  slot jsonb;
  at_pause timestamptz;
  oldkey text;
  newkey text;
  is_merge boolean := coalesce(current_setting('chillpill.loyalty_merge', true), '') = 'on';
begin
  if TG_OP = 'DELETE' and public.archive_is_cleanup() then return OLD; end if;
  if TG_OP = 'DELETE' then
    oldkey := public.loyalty_key(old.customer_phone, old.customer_name, old.loyalty_username);
    perform pg_advisory_xact_lock(hashtextextended('loyalty:' || oldkey, 0));
    update public.loyalty_rewards set voided_at = coalesce(voided_at, now()) where session_id = old.id;
    return old;
  end if;

  newkey := public.loyalty_key(new.customer_phone, new.customer_name, new.loyalty_username);
  if new.loyalty_discount <> 0 and not exists (
    select 1 from public.loyalty_rewards
    where session_id = new.id and discount = new.loyalty_discount and voided_at is null
  ) then
    if new.status = 'Cancelled' then new.loyalty_discount := 0;
    else raise exception 'Loyalty credits must be redeemed through checkout'; end if;
  end if;

  if TG_OP = 'UPDATE' then
    oldkey := public.loyalty_key(old.customer_phone, old.customer_name, old.loyalty_username);
    if new.status = 'Cancelled' then new.loyalty_discount := 0; end if;
    perform pg_advisory_xact_lock(hashtextextended('loyalty:' || least(newkey, oldkey), 0));
    if oldkey <> newkey then
      perform pg_advisory_xact_lock(hashtextextended('loyalty:' || greatest(newkey, oldkey), 0));
    end if;
    if old.loyalty_discount > 0 and new.status <> 'Cancelled' and new.loyalty_discount <> old.loyalty_discount then
      raise exception 'A recorded loyalty credit cannot be edited';
    end if;
    if not is_merge and oldkey <> newkey and exists (
      select 1 from public.loyalty_rewards where session_id = old.id and voided_at is null
    ) then
      raise exception 'Use ChillPill Loyalty -> Edit details to update a customer with a redeemed reward.';
    end if;
    new.loyalty_pauses := old.loyalty_pauses;
    for slot in select * from jsonb_array_elements(public.loyalty_slots(to_jsonb(old))) loop
      at_pause := public.loyalty_pause_at(to_jsonb(old), slot->>'name');
      if old.status = 'Active' and at_pause is not null and (
        public.loyalty_pause_at(to_jsonb(new), slot->>'name') is null or new.status <> 'Active'
      ) then
        new.loyalty_pauses := new.loyalty_pauses || jsonb_build_array(
          jsonb_build_object('station', slot->>'name', 'from', at_pause, 'to', greatest(at_pause, clock_timestamp()))
        );
      end if;
    end loop;
    if old.status = 'Completed' and new.status = 'Active' and exists (
      select 1 from public.loyalty_rewards where session_id = old.id and voided_at is null
    ) then
      raise exception 'A redeemed visit cannot be reopened; correct or cancel it first';
    end if;
    if old.status = 'Completed' and new.status = 'Completed' then
      new.loyalty_completed_at := old.loyalty_completed_at;
    elsif new.status = 'Completed' then
      new.loyalty_completed_at := clock_timestamp();
    else
      new.loyalty_completed_at := null;
    end if;
  else
    perform pg_advisory_xact_lock(hashtextextended('loyalty:' || newkey, 0));
    new.loyalty_historical := new.status = 'Completed';
    new.loyalty_completed_at := case when new.status = 'Completed' then clock_timestamp() else null end;
  end if;

  if new.status = 'Cancelled' then
    update public.loyalty_rewards set voided_at = coalesce(voided_at, now()) where session_id = new.id;
  end if;
  return new;
end $$;

create or replace function public.loyalty_accrue() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  spans tstzmultirange;
  first_at timestamptz;
  last_at timestamptz;
  secs integer;
  v_key text := public.loyalty_key(new.customer_phone, new.customer_name, new.loyalty_username);
  v_name text := coalesce(
    nullif(public.loyalty_name_clean(new.customer_name), ''),
    nullif(trim(coalesce(new.loyalty_username, '')), ''),
    nullif(public.loyalty_phone(new.customer_phone), ''),
    v_key
  );
begin
  if new.status = 'Completed'
     and v_key <> ''
     and jsonb_array_length(public.loyalty_slots(to_jsonb(new))) > 0
     and coalesce(new.notes, '') not ilike '%[Payment: Waived%'
     and coalesce(new.notes, '') not ilike '%[Internal Sale]%' then
    spans := public.loyalty_play_ranges(to_jsonb(new), coalesce(new.loyalty_completed_at, now()));
    select coalesce(floor(sum(extract(epoch from upper(x) - lower(x)))), 0)::int, min(lower(x)), max(upper(x))
      into secs, first_at, last_at
      from unnest(spans) x;
    insert into public.loyalty_visits(session_id, phone, customer_name, played_seconds, stamps, historical, visited_at, start_time, end_time)
    values (
      new.id, v_key, v_name, secs, floor(secs / 3600.0)::int,
      new.loyalty_historical, new.start_time, coalesce(first_at, new.start_time),
      coalesce(last_at, least(new.end_time, new.loyalty_completed_at))
    )
    on conflict(session_id) do update set
      phone = excluded.phone,
      customer_name = excluded.customer_name,
      played_seconds = excluded.played_seconds,
      stamps = excluded.stamps,
      historical = excluded.historical,
      visited_at = excluded.visited_at,
      start_time = excluded.start_time,
      end_time = excluded.end_time,
      updated_at = now();
  else
    delete from public.loyalty_visits where session_id = new.id;
  end if;
  return new;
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
           count(*) filter (where rw.source = 'physical_card')::bigint physical_redeemed,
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
    'available', greatest(0, floor(stamps / 10.0)::bigint - digital_redeemed),
    'progress', greatest(0, stamps - digital_redeemed * 10) % 10,
    'deficit', greatest(0, digital_redeemed * 10 - stamps)
  ) from s, r
$$;

create or replace function public.loyalty_quote(p_session_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  r public.sessions;
  v_key text;
  v_phone text;
  v_user text;
  slot jsonb;
  seconds numeric;
  choices jsonb := '[]';
  credit numeric;
  booked_mins numeric;
  booked_credit numeric;
begin
  select * into r from public.sessions where id = p_session_id;
  if not found then raise exception 'Session not found'; end if;

  v_phone := public.loyalty_phone(r.customer_phone);
  v_key := public.loyalty_key(r.customer_phone, r.customer_name, r.loyalty_username);
  select username into v_user from public.loyalty_profiles where loyalty_key = v_key;

  for slot in select * from jsonb_array_elements(public.loyalty_slots(to_jsonb(r))) loop
    select coalesce(sum(extract(epoch from upper(x) - lower(x))), 0)
      into seconds
      from unnest(public.loyalty_play_ranges(to_jsonb(r), now(), slot->>'name')) x;
    booked_mins := least(60, coalesce((slot->>'minutes')::numeric, 0));
    credit := round(least(booked_mins, seconds / 60) / 60 * coalesce((slot->>'rate')::numeric, 0));
    booked_credit := round(booked_mins / 60 * coalesce((slot->>'rate')::numeric, 0));
    if booked_credit > 0 then
      choices := choices || jsonb_build_array(jsonb_build_object(
        'name', slot->>'name',
        'credit', greatest(0, credit),
        'minutes', greatest(0, least(booked_mins, seconds / 60)),
        'booked_credit', booked_credit,
        'booked_minutes', booked_mins
      ));
    end if;
  end loop;

  return public.loyalty_balance(v_key)
    || jsonb_build_object(
      'phone', v_key,
      'loyalty_key', v_key,
      'has_phone', v_phone <> '',
      'username', coalesce(nullif(v_user, ''), nullif(public.loyalty_slug(r.loyalty_username), '')),
      'choices', choices,
      'session_seconds', public.loyalty_seconds(to_jsonb(r), now())
    );
end $$;

create or replace function public.loyalty_checkout(
  p_staff_id uuid,
  p_session_id uuid,
  p_update jsonb,
  p_station text,
  p_source text default 'digital',
  p_note text default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r public.sessions;
  v_key text;
  slot jsonb;
  seconds numeric;
  credit numeric;
  reward public.loyalty_rewards;
  actor text;
  v_source text := coalesce(nullif(trim(p_source), ''), 'digital');
  v_note text := nullif(trim(coalesce(p_note, '')), '');
  allowed text[] := array[
    'status', 'end_time', 'paid', 'payment_method', 'cash_amount', 'online_amount',
    'paid_amount', 'due_amount', 'paid_at', 'amount', 'overtime_amount',
    'discount_amount', 'discount_type', 'discount_value', 'notes', 'extra_stations'
  ];
  k text;
begin
  if v_source not in ('digital', 'physical_card') then
    raise exception 'Unsupported loyalty reward source: %', v_source;
  end if;

  select name into actor from public.staff where id = p_staff_id and active;
  if actor is null then raise exception 'An active staff member is required'; end if;

  select * into r from public.sessions where id = p_session_id for update;
  if not found then raise exception 'Session not found'; end if;

  v_key := public.loyalty_key(r.customer_phone, r.customer_name, r.loyalty_username);
  perform pg_advisory_xact_lock(hashtextextended('loyalty:' || v_key, 0));

  select * into reward from public.loyalty_rewards where session_id = r.id and voided_at is null;
  if found then
    if r.status = 'Completed'
       and lower(reward.station_name) = lower(p_station)
       and coalesce(reward.source, 'digital') = v_source
       and reward.checkout_payload = p_update then
      return to_jsonb(r);
    end if;
    raise exception 'This session already redeemed a reward';
  end if;

  if exists(select 1 from public.loyalty_rewards where session_id = r.id) then
    raise exception 'This returned reward belongs to an earlier checkout; start a new session to redeem it again';
  end if;

  if r.status <> 'Active' or v_key = '' then
    raise exception 'An active gaming session with a customer name, username, or phone is required';
  end if;

  if v_source = 'digital' and (public.loyalty_balance(v_key)->>'available')::int < 1 then
    raise exception 'No free-hour reward is available';
  end if;

  if p_update->>'status' is distinct from 'Completed'
     or coalesce(p_update->>'notes', '') ilike '%[Payment: Waived%'
     or coalesce(p_update->>'notes', '') ilike '%[Internal Sale]%' then
    raise exception 'Complete a regular session to redeem a reward';
  end if;

  for k in select jsonb_object_keys(p_update) loop
    if not k = any(allowed) then
      raise exception 'Unsupported checkout field: %', k;
    end if;
  end loop;

  select x into slot from jsonb_array_elements(public.loyalty_slots(to_jsonb(r))) x where lower(x->>'name') = lower(p_station);
  if slot is null then raise exception 'Select a station in this session'; end if;

  if v_source = 'physical_card' then
    credit := round(least(60, coalesce((slot->>'minutes')::numeric, 0)) / 60 * coalesce((slot->>'rate')::numeric, 0));
  else
    select coalesce(sum(extract(epoch from upper(x) - lower(x))), 0)
      into seconds
      from unnest(public.loyalty_play_ranges(to_jsonb(r), clock_timestamp(), p_station)) x;
    credit := round(least(60, coalesce((slot->>'minutes')::numeric, 0), seconds / 60) / 60 * coalesce((slot->>'rate')::numeric, 0));
  end if;

  if credit <= 0 then raise exception 'The selected station has no eligible playing time'; end if;

  if coalesce((p_update->>'discount_value')::numeric, 0) <> 0
     or coalesce((p_update->>'discount_amount')::numeric, 0) > credit
     or coalesce((p_update->>'discount_amount')::numeric, 0) <= 0 then
    raise exception 'Reward amount changed; reopen checkout and try again';
  end if;

  credit := (p_update->>'discount_amount')::numeric;

  if p_update->>'amount' is null
     or (p_update->>'amount')::numeric <> greatest(0, public.loyalty_bill_base(to_jsonb(r)) + coalesce((p_update->>'overtime_amount')::numeric, 0) - credit) then
    raise exception 'Bill changed; reopen checkout to refresh the free-hour credit';
  end if;

  if coalesce((p_update->>'overtime_amount')::numeric, 0) < 0
     or coalesce((p_update->>'paid_amount')::numeric, 0) < 0
     or coalesce((p_update->>'due_amount')::numeric, 0) < 0
     or coalesce((p_update->>'paid_amount')::numeric, 0) + coalesce((p_update->>'due_amount')::numeric, 0) <> (p_update->>'amount')::numeric then
    raise exception 'Invalid reward checkout payment totals';
  end if;

  if coalesce((p_update->>'cash_amount')::numeric, 0) < 0
     or coalesce((p_update->>'online_amount')::numeric, 0) < 0
     or coalesce((p_update->>'cash_amount')::numeric, 0) + coalesce((p_update->>'online_amount')::numeric, 0) <> coalesce((p_update->>'paid_amount')::numeric, 0) then
    raise exception 'Invalid reward checkout cash/bank totals';
  end if;

  if (p_update->>'amount')::numeric < r.food_total then
    raise exception 'A loyalty reward cannot discount food';
  end if;

  insert into public.loyalty_rewards(session_id, phone, station_name, discount, staff_name, checkout_payload, source, note)
  values (r.id, v_key, slot->>'name', credit, actor, p_update, v_source, v_note);

  p_update := p_update || jsonb_build_object('loyalty_discount', credit);
  r := jsonb_populate_record(r, p_update);

  update public.sessions
  set status = r.status,
      end_time = r.end_time,
      paid = r.paid,
      payment_method = r.payment_method,
      cash_amount = r.cash_amount,
      online_amount = r.online_amount,
      paid_amount = r.paid_amount,
      due_amount = r.due_amount,
      paid_at = r.paid_at,
      amount = r.amount,
      overtime_amount = r.overtime_amount,
      discount_amount = r.discount_amount,
      discount_type = r.discount_type,
      discount_value = r.discount_value,
      notes = r.notes,
      extra_stations = r.extra_stations,
      loyalty_discount = credit
  where id = r.id
  returning * into r;

  return to_jsonb(r);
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

-- Backfill completed sessions that had a valid customer name (no phone number) without touching accounting/inventory.
insert into public.loyalty_visits(session_id, phone, customer_name, played_seconds, stamps, historical, visited_at, start_time, end_time)
select
  s.id,
  public.loyalty_key(s.customer_phone, s.customer_name, s.loyalty_username),
  coalesce(nullif(public.loyalty_name_clean(s.customer_name), ''), nullif(trim(coalesce(s.loyalty_username, '')), ''), public.loyalty_key(s.customer_phone, s.customer_name, s.loyalty_username)),
  coalesce(p.secs, 0),
  floor(coalesce(p.secs, 0) / 3600.0)::int,
  true,
  s.start_time,
  coalesce(p.first_at, s.start_time),
  coalesce(p.last_at, least(s.end_time, coalesce(s.loyalty_completed_at, now())))
from public.sessions s
left join lateral (
  select
    coalesce(floor(sum(extract(epoch from upper(x) - lower(x)))), 0)::int as secs,
    min(lower(x)) as first_at,
    max(upper(x)) as last_at
  from unnest(public.loyalty_play_ranges(to_jsonb(s), coalesce(s.loyalty_completed_at, now()))) x
) p on true
where s.status = 'Completed'
  and public.loyalty_key(s.customer_phone, s.customer_name, s.loyalty_username) <> ''
  and jsonb_array_length(public.loyalty_slots(to_jsonb(s))) > 0
  and coalesce(s.notes, '') not ilike '%[Payment: Waived%'
  and coalesce(s.notes, '') not ilike '%[Internal Sale]%'
  and not exists (select 1 from public.loyalty_visits v where v.session_id = s.id)
on conflict (session_id) do nothing;

alter table public.loyalty_profiles enable row level security;
drop policy if exists loyalty_read on public.loyalty_profiles;
create policy loyalty_read on public.loyalty_profiles for select to anon, authenticated using (true);
revoke all on public.loyalty_profiles from anon, authenticated;
grant select on public.loyalty_profiles to anon, authenticated;

do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'loyalty_profiles') then
    alter publication supabase_realtime add table public.loyalty_profiles;
  end if;
end $$;

revoke all on function
  public.loyalty_slug(text),
  public.loyalty_name_clean(text),
  public.loyalty_key(text, text, text),
  public.loyalty_capture(),
  public.loyalty_accrue(),
  public.loyalty_balance(text),
  public.loyalty_quote(uuid),
  public.loyalty_checkout(uuid, uuid, jsonb, text, text, text),
  public.loyalty_update_customer(uuid, text, text, text, text, boolean)
from public, anon, authenticated;

grant execute on function
  public.loyalty_balance(text),
  public.loyalty_quote(uuid),
  public.loyalty_checkout(uuid, uuid, jsonb, text, text, text),
  public.loyalty_update_customer(uuid, text, text, text, text, boolean)
to anon, authenticated;

notify pgrst, 'reload schema';
commit;
