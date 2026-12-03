-- S5A2-F04: sanitized correction history and pre-release replication v2 cutover.
-- No accounting effects. Old feed rows are retained; old cursors must rebootstrap.
DO $preconditions$
BEGIN
    IF session_user <> 'dokana_migration_login' OR current_user <> 'shop_app_migrator' THEN
        RAISE EXCEPTION '0041 requires the approved migration login and role';
    END IF;
END
$preconditions$;

-- Drain writers before changing capture, backfilling, and sealing replay boundaries.
-- This is the same managed-table set as 0027, plus operation completion.
LOCK TABLE
    ledger.stores, ledger.devices, ledger.document_sequences, ledger.app_settings,
    ledger.customers, ledger.suppliers, ledger.products, ledger.product_units,
    ledger.money_accounts, ledger.accounting_periods, ledger.expense_categories,
    ledger.money_movements, ledger.customer_ledger_entries,
    ledger.supplier_ledger_entries, ledger.owner_ledger_entries,
    ledger.stock_balances, ledger.inventory_movements, ledger.manual_inventory_entries,
    ledger.sales, ledger.sale_items, ledger.sale_payments, ledger.purchase_invoices,
    ledger.purchase_items, ledger.goods_receipts, ledger.goods_receipt_items,
    ledger.customer_payments, ledger.customer_payment_allocations,
    ledger.sale_customer_credit_applications, ledger.supplier_payments,
    ledger.supplier_payment_allocations, ledger.expenses, ledger.expense_payments,
    ledger.money_transfers, ledger.sale_returns, ledger.sale_return_items,
    ledger.sale_return_settlements, ledger.supplier_returns, ledger.supplier_return_items,
    ledger.supplier_return_settlements, ledger.stock_counts, ledger.stock_count_items,
    platform.store_memberships, platform.subscriptions, platform.license_issuances,
    sync.processed_operations
IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE sync.expense_correction_history (
    store_id uuid NOT NULL REFERENCES ledger.stores(id) ON DELETE RESTRICT,
    id uuid NOT NULL,
    original_expense_id uuid NOT NULL,
    action text NOT NULL CHECK (action IN ('expenses.cancel', 'expenses.edit')),
    occurred_at timestamptz NOT NULL,
    business_date date NOT NULL,
    posting_date date NOT NULL,
    accounting_period_id uuid NOT NULL,
    amount_delta_minor bigint NOT NULL CHECK (amount_delta_minor < 0),
    replacement_expense_id uuid,
    version bigint NOT NULL DEFAULT 1 CHECK (version = 1),
    PRIMARY KEY (store_id, id),
    FOREIGN KEY (store_id, id) REFERENCES sync.processed_operations(store_id, operation_id),
    FOREIGN KEY (store_id, original_expense_id) REFERENCES ledger.expenses(store_id, id),
    FOREIGN KEY (store_id, replacement_expense_id) REFERENCES ledger.expenses(store_id, id),
    FOREIGN KEY (store_id, accounting_period_id) REFERENCES ledger.accounting_periods(store_id, id),
    CHECK ((action = 'expenses.cancel' AND replacement_expense_id IS NULL)
        OR (action = 'expenses.edit' AND replacement_expense_id IS NOT NULL
            AND replacement_expense_id <> original_expense_id))
);
CREATE INDEX idx_expense_correction_history_original
    ON sync.expense_correction_history(store_id, original_expense_id);

-- One projection for both historical backfill and future completion. STRICT casts,
-- NOT NULL, FKs and amount/identity checks fail the transaction on malformed history.
CREATE FUNCTION sync.project_expense_correction_v2(p sync.processed_operations)
RETURNS sync.expense_correction_history
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    result sync.expense_correction_history;
    original_amount bigint;
