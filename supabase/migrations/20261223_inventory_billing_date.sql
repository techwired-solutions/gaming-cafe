-- Make inventory movements follow the actual billing date (session start_time),
-- skip deducting stock for backdated sales that occurred before an item was opened
-- or last physically counted (stocktake), preserve audit entry time in recorded_at,
-- support effective dates on manual stock adjustments, and allow admins to restore
-- wrongly deducted pre-opening historical sales in one click.
begin;

do $$ begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'inventory_movements' and column_name = 'recorded_at'
  ) then
    alter table public.inventory_movements add column recorded_at timestamptz;
    update public.inventory_movements set recorded_at = created_at;
    alter table public.inventory_movements alter column recorded_at set default now();
    alter table public.inventory_movements alter column recorded_at set not null;
  end if;
end $$;

alter table public.inventory_movements add column if not exists reversed_at timestamptz;
alter table public.inventory_movements add column if not exists reversed_by text;

-- Earliest active opening/restock timestamp for an item (falls back to item creation date).
create or replace function public.inventory_tracking_start(p_item_id uuid)
returns timestamptz language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(
    (select min(m.created_at) from public.inventory_movements m
     where m.item_id = p_item_id
       and m.reversed_at is null
       and m.movement_type in ('opening', 'restock')),
    (select i.created_at from public.inventory_items i where i.id = p_item_id)
  )
$$;

