-- Issue #19: what a shop sees and can call = plan feature (or platform override) ∩ module enabled by the shop
-- ∩ role permission ∩ branch scope. Activity is only the starting default; the owner can switch modules on or off
-- within what the platform allows. Nothing is deleted when a module is switched off (it is only hidden and refused).

-- 1) The order inbox (D1) becomes a module the platform can allow or block like the others; every plan includes it.
UPDATE plans SET features = features || '["orders"]'::jsonb WHERE NOT features ? 'orders';

-- 2) The shop's own module choices (absent row = enabled, so existing shops keep what they had unless step 4 applies).
CREATE TABLE tenant_modules (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  module text NOT NULL CHECK (module IN ('kitchen','production','workshop','purchases','cash','orders','online')),
  enabled boolean NOT NULL,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, module)
);
ALTER TABLE tenant_modules ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_modules FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_modules_tenant ON tenant_modules USING (tenant_id=app_tenant()) WITH CHECK (tenant_id=app_tenant());
GRANT SELECT,INSERT,UPDATE ON tenant_modules TO app_runtime;

-- 3) Default per activity (kept in sync with src/entitlements.ts MODULES; a test compares both).
--    No activity recorded = a general shop that keeps every module (former behaviour).
CREATE FUNCTION module_default_enabled(p_activities jsonb, p_module text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_activities IS NULL OR jsonb_typeof(p_activities)<>'array' OR jsonb_array_length(p_activities)=0 THEN true
    WHEN p_module='kitchen'    THEN p_activities ?| ARRAY['grill','restaurant']
    WHEN p_module='production' THEN p_activities ?| ARRAY['butcher','grill']
    WHEN p_module='workshop'   THEN p_activities ?| ARRAY['mechanic']
    WHEN p_module IN ('orders','online') THEN p_activities ?| ARRAY['butcher','grill','restaurant','grocery']
    ELSE true END $$;

-- 4) Existing shops: apply the activity default ONLY to modules the shop never used (no record of that kind),
--    so a shop that already works with a module keeps it; the owner can switch any of them back on.
CREATE FUNCTION tenant_backfill_module_defaults(p_tenant uuid) RETURNS void
LANGUAGE sql SECURITY INVOKER AS $$
  INSERT INTO tenant_modules (tenant_id, module, enabled)
  SELECT t.id, m.module, false
    FROM tenants t CROSS JOIN (VALUES ('kitchen'),('production'),('workshop'),('orders'),('online')) AS m(module)
   WHERE t.id=p_tenant
     AND NOT module_default_enabled(t.settings->'activities', m.module)
     AND NOT CASE m.module
       WHEN 'kitchen'    THEN EXISTS (SELECT 1 FROM sales_order_lines l WHERE l.tenant_id=t.id AND l.prep_required)
       WHEN 'production' THEN EXISTS (SELECT 1 FROM production_orders p WHERE p.tenant_id=t.id)
       WHEN 'workshop'   THEN EXISTS (SELECT 1 FROM workshop_vehicles v WHERE v.tenant_id=t.id) OR EXISTS (SELECT 1 FROM workshop_orders w WHERE w.tenant_id=t.id)
       WHEN 'orders'     THEN EXISTS (SELECT 1 FROM order_requests r WHERE r.tenant_id=t.id)
                           OR EXISTS (SELECT 1 FROM item_option_groups g WHERE g.tenant_id=t.id)
       -- any trace of the online menu counts, published or not: settings, dish cards, photos/videos, web orders
       WHEN 'online'     THEN EXISTS (SELECT 1 FROM shop_menu_settings s WHERE s.tenant_id=t.id)
                           OR EXISTS (SELECT 1 FROM item_menu x WHERE x.tenant_id=t.id)
                           OR EXISTS (SELECT 1 FROM item_media x WHERE x.tenant_id=t.id)
                           OR EXISTS (SELECT 1 FROM order_requests r WHERE r.tenant_id=t.id AND r.channel='web')
     END
  ON CONFLICT DO NOTHING $$;
REVOKE ALL ON FUNCTION tenant_backfill_module_defaults(uuid) FROM PUBLIC;
-- runs as the migration owner, one shop at a time inside its own tenant context (RLS stays on)
DO $$ DECLARE t uuid; BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    PERFORM tenant_backfill_module_defaults(t);
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;