BEGIN
    IF p.status <> 'applied' OR p.action NOT IN ('expenses.cancel', 'expenses.edit')
       OR (p.response_body ->> 'operationId')::uuid IS DISTINCT FROM p.operation_id THEN
        RAISE EXCEPTION 'EXPENSE_CORRECTION_HISTORY_SOURCE_INVALID' USING ERRCODE = '23514';
    END IF;
    result.store_id := p.store_id;
    result.id := p.operation_id;
    result.original_expense_id := (p.response_body #>> '{target,expenseId}')::uuid;
    result.action := p.action;
    result.occurred_at := (p.response_body ->> 'occurredAt')::timestamptz;
    result.business_date := (p.response_body ->> 'businessDate')::date;
    result.posting_date := (p.response_body ->> 'postingDate')::date;
    result.accounting_period_id := (p.response_body ->> 'accountingPeriodId')::uuid;
    result.amount_delta_minor := (p.response_body #>> '{reversal,amountDeltaMinor}')::bigint;
    result.replacement_expense_id := (p.response_body #>> '{replacement,expense,id}')::uuid;
    result.version := 1;
    SELECT e.amount_minor INTO original_amount FROM ledger.expenses e
    WHERE e.store_id = p.store_id AND e.id = result.original_expense_id AND e.status = 'cancelled';
    IF original_amount IS NULL OR result.amount_delta_minor IS DISTINCT FROM -original_amount THEN
        RAISE EXCEPTION 'EXPENSE_CORRECTION_HISTORY_AMOUNT_INVALID' USING ERRCODE = '23514';
    END IF;
    RETURN result;
END
$function$;

-- Every existing posted Expense has an allocated Store stream (0022+).
-- Iterate that protected registry with tenant context: forced source RLS stays on.
DO $backfill$
DECLARE
    target_store uuid;
    prior_store text := current_setting('app.store_id', true);
BEGIN
    FOR target_store IN SELECT store_id FROM sync.store_change_watermarks_v1 LOOP
        PERFORM set_config('app.store_id', target_store::text, true);
        INSERT INTO sync.expense_correction_history
        SELECT (sync.project_expense_correction_v2(p)).*
        FROM sync.processed_operations p
        WHERE p.store_id=target_store AND p.status='applied'
          AND p.action IN ('expenses.cancel','expenses.edit');
    END LOOP;
    PERFORM set_config('app.store_id', coalesce(prior_store,''), true);
END
$backfill$;

ALTER TABLE sync.expense_correction_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync.expense_correction_history FORCE ROW LEVEL SECURITY;
CREATE POLICY expense_correction_history_store_isolation ON sync.expense_correction_history
    USING (store_id = platform.current_store_id())
    WITH CHECK (store_id = platform.current_store_id());
REVOKE ALL ON sync.expense_correction_history FROM PUBLIC, shop_app_runtime, shop_app_auth;
GRANT SELECT ON sync.expense_correction_history TO shop_app_runtime, shop_app_readonly;
CREATE TRIGGER trg_expense_correction_history_immutable
    BEFORE UPDATE OR DELETE ON sync.expense_correction_history
    FOR EACH ROW EXECUTE FUNCTION ledger.prevent_mutation();

CREATE FUNCTION sync.capture_expense_correction_history_v2()
RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
    IF NEW.status <> 'applied' OR NEW.action NOT IN ('expenses.cancel', 'expenses.edit') THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'applied' THEN RETURN NEW; END IF;
    INSERT INTO sync.expense_correction_history
    SELECT (sync.project_expense_correction_v2(NEW)).*;
    RETURN NEW;
END
$function$;
CREATE TRIGGER trg_processed_expense_correction_history_v2
    AFTER INSERT OR UPDATE ON sync.processed_operations
    FOR EACH ROW EXECUTE FUNCTION sync.capture_expense_correction_history_v2();

CREATE FUNCTION sync.build_change_representation_v2(p_entity_type text, p_row jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE STRICT SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    fields text[] := ARRAY['store_id','id','original_expense_id','action','occurred_at',
        'business_date','posting_date','accounting_period_id','amount_delta_minor',
        'replacement_expense_id','version'];
    result jsonb;
BEGIN
    IF p_entity_type <> 'expense_correction_history' THEN
        RETURN sync.build_change_representation_v1(p_entity_type, p_row);
    END IF;
    SELECT jsonb_object_agg(key, value) INTO result FROM jsonb_each(p_row) WHERE key = ANY(fields);
    IF (SELECT count(*) FROM jsonb_object_keys(result)) <> cardinality(fields) THEN
        RAISE EXCEPTION 'EXPENSE_CORRECTION_HISTORY_SHAPE_INVALID' USING ERRCODE = '55000';
    END IF;
    RETURN sync.sanitize_bootstrap_record_v1(result);
END
$function$;

ALTER TABLE sync.store_change_events_v1
    DROP CONSTRAINT store_change_events_v1_contract_version_check,
    ADD CONSTRAINT store_change_events_v1_contract_version_check CHECK (contract_version IN (1,2)),
    ALTER COLUMN contract_version SET DEFAULT 2,
    DROP CONSTRAINT store_change_events_v1_representation_pair_check,
    ADD CONSTRAINT store_change_events_v1_representation_pair_check CHECK (
        (representation_version IS NULL AND representation IS NULL)
        OR (representation_version IN (1,2) AND jsonb_typeof(representation) = 'object')
    );

CREATE OR REPLACE FUNCTION sync.capture_store_change_v1()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_new jsonb := to_jsonb(NEW);
    v_old jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE '{}'::jsonb END;
    v_store_id uuid;
    v_entity_id uuid;
    v_entity_key text;
    v_entity_type text;
    v_action text := 'update';
    v_entity_version bigint := 1;
    v_operation_id uuid;
    v_device_id uuid;
    v_occurred_at timestamptz;
    v_payload jsonb;
    v_representation jsonb;
    v_sequence bigint;
BEGIN
    IF current_setting('app.suppress_change_events', true) = 'on' THEN
        RETURN NEW;
    END IF;

    IF TG_TABLE_SCHEMA NOT IN ('ledger', 'platform', 'sync') OR TG_TABLE_NAME NOT IN (
        'expense_correction_history', 'stores', 'devices', 'document_sequences', 'app_settings', 'customers', 'suppliers',
        'products', 'product_units', 'money_accounts', 'accounting_periods',
        'expense_categories', 'money_movements', 'customer_ledger_entries',
        'supplier_ledger_entries', 'owner_ledger_entries', 'stock_balances',
        'inventory_movements', 'manual_inventory_entries', 'sales', 'sale_items',
        'sale_payments', 'purchase_invoices', 'purchase_items', 'goods_receipts',
        'goods_receipt_items', 'customer_payments', 'customer_payment_allocations',
        'sale_customer_credit_applications', 'supplier_payments',
        'supplier_payment_allocations', 'expenses', 'expense_payments', 'money_transfers',
        'sale_returns', 'sale_return_items', 'sale_return_settlements', 'supplier_returns',
        'supplier_return_items', 'supplier_return_settlements', 'stock_counts',
        'stock_count_items', 'store_memberships', 'subscriptions', 'license_issuances'
    ) THEN
        RAISE EXCEPTION '0027 change capture was attached to an unmanaged relation'
            USING ERRCODE = '55000';
    END IF;

    -- These platform records remain server-only. Authentication and License APIs expose their
    -- approved client models; unrestricted platform rows never enter the client change stream.
    IF TG_TABLE_SCHEMA = 'platform' THEN
        RETURN NEW;
    END IF;

    v_store_id := COALESCE(
        NULLIF(v_new->>'store_id', '')::uuid,
        CASE WHEN TG_TABLE_NAME = 'stores' THEN NULLIF(v_new->>'id', '')::uuid END
    );
    IF v_store_id IS NULL THEN
        RAISE EXCEPTION '0027 synchronized row has no Store identity'
            USING ERRCODE = '55000';
    END IF;

    v_entity_id := NULLIF(v_new->>'id', '')::uuid;
    v_entity_key := COALESCE(
        v_new->>'id',
        CASE WHEN TG_TABLE_NAME = 'stock_balances' THEN v_new->>'product_id' END,
        CASE WHEN TG_TABLE_NAME = 'app_settings' THEN v_new->>'store_id' END,
        CASE WHEN TG_TABLE_NAME = 'document_sequences' THEN concat_ws(
            ':', v_new->>'device_id', v_new->>'document_type', v_new->>'sequence_year'
        ) END
    );
    IF v_entity_key IS NULL OR v_entity_key = '' THEN
        RAISE EXCEPTION '0027 synchronized row has no stable entity key'
            USING ERRCODE = '55000';
    END IF;

    v_entity_type := CASE TG_TABLE_NAME
        WHEN 'expense_correction_history' THEN 'expense_correction_history'
        WHEN 'stores' THEN 'store'
        WHEN 'devices' THEN 'device'
        WHEN 'document_sequences' THEN 'document_sequence'
        WHEN 'app_settings' THEN 'app_settings'
        WHEN 'customers' THEN 'customer'
        WHEN 'suppliers' THEN 'supplier'
        WHEN 'products' THEN 'product'
        WHEN 'product_units' THEN 'product_unit'
        WHEN 'money_accounts' THEN 'money_account'
        WHEN 'accounting_periods' THEN 'accounting_period'
        WHEN 'expense_categories' THEN 'expense_category'
        WHEN 'money_movements' THEN 'money_movement'
        WHEN 'customer_ledger_entries' THEN 'customer_ledger_entry'
        WHEN 'supplier_ledger_entries' THEN 'supplier_ledger_entry'
        WHEN 'owner_ledger_entries' THEN 'owner_ledger_entry'
        WHEN 'stock_balances' THEN 'stock_balance'
        WHEN 'inventory_movements' THEN 'inventory_movement'
        WHEN 'manual_inventory_entries' THEN 'manual_inventory_entry'
        WHEN 'sales' THEN 'sale'
        WHEN 'sale_items' THEN 'sale_item'
        WHEN 'sale_payments' THEN 'sale_payment'
        WHEN 'purchase_invoices' THEN 'supplier_invoice'
        WHEN 'purchase_items' THEN 'supplier_invoice_item'
        WHEN 'goods_receipts' THEN 'legacy_goods_receipt'
        WHEN 'goods_receipt_items' THEN 'legacy_goods_receipt_item'
        WHEN 'customer_payments' THEN 'customer_payment'
        WHEN 'customer_payment_allocations' THEN 'customer_payment_allocation'
        WHEN 'sale_customer_credit_applications' THEN 'sale_customer_credit_application'
        WHEN 'supplier_payments' THEN 'supplier_payment'
        WHEN 'supplier_payment_allocations' THEN 'supplier_payment_allocation'
        WHEN 'expenses' THEN 'expense'
        WHEN 'expense_payments' THEN 'expense_payment'
        WHEN 'money_transfers' THEN 'money_transfer'
        WHEN 'sale_returns' THEN 'sale_return'
        WHEN 'sale_return_items' THEN 'sale_return_item'
        WHEN 'sale_return_settlements' THEN 'sale_return_settlement'
        WHEN 'supplier_returns' THEN 'supplier_return'
        WHEN 'supplier_return_items' THEN 'supplier_return_item'
        WHEN 'supplier_return_settlements' THEN 'supplier_return_settlement'
        WHEN 'stock_counts' THEN 'stock_count'
        WHEN 'stock_count_items' THEN 'stock_count_item'
    END;

    IF TG_OP = 'INSERT' THEN
        v_action := 'create';
    ELSIF v_old->>'status' = 'archived' AND v_new->>'status' = 'active' THEN
        v_action := 'restore';
    ELSIF v_new->>'status' = 'archived' AND v_old->>'status' IS DISTINCT FROM 'archived' THEN
        v_action := 'archive';
    ELSIF v_new->>'status' = 'posted' AND v_old->>'status' IS DISTINCT FROM 'posted' THEN
        v_action := 'post';
    ELSIF v_new->>'status' = 'cancelled' AND v_old->>'status' IS DISTINCT FROM 'cancelled' THEN
        v_action := 'cancel';
    ELSIF NULLIF(v_new->>'reversed_by_id', '') IS NOT NULL
          AND NULLIF(v_old->>'reversed_by_id', '') IS NULL THEN
        v_action := 'reverse';
    ELSIF v_new->>'status' IN ('revoked', 'replaced', 'disabled', 'removed', 'suspended', 'expired')
          AND v_old->>'status' IS DISTINCT FROM v_new->>'status' THEN
        v_action := 'deactivate';
    END IF;

    IF NULLIF(v_new->>'version', '') IS NOT NULL THEN
        v_entity_version := (v_new->>'version')::bigint;
    END IF;
    v_operation_id := COALESCE(NULLIF(v_new->>'operation_id', '')::uuid,
        CASE WHEN TG_TABLE_NAME = 'expense_correction_history' THEN v_entity_id END);
    v_device_id := NULLIF(v_new->>'device_id', '')::uuid;
    v_occurred_at := COALESCE(
        NULLIF(v_new->>'updated_at', '')::timestamptz,
        NULLIF(v_new->>'posted_at', '')::timestamptz,
        NULLIF(v_new->>'occurred_at', '')::timestamptz,
        NULLIF(v_new->>'created_at', '')::timestamptz,
        clock_timestamp()
    );
    v_payload := jsonb_strip_nulls(jsonb_build_object(
        'entityKey', v_entity_key,
        'id', v_entity_id,
        'status', NULLIF(v_new->>'status', ''),
        'version', v_entity_version::text,
        'archivedAt', NULLIF(v_new->>'archived_at', ''),
        'reversedById', NULLIF(v_new->>'reversed_by_id', ''),
        'reversalOfId', NULLIF(v_new->>'reversal_of_id', ''),
        'correctionOfId', NULLIF(v_new->>'correction_of_id', ''),
        'replacementForId', NULLIF(v_new->>'replacement_for_id', ''),
        'revokedAt', NULLIF(v_new->>'revoked_at', '')
    ));
    v_representation := sync.build_change_representation_v2(v_entity_type, v_new);

    v_sequence := sync.allocate_store_change_sequence_v1(v_store_id);
    INSERT INTO sync.store_change_events_v1(
        store_id, store_sequence, entity_type, entity_key, entity_id, action,
        entity_version, operation_id, device_id, payload, occurred_at,
        representation_version, representation
    ) VALUES (
        v_store_id, v_sequence, v_entity_type, v_entity_key, v_entity_id, v_action,
        v_entity_version, v_operation_id, v_device_id, v_payload, v_occurred_at,
        2, v_representation
    );
    RETURN NEW;
END
$function$;

CREATE OR REPLACE FUNCTION sync.read_store_change_page_v2(
    p_store_id uuid,
    p_after_sequence bigint,
    p_limit integer
)
RETURNS TABLE (
    store_sequence bigint,
    event_id uuid,
    contract_version smallint,
    representation_version smallint,
    entity_type text,
    entity_key text,
    entity_id uuid,
    action text,
    entity_version bigint,
    operation_id uuid,
    device_id uuid,
    representation jsonb,
    occurred_at timestamptz,
    captured_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_head_sequence bigint;
    v_minimum_replayable_sequence bigint;
BEGIN
    IF p_store_id IS NULL
       OR p_store_id IS DISTINCT FROM platform.current_store_id()
       OR p_after_sequence IS NULL
       OR p_after_sequence < 0
       OR p_limit IS NULL
       OR p_limit < 1
       OR p_limit > 100 THEN
        RAISE EXCEPTION '0027 Store change page input or context is invalid'
            USING ERRCODE = '22023';
    END IF;

    SELECT bounds.head_sequence, bounds.minimum_replayable_sequence
    INTO v_head_sequence, v_minimum_replayable_sequence
    FROM sync.read_store_change_bounds_v1(p_store_id) AS bounds;

    IF p_after_sequence < v_minimum_replayable_sequence THEN
        RAISE EXCEPTION 'SYNC_REBOOTSTRAP_REQUIRED'
            USING ERRCODE = 'P0001';
    END IF;
    IF p_after_sequence > v_head_sequence THEN
        RAISE EXCEPTION 'SYNC_CURSOR_AHEAD'
            USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
        SELECT 1
        FROM (
            SELECT candidate.representation_version, candidate.representation
            FROM sync.store_change_events_v1 AS candidate
            WHERE candidate.store_id = p_store_id
              AND candidate.store_sequence > p_after_sequence
            ORDER BY candidate.store_sequence
            LIMIT p_limit
        ) AS event
        WHERE (
              event.representation_version IS DISTINCT FROM 2
              OR event.representation IS NULL
        )
    ) THEN
        RAISE EXCEPTION 'SYNC_REPRESENTATION_UNSUPPORTED'
            USING ERRCODE = '55000';
    END IF;

    RETURN QUERY
    SELECT
        event.store_sequence,
        event.event_id,
        event.contract_version,
        event.representation_version,
        event.entity_type,
        event.entity_key,
        event.entity_id,
        event.action,
        event.entity_version,
        event.operation_id,
        event.device_id,
        event.representation,
        event.occurred_at,
        event.captured_at
    FROM sync.store_change_events_v1 AS event
    WHERE event.store_id = p_store_id
      AND event.store_sequence > p_after_sequence
    ORDER BY event.store_sequence
    LIMIT p_limit;
END
$function$;


CREATE TRIGGER trg_expense_correction_history_change
    AFTER INSERT ON sync.expense_correction_history
    FOR EACH ROW EXECUTE FUNCTION sync.capture_store_change_v1();

-- Backfilled facts are in every fresh snapshot. Never rewrite historical events.
UPDATE sync.store_change_watermarks_v1
SET minimum_replayable_sequence = last_sequence, updated_at = clock_timestamp();

REVOKE ALL ON FUNCTION sync.project_expense_correction_v2(sync.processed_operations),
    sync.capture_expense_correction_history_v2(), sync.build_change_representation_v2(text,jsonb)
FROM PUBLIC, shop_app_runtime, shop_app_auth, shop_app_auth_owner;