-- Recompute chronological balance_after values for an item after a backdated movement or reversal.
-- Stocktake ('adjustment') rows act as physical-count checkpoints so later balances stay anchored.
create or replace function public.inventory_recalc_balances(p_item_id uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_row record;
  v_running numeric := 0;
begin
  for v_row in
    select id, movement_type, quantity_change, balance_after, reversed_at
    from public.inventory_movements
    where item_id = p_item_id
    order by created_at asc, recorded_at asc, id asc
  loop
    if v_row.reversed_at is not null then
      update public.inventory_movements
      set balance_after = greatest(0, round(v_running, 3))
      where id = v_row.id and balance_after is distinct from greatest(0, round(v_running, 3));
      continue;
    end if;

    if v_row.movement_type = 'adjustment' then
      v_running := v_row.balance_after;
    else
      v_running := v_running + v_row.quantity_change;
      update public.inventory_movements
      set balance_after = greatest(0, round(v_running, 3))
      where id = v_row.id and balance_after is distinct from greatest(0, round(v_running, 3));
    end if;
  end loop;
end $$;

-- Drop old 6-arg signature so PostgREST resolves the 7-arg defaulted function unambiguously.
drop function if exists public.inventory_adjust_stock(uuid, uuid, text, numeric, text, numeric);

create or replace function public.inventory_adjust_stock(
  p_staff_id uuid,
  p_item_id uuid,
  p_type text,
  p_quantity numeric,
  p_reason text,
  p_unit_cost numeric default null,
  p_effective_at timestamptz default null
)
returns numeric language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_staff text;
  v_item public.inventory_items;
  v_change numeric;
  v_balance numeric;
  v_effective_at timestamptz := coalesce(p_effective_at, now());
  v_latest_at timestamptz;
begin
  select name into v_staff from public.staff where id = p_staff_id and active;
  if not found then raise exception 'An active staff account is required.'; end if;
  if p_type not in ('restock', 'usage', 'waste', 'adjustment', 'return') or p_type is null then
    raise exception 'Invalid movement type.';
  end if;
  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'Add a reason for this stock change.';
  end if;
  if p_quantity is null or p_quantity < 0 then
    raise exception 'Quantity must be zero or greater.';
  end if;
  if p_type <> 'adjustment' and p_quantity = 0 then
    raise exception 'Quantity must be greater than zero.';
  end if;

  select * into v_item from public.inventory_items where id = p_item_id and active for update;
  if not found then raise exception 'Choose an active inventory item.'; end if;

  v_change := case
    when p_type = 'adjustment' then round(p_quantity, 3) - v_item.quantity
    when p_type in ('usage', 'waste') then -round(p_quantity, 3)
    else round(p_quantity, 3)
  end;
  v_balance := v_item.quantity + v_change;
  if v_balance < 0 then
    raise exception 'Insufficient stock for %. Available: % %.', v_item.name, v_item.quantity, v_item.unit;
  end if;
  if p_unit_cost < 0 then raise exception 'Unit cost cannot be negative.'; end if;
  if v_item.category = 'Gaming equipment' and p_type = 'return' and round(p_quantity, 3) > v_item.issued_quantity then
    raise exception 'Only % % are currently issued. Check the return quantity.', v_item.issued_quantity, v_item.unit;
  end if;
  if v_change = 0 then return v_balance; end if;

  select max(created_at) into v_latest_at
  from public.inventory_movements
  where item_id = p_item_id and reversed_at is null;

  update public.inventory_items set
    quantity = v_balance,
    issued_quantity = case
      when category = 'Gaming equipment' and p_type = 'usage' then issued_quantity + round(p_quantity, 3)
      when category = 'Gaming equipment' and p_type = 'return' then issued_quantity - round(p_quantity, 3)
      else issued_quantity
    end,
    unit_cost = case when p_type = 'restock' then coalesce(p_unit_cost, unit_cost) else unit_cost end
  where id = p_item_id;

  insert into public.inventory_movements(
    item_id, movement_type, quantity_change, balance_after, unit_cost, reason, staff_id, staff_name, created_at, recorded_at
  ) values (
    p_item_id, p_type, v_change, v_balance, coalesce(p_unit_cost, v_item.unit_cost),
    trim(p_reason), p_staff_id, v_staff, v_effective_at, now()
  );

  if v_latest_at is not null and v_effective_at < v_latest_at then
    perform public.inventory_recalc_balances(p_item_id);
  end if;

  return v_balance;
end $$;

-- Admin-only helper to undo a wrongly deducted historical/pre-opening sale movement
-- without deleting the audit row or corrupting future edits to that old session.
create or replace function public.inventory_reverse_sale_movement(
  p_staff_id uuid,
  p_movement_id uuid
)
returns numeric language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_staff text;
  v_mov public.inventory_movements;
  v_item public.inventory_items;
  v_restore numeric;
  v_new_qty numeric;
begin
  select name into v_staff from public.staff where id = p_staff_id and active and role = 'admin';
  if not found then raise exception 'An active admin is required to restore deducted stock.'; end if;

  select * into v_mov from public.inventory_movements where id = p_movement_id for update;
  if not found then raise exception 'Movement record not found.'; end if;
  if v_mov.movement_type <> 'sale' or v_mov.quantity_change >= 0 or v_mov.session_id is null then
    raise exception 'Only session sale deductions can be restored here.';
  end if;
  if v_mov.reversed_at is not null then
    select quantity into v_new_qty from public.inventory_items where id = v_mov.item_id;
    return coalesce(v_new_qty, 0);
  end if;

  select * into v_item from public.inventory_items where id = v_mov.item_id for update;
  if not found then raise exception 'Inventory item no longer exists.'; end if;

  v_restore := abs(v_mov.quantity_change);
  v_new_qty := round(v_item.quantity + v_restore, 3);

  update public.inventory_movements
  set reversed_at = now(), reversed_by = v_staff
  where id = v_mov.id;

  update public.inventory_items
  set quantity = v_new_qty
  where id = v_item.id;

  update public.inventory_session_stock
  set quantity = greatest(0, round(quantity - v_restore, 3))
  where session_id = v_mov.session_id and item_id = v_item.id;

  perform public.inventory_recalc_balances(v_item.id);
  return v_new_qty;
end $$;

-- Date-aware session stock tracking:
--   1. Stamps inventory_movements.created_at with the session's billing date (start_time).
--   2. Records actual entry time in recorded_at.
--   3. Skips new deductions whose billing date is strictly before the item's opening/restock
--      date or latest physical stocktake ('adjustment'), because newer counts already exclude
--      those earlier sales.
--   4. Keeps existing allocated sessions' reversal/edit logic intact.
create or replace function public.inventory_track_session()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_item public.inventory_items;
  v_old_food jsonb := '[]';
  v_new_food jsonb := '[]';
  v_old numeric;
  v_new numeric;
  v_allocated numeric;
  v_target numeric;
  v_delta numeric;
  v_balance numeric;
  v_session uuid;
  v_staff uuid;
  v_name text;
  v_effective_at timestamptz;
  v_tracking_start timestamptz;
  v_last_stocktake timestamptz;
  v_latest_at timestamptz;
  v_reason text;
  v_is_backdated boolean;
begin
  if TG_OP = 'DELETE' and public.archive_is_cleanup() then return OLD; end if;

  if TG_OP <> 'INSERT' then
    v_session := OLD.id; v_staff := OLD.staff_id; v_name := OLD.staff_name;
    if OLD.status <> 'Cancelled' then v_old_food := coalesce(OLD.food_items, '[]'); end if;
  end if;
  if TG_OP <> 'DELETE' then
    v_session := NEW.id; v_staff := NEW.staff_id; v_name := NEW.staff_name;
    if NEW.status <> 'Cancelled' then v_new_food := coalesce(NEW.food_items, '[]'); end if;
  end if;

  v_effective_at := case
    when TG_OP = 'DELETE' then coalesce(OLD.start_time, OLD.created_at, now())
    else coalesce(NEW.start_time, NEW.created_at, now())
  end;
  v_is_backdated := (v_effective_at at time zone 'Asia/Kathmandu')::date < (now() at time zone 'Asia/Kathmandu')::date;

  -- Deterministic lock order prevents two multi-item orders deadlocking each other.
  for v_item in
    select i.* from public.inventory_items i
    where (
      i.active and exists (
        select 1 from jsonb_array_elements(v_old_food || v_new_food) f
        where public.inventory_food_matches_item(f, i)
      )
    ) or exists (
      select 1 from public.inventory_session_stock a
      where a.session_id = v_session and a.item_id = i.id and a.quantity > 0
    )
    order by i.id for update
  loop
    select coalesce(sum(greatest(0, (f->>'qty')::numeric)), 0)
      into v_old
      from jsonb_array_elements(v_old_food) f
      where public.inventory_food_matches_item(f, v_item);

    select coalesce(sum(greatest(0, (f->>'qty')::numeric)), 0)
      into v_new
      from jsonb_array_elements(v_new_food) f
      where public.inventory_food_matches_item(f, v_item);

    select quantity into v_allocated from public.inventory_session_stock where session_id = v_session and item_id = v_item.id;
    v_allocated := coalesce(v_allocated, 0);

    v_target := case
      when TG_OP = 'DELETE' or (TG_OP <> 'DELETE' and NEW.status = 'Cancelled') then 0
      else greatest(0, v_allocated + (v_new - v_old) * v_item.units_per_sale)
    end;
    if not v_item.active then v_target := least(v_target, v_allocated); end if;
    v_target := round(v_target, 3);
    v_delta := v_target - v_allocated;

    if v_delta = 0 then
      -- If only the session billing date changed on an already-allocated session, keep its movement date aligned.
      if TG_OP = 'UPDATE' and v_allocated > 0 and NEW.start_time is distinct from OLD.start_time then
        update public.inventory_movements
        set created_at = v_effective_at
        where session_id = v_session
          and item_id = v_item.id
          and movement_type = 'sale'
          and reversed_at is null
          and created_at is distinct from v_effective_at;
        if found then
          perform public.inventory_recalc_balances(v_item.id);
        end if;
      end if;
      continue;
    end if;

    -- Do not deduct stock for new sales dated strictly before this item's opening/restock date
    -- or before a later physical stocktake, since that newer shelf count already reflects earlier sales.
    if v_delta > 0 and v_allocated = 0 then
      v_tracking_start := public.inventory_tracking_start(v_item.id);
      select max(created_at) into v_last_stocktake
      from public.inventory_movements
      where item_id = v_item.id
        and reversed_at is null
        and movement_type = 'adjustment';

      if (v_tracking_start is not null and v_effective_at < v_tracking_start)
         or (v_last_stocktake is not null and v_effective_at < v_last_stocktake) then
        continue;
      end if;
    end if;

    v_balance := v_item.quantity - v_delta;
    if v_balance < 0 then
      raise exception 'Insufficient stock for %. Available: % %.', v_item.name, v_item.quantity, v_item.unit;
    end if;

    select max(created_at) into v_latest_at
    from public.inventory_movements
    where item_id = v_item.id and reversed_at is null;

    v_reason := case
      when TG_OP = 'DELETE' then 'Session deleted: stock returned'
      when v_delta > 0 and v_is_backdated then
        'Backdated food order (entered ' || to_char(now() at time zone 'Asia/Kathmandu', 'DD Mon') || ')'
      when v_delta > 0 then 'Food order added'
      else 'Food order reduced or cancelled'
    end;

    update public.inventory_items set quantity = v_balance where id = v_item.id;
    insert into public.inventory_movements(
      item_id, session_id, movement_type, quantity_change, balance_after, unit_cost, reason, staff_id, staff_name, created_at, recorded_at
    ) values (
      v_item.id,
      v_session,
      case when v_delta > 0 then 'sale' else 'return' end,
      -v_delta,
      v_balance,
      v_item.unit_cost,
      v_reason,
      v_staff,
      coalesce(nullif(v_name, ''), 'Session order'),
      v_effective_at,
      now()
    );

    if v_latest_at is not null and v_effective_at < v_latest_at then
      perform public.inventory_recalc_balances(v_item.id);
    end if;

    if TG_OP <> 'DELETE' then
      insert into public.inventory_session_stock(session_id, item_id, quantity)
      values (v_session, v_item.id, v_target)
      on conflict (session_id, item_id) do update set quantity = excluded.quantity;
    end if;
  end loop;

  if TG_OP = 'DELETE' then return OLD; end if;
  return NEW;
end $$;

drop trigger if exists inventory_session_sales on public.sessions;
create trigger inventory_session_sales
  after insert or update of food_items, status, start_time on public.sessions
  for each row execute function public.inventory_track_session();

-- One-time safe date alignment: move existing session-linked sale movements from entry date
-- to their session's actual billing date (recorded_at keeps the original entry timestamp).
-- NOTE: Current stock quantities are NOT auto-modified to avoid double-restoring items that
-- were already corrected manually; use "Restore stock" in Inventory → Stock movement history
-- on any sale flagged "Before opening stock".
update public.inventory_movements m
set created_at = coalesce(s.start_time, s.created_at)
from public.sessions s
where m.session_id = s.id
  and m.movement_type = 'sale'
  and m.reversed_at is null
  and coalesce(s.start_time, s.created_at) is not null
  and m.created_at <> coalesce(s.start_time, s.created_at);

do $$
declare
  v_item_id uuid;
begin
  for v_item_id in
    select distinct item_id from public.inventory_movements
  loop
    perform public.inventory_recalc_balances(v_item_id);
  end loop;
end $$;

revoke all on function
  public.inventory_tracking_start(uuid),
  public.inventory_recalc_balances(uuid),
  public.inventory_adjust_stock(uuid, uuid, text, numeric, text, numeric, timestamptz),
  public.inventory_reverse_sale_movement(uuid, uuid),
  public.inventory_track_session()
from public;

grant execute on function
  public.inventory_adjust_stock(uuid, uuid, text, numeric, text, numeric, timestamptz),
  public.inventory_reverse_sale_movement(uuid, uuid)
to anon, authenticated;

notify pgrst, 'reload schema';
commit;