-- 5) Platform controls: 'orders' can be allowed/blocked per shop; a TRIAL shop cannot be given modules beyond its plan
--    (paid plans may receive add-ons). Same function as 015 otherwise.
CREATE OR REPLACE FUNCTION platform_set_tenant_controls(
  p_actor uuid,p_tenant uuid,p_plan text,p_status text,p_reason text,p_limits jsonb,p_features jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_before jsonb; v_after jsonb; v_key text; v_int int;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM platform_admins WHERE user_id=p_actor)
    THEN RAISE EXCEPTION 'platform admin required' USING ERRCODE='42501'; END IF;
  IF p_plan IS NOT NULL AND NOT EXISTS(SELECT 1 FROM plans WHERE id=p_plan AND id<>'tiny')
    THEN RAISE EXCEPTION 'unknown plan' USING ERRCODE='22023'; END IF;
  IF p_status IS NOT NULL AND p_status NOT IN ('active','suspended')
    THEN RAISE EXCEPTION 'invalid tenant status' USING ERRCODE='22023'; END IF;
  IF p_status='suspended' AND NULLIF(trim(p_reason),'') IS NULL
    THEN RAISE EXCEPTION 'suspension reason required' USING ERRCODE='22023'; END IF;
  IF p_limits IS NOT NULL AND jsonb_typeof(p_limits)<>'object'
    THEN RAISE EXCEPTION 'limits must be an object' USING ERRCODE='22023'; END IF;
  IF p_features IS NOT NULL AND jsonb_typeof(p_features)<>'object'
    THEN RAISE EXCEPTION 'features must be an object' USING ERRCODE='22023'; END IF;
  IF p_features IS NOT NULL THEN
    FOR v_key IN SELECT jsonb_object_keys(p_features) LOOP
      IF v_key NOT IN ('kitchen','workshop','purchases','cash','production','bookings','delivery','online','orders')
        THEN RAISE EXCEPTION 'unsupported feature %',v_key USING ERRCODE='22023'; END IF;
      IF jsonb_typeof(p_features->v_key)<>'boolean'
        THEN RAISE EXCEPTION 'feature must be boolean' USING ERRCODE='22023'; END IF;
    END LOOP;
  END IF;
  IF p_limits IS NOT NULL THEN
    FOR v_key IN SELECT jsonb_object_keys(p_limits) LOOP
      IF v_key NOT IN ('max_users','max_items','max_branches','max_customers','max_monthly_orders') THEN
        RAISE EXCEPTION 'unsupported limit %',v_key USING ERRCODE='22023'; END IF;
      IF p_limits->v_key <> 'null'::jsonb THEN
        IF (p_limits->>v_key) !~ '^[0-9]{1,8}$' THEN
          RAISE EXCEPTION 'limit % must be positive integer',v_key USING ERRCODE='22023'; END IF;
        v_int := (p_limits->>v_key)::int;
        IF v_int<1 OR v_int>10000000 THEN
          RAISE EXCEPTION 'limit out of range' USING ERRCODE='22023'; END IF;
      END IF;
    END LOOP;
  END IF;
  PERFORM set_config('app.tenant_id',p_tenant::text,true);
  PERFORM pg_advisory_xact_lock(1917, hashtext(p_tenant::text));      -- module changes wait for in-flight module writes (see 7)
  SELECT jsonb_build_object('plan',t.plan_id,'status',t.status,'reason',t.status_reason,'trialEnd',t.trial_expires_at,'limits',to_jsonb(q))
    INTO v_before FROM tenants t LEFT JOIN tenant_quotas q ON q.tenant_id=t.id WHERE t.id=p_tenant FOR NO KEY UPDATE OF t;   -- does not block inserts' key-share locks
  IF v_before IS NULL THEN RETURN false; END IF;
  UPDATE tenants
    SET plan_id=COALESCE(p_plan,plan_id),
        status=COALESCE(p_status,status),
        status_reason=CASE WHEN p_status='active' THEN NULL
                          WHEN p_status='suspended' THEN left(p_reason,300)
                          ELSE status_reason END,
        status_changed_at=CASE WHEN p_status IS NULL THEN status_changed_at ELSE now() END
   WHERE id=p_tenant;
  IF (p_limits IS NOT NULL AND p_limits<>'{}'::jsonb) OR p_features IS NOT NULL THEN
    INSERT INTO tenant_quotas (tenant_id) VALUES (p_tenant) ON CONFLICT DO NOTHING;
    UPDATE tenant_quotas SET
      max_users=CASE WHEN p_limits ? 'max_users' THEN (p_limits->>'max_users')::int ELSE max_users END,
      max_items=CASE WHEN p_limits ? 'max_items' THEN (p_limits->>'max_items')::int ELSE max_items END,
      max_branches=CASE WHEN p_limits ? 'max_branches' THEN (p_limits->>'max_branches')::int ELSE max_branches END,
      max_customers=CASE WHEN p_limits ? 'max_customers' THEN (p_limits->>'max_customers')::int ELSE max_customers END,
      max_monthly_orders=CASE WHEN p_limits ? 'max_monthly_orders' THEN (p_limits->>'max_monthly_orders')::int ELSE max_monthly_orders END,
      feature_overrides=COALESCE(p_features,feature_overrides)
      WHERE tenant_id=p_tenant;
  END IF;
  -- a trial cannot carry a module its plan does not include (checked on the final state; the whole call is undone)
  IF EXISTS (SELECT 1 FROM tenants t JOIN plans p ON p.id=t.plan_id JOIN tenant_quotas q ON q.tenant_id=t.id,
                    jsonb_each(q.feature_overrides) f
              WHERE t.id=p_tenant AND t.plan_id='trial' AND f.value='true'::jsonb AND NOT p.features ? f.key)
    THEN RAISE EXCEPTION 'a trial shop cannot receive modules outside its plan' USING ERRCODE='TJ403'; END IF;
  SELECT jsonb_build_object('plan',t.plan_id,'status',t.status,'reason',t.status_reason,'trialEnd',t.trial_expires_at,'limits',to_jsonb(q))
    INTO v_after FROM tenants t LEFT JOIN tenant_quotas q ON q.tenant_id=t.id WHERE t.id=p_tenant;
  INSERT INTO platform_audit(actor_user_id,action,meta)
    VALUES(p_actor,'tenant.controls_changed',jsonb_build_object('tenantId',p_tenant,'before',v_before,'after',v_after));
  RETURN true;
END $$;

-- 6) New shops get the activity default written at creation (called by the runtime inside the new shop's context).
CREATE FUNCTION tenant_apply_module_defaults(p_tenant uuid) RETURNS void
LANGUAGE sql SECURITY INVOKER AS $$
  INSERT INTO tenant_modules (tenant_id, module, enabled)
  SELECT t.id, m.module, module_default_enabled(t.settings->'activities', m.module)
    FROM tenants t CROSS JOIN (VALUES ('kitchen'),('production'),('workshop'),('purchases'),('cash'),('orders'),('online')) AS m(module)
   WHERE t.id=p_tenant
  ON CONFLICT DO NOTHING $$;
GRANT EXECUTE ON FUNCTION tenant_apply_module_defaults(uuid), module_default_enabled(jsonb,text) TO app_runtime;

-- 7) The module is checked AGAIN inside the transaction that creates the work (Issue #19 review, TIJ-R02c): the API check
--    and the write are not the same transaction. Writers take a shared per-shop lock, module changes (owner route,
--    platform controls) take it exclusively, so a module switched off cannot receive new work committed after it.
--    Only NEW work is refused; existing records stay readable when the module is back, and finishing them is the
--    owner's job before switching off (see the API). Maintenance sessions (migrations, restore) have no shop context.
CREATE FUNCTION tenant_module_effective(p_tenant uuid, p_module text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(CASE WHEN jsonb_typeof(q.feature_overrides->p_module)='boolean' THEN (q.feature_overrides->>p_module)::boolean
                       ELSE p.features ? p_module END, false)
     AND NOT EXISTS (SELECT 1 FROM tenant_modules tm WHERE tm.tenant_id=p_tenant AND tm.module=p_module AND NOT tm.enabled)
    FROM tenants t JOIN plans p ON p.id=t.plan_id LEFT JOIN tenant_quotas q ON q.tenant_id=t.id WHERE t.id=p_tenant $$;

CREATE FUNCTION enforce_tenant_module() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE m text := TG_ARGV[0];
BEGIN
  IF app_tenant() IS NULL THEN RETURN NEW; END IF;
  IF m = 'kitchen' THEN                                                  -- only lines sent to the kitchen
    IF NOT NEW.prep_required THEN RETURN NEW; END IF;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(1917, hashtext(NEW.tenant_id::text));
  IF NOT COALESCE(tenant_module_effective(NEW.tenant_id, m), false) THEN
    RAISE EXCEPTION 'module % is not enabled for this shop', m USING ERRCODE='TJM01';
  END IF;
  RETURN NEW;
END $$;
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT * FROM (VALUES ('workshop_vehicles','workshop'),('workshop_orders','workshop'),('production_orders','production'),
      ('order_requests','orders'),('cash_sessions','cash'),('suppliers','purchases'),('purchase_receipts','purchases'),
      ('sales_order_lines','kitchen')) AS x(tbl, module) LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_module(%L)',
      r.tbl||'_module', r.tbl, r.module);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION tenant_module_effective(uuid,text) TO app_runtime;

-- 8) The same check for application transactions that do not insert into a module table (public checkout, acceptance,
--    menu/media changes, role grants). Called as the FIRST statement of the transaction: lock order is always
--    "module lock, then rows", the same as the module switches (owner route, platform controls).
CREATE FUNCTION assert_tenant_module(p_module text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(1917, hashtext(app_tenant()::text));
  IF NOT COALESCE(tenant_module_effective(app_tenant(), p_module), false) THEN
    RAISE EXCEPTION 'module % is not enabled for this shop', p_module USING ERRCODE='TJM01';
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION assert_tenant_module(text) TO app_runtime;

-- 9) The branch an audit entry belongs to, derived when it is READ (the journal itself stays immutable): the record's
--    branch for branch records, else a branchId written in the entry, else none (shop-wide entry).
CREATE FUNCTION audit_entry_branch(p_ref_type text, p_ref_id uuid, p_after jsonb, p_meta jsonb) RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT CASE p_ref_type
    WHEN 'sales_order'      THEN (SELECT branch_id FROM sales_orders WHERE id=p_ref_id)
    WHEN 'order_request'    THEN (SELECT branch_id FROM order_requests WHERE id=p_ref_id)
    WHEN 'workshop_order'   THEN (SELECT branch_id FROM workshop_orders WHERE id=p_ref_id)
    WHEN 'vehicle'          THEN (SELECT branch_id FROM workshop_vehicles WHERE id=p_ref_id)
    WHEN 'cash_session'     THEN (SELECT branch_id FROM cash_sessions WHERE id=p_ref_id)
    WHEN 'purchase_receipt' THEN (SELECT branch_id FROM purchase_receipts WHERE id=p_ref_id)
    WHEN 'production_order' THEN (SELECT branch_id FROM production_orders WHERE id=p_ref_id)
    WHEN 'branch'           THEN p_ref_id
    ELSE CASE WHEN COALESCE(p_after->>'branchId', p_meta->>'branchId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN COALESCE(p_after->>'branchId', p_meta->>'branchId')::uuid END
  END $$;
GRANT EXECUTE ON FUNCTION audit_entry_branch(text,uuid,jsonb,jsonb) TO app_runtime;

-- 10) Unfinished work per module (one definition, used by the API and below) and the DRAIN check: a module that is off
--     (platform, plan) but still has unfinished work accepts only the steps that finish it. The check runs as the FIRST
--     statement of the finishing transaction, under the same shared module lock as every other module write.
CREATE FUNCTION tenant_module_open_work(p_module text) RETURNS int
LANGUAGE sql STABLE AS $$
  SELECT CASE p_module
    WHEN 'kitchen'  THEN (SELECT count(DISTINCT o.id)::int FROM sales_orders o JOIN sales_order_lines l
                            ON l.tenant_id=o.tenant_id AND l.order_id=o.id AND l.prep_required
                          WHERE o.state IN ('confirmed','in_preparation','ready'))
    WHEN 'workshop' THEN (SELECT count(*)::int FROM workshop_orders WHERE state IN ('approved','in_progress','completed'))
    WHEN 'orders'   THEN (SELECT count(*)::int FROM order_requests r JOIN sales_orders o ON o.tenant_id=r.tenant_id AND o.id=r.sales_order_id
                          WHERE r.status='accepted' AND o.state IN ('confirmed','in_preparation','ready'))
    WHEN 'cash'     THEN (SELECT count(*)::int FROM cash_sessions WHERE closed_at IS NULL)
    ELSE 0 END $$;
CREATE FUNCTION assert_tenant_module_or_drain(p_module text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(1917, hashtext(app_tenant()::text));
  IF COALESCE(tenant_module_effective(app_tenant(), p_module), false) THEN RETURN; END IF;
  IF tenant_module_open_work(p_module) > 0 THEN RETURN; END IF;               -- draining: finishing is still allowed
  RAISE EXCEPTION 'module % is not enabled for this shop', p_module USING ERRCODE='TJM01';
END $$;
GRANT EXECUTE ON FUNCTION tenant_module_open_work(text), assert_tenant_module_or_drain(text) TO app_runtime;
