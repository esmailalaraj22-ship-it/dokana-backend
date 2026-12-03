-- SQLite10600: approved inventory history replication; fresh10500 staging only.
-- Normal local INSERT uses posting triggers. Replication views require staged
-- bootstrap metadata or a matching staged event receipt and consume one admission.
PRAGMA foreign_keys=ON;
BEGIN IMMEDIATE;
CREATE TEMP TABLE dokana_v106_precondition(valid INTEGER NOT NULL CHECK(valid=1)) STRICT;
INSERT INTO dokana_v106_precondition SELECT CASE WHEN user_version=10500
  AND NOT EXISTS(SELECT 1 FROM local_dataset_state WHERE dataset_status<>'uninitialized')
  AND NOT EXISTS(SELECT 1 FROM inventory_movements) AND NOT EXISTS(SELECT 1 FROM stock_balances)
  AND NOT EXISTS(SELECT 1 FROM sync_state) AND NOT EXISTS(SELECT 1 FROM sync_inbox_receipts)
  THEN 1 ELSE 0 END FROM pragma_user_version;
DROP TABLE dokana_v106_precondition;
-- No persisted data is discarded: the precondition requires a fresh replica.
DROP TABLE inventory_movements;
DROP TABLE stock_balances;
CREATE TABLE stock_balances (
    store_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    quantity_milli INTEGER NOT NULL DEFAULT 0,
    average_unit_cost_minor INTEGER NOT NULL DEFAULT 0 CHECK (average_unit_cost_minor >= 0),
    inventory_value_minor INTEGER NOT NULL DEFAULT 0,
    has_pending_cost INTEGER NOT NULL DEFAULT 0 CHECK (has_pending_cost IN (0, 1)),
    last_movement_id TEXT,
    updated_at INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    cost_state TEXT NOT NULL DEFAULT 'known' CHECK(cost_state IN ('known','unknown','pending')),
    FOREIGN KEY(store_id,product_id,last_movement_id) REFERENCES inventory_movements(store_id,product_id,id) DEFERRABLE INITIALLY DEFERRED,
    CHECK((cost_state='known' OR (inventory_value_minor=0 AND average_unit_cost_minor=0))
      AND (cost_state<>'known' OR inventory_value_minor>=0)
      AND has_pending_cost=(cost_state='pending')
      AND (quantity_milli>=0 OR cost_state='pending')
      AND (quantity_milli<>0 OR (inventory_value_minor=0 AND average_unit_cost_minor=0))),
    PRIMARY KEY (store_id, product_id),
    FOREIGN KEY (store_id, product_id)
        REFERENCES products(store_id, id) ON UPDATE CASCADE ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TABLE inventory_movements (
    id TEXT PRIMARY KEY,
    store_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    accounting_period_id TEXT NOT NULL,
    movement_type TEXT NOT NULL CHECK (movement_type IN (
        'opening_balance',
        'purchase_receipt',
        'sale',
        'customer_return_saleable',
        'supplier_return',
        'adjustment_in',
        'adjustment_out',
        'stock_count',
        'correction',
        'owner_use',
        'gift',
        'damage',
        'loss',
        'expiry'
    )),
    quantity_before_milli INTEGER NOT NULL,
    quantity_delta_milli INTEGER NOT NULL CHECK (quantity_delta_milli <> 0 OR quantity_fact_kind='count_zero_establishment'),
    quantity_after_milli INTEGER NOT NULL,
    inventory_value_before_minor INTEGER NOT NULL,
    value_delta_minor INTEGER NOT NULL,
    inventory_value_after_minor INTEGER NOT NULL,
    average_unit_cost_after_minor INTEGER NOT NULL CHECK (average_unit_cost_after_minor >= 0),
    cost_status TEXT NOT NULL CHECK (cost_status IN ('known', 'unknown', 'pending')),
    has_pending_cost_after INTEGER NOT NULL DEFAULT 0 CHECK (has_pending_cost_after IN (0, 1)),
    reference_type TEXT NOT NULL,
    reference_id TEXT NOT NULL,
    transaction_group_id TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    reversal_of_id TEXT,
    reason TEXT,
    device_id TEXT,
    operation_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    product_unit_id TEXT NOT NULL,
    selected_quantity_milli INTEGER NOT NULL CHECK (selected_quantity_milli>=0),
    factor_num INTEGER NOT NULL CHECK (factor_num>0 AND factor_num<=2147483647),
    factor_den INTEGER NOT NULL CHECK (factor_den>0 AND factor_den<=2147483647),
    business_date TEXT NOT NULL,
    posting_date TEXT NOT NULL,
    cost_state_before TEXT NOT NULL CHECK (cost_state_before IN ('known','unknown','pending')),
    cost_state_after TEXT NOT NULL CHECK (cost_state_after IN ('known','unknown','pending')),
    quantity_fact_kind TEXT NOT NULL DEFAULT 'movement' CHECK (quantity_fact_kind IN ('movement','count_zero_establishment')),
    UNIQUE(store_id,product_id,id),
    FOREIGN KEY(store_id,product_id,product_unit_id) REFERENCES product_units(store_id,product_id,id),
    FOREIGN KEY(store_id,product_id,reversal_of_id) REFERENCES inventory_movements(store_id,product_id,id),
    CHECK(reversal_of_id IS NULL OR reversal_of_id<>id),
    CHECK((quantity_fact_kind='movement' AND selected_quantity_milli>0 AND quantity_delta_milli<>0)
      OR (quantity_fact_kind='count_zero_establishment' AND quantity_delta_milli=0
        AND movement_type='stock_count' AND reference_type='stock_count'
        AND quantity_before_milli=0 AND quantity_after_milli=0 AND selected_quantity_milli=0
        AND inventory_value_before_minor=0 AND value_delta_minor=0 AND inventory_value_after_minor=0
        AND average_unit_cost_after_minor=0 AND cost_status='unknown'
        AND cost_state_before='unknown' AND cost_state_after='unknown'
        AND has_pending_cost_after=0 AND reversal_of_id IS NULL)),
    CHECK((cost_state_before='known' OR inventory_value_before_minor=0)
      AND (cost_state_after='known' OR (inventory_value_after_minor=0 AND average_unit_cost_after_minor=0))
      AND (cost_state_after<>'known' OR inventory_value_after_minor>=0)
      AND has_pending_cost_after=(cost_state_after='pending')
      AND (quantity_after_milli>=0 OR cost_state_after='pending')),
    CHECK((cost_status<>'unknown' OR cost_state_after<>'known' OR quantity_after_milli=0)
      AND (cost_state_before='known' OR cost_state_after<>'known'
        OR quantity_before_milli=0 OR quantity_after_milli=0)),
    CHECK(typeof(quantity_before_milli+quantity_delta_milli)='integer'),
    CHECK(typeof(inventory_value_before_minor+value_delta_minor)='integer'),
    CHECK (quantity_after_milli = quantity_before_milli + quantity_delta_milli),
    CHECK (inventory_value_after_minor = inventory_value_before_minor + value_delta_minor),
    CHECK (
        (quantity_after_milli = 0 AND inventory_value_after_minor = 0 AND average_unit_cost_after_minor = 0)
        OR quantity_after_milli <> 0
    ),
    UNIQUE (store_id, id),
    UNIQUE (store_id, operation_id),
    FOREIGN KEY (store_id, product_id)
        REFERENCES products(store_id, id) ON UPDATE CASCADE ON DELETE RESTRICT,
    FOREIGN KEY (store_id, accounting_period_id)
        REFERENCES accounting_periods(store_id, id) ON UPDATE CASCADE ON DELETE RESTRICT,
    FOREIGN KEY (store_id, reversal_of_id)
        REFERENCES inventory_movements(store_id, id) ON UPDATE CASCADE ON DELETE RESTRICT,
    FOREIGN KEY (store_id, device_id)
        REFERENCES devices(store_id, id) ON UPDATE CASCADE ON DELETE RESTRICT
) STRICT;
CREATE INDEX idx_inventory_movements_product_time ON inventory_movements(store_id,product_id,occurred_at);
CREATE INDEX idx_inventory_movements_reference ON inventory_movements(store_id,reference_type,reference_id);
CREATE TABLE inventory_replication_admissions_v106 (
    store_id TEXT NOT NULL REFERENCES stores(id), fact_id TEXT NOT NULL,
    entity_type TEXT NOT NULL CHECK(entity_type IN ('inventory_movement','stock_balance')),
    PRIMARY KEY(store_id,fact_id,entity_type)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER inventory_replication_admission_v106 BEFORE INSERT ON inventory_replication_admissions_v106 BEGIN
    SELECT RAISE(ABORT,'INVENTORY_REPLICATION_CONTEXT_REQUIRED') WHERE NOT EXISTS (
      SELECT 1 FROM local_dataset_state s WHERE s.store_id=NEW.store_id AND s.singleton_id=1
        AND s.protocol_version=2 AND s.change_feed_version=2 AND (
          (s.dataset_status='staging' AND s.checksum_manifest_json IS NOT NULL)
          OR (s.dataset_status='active' AND EXISTS (
            SELECT 1 FROM sync_inbox_receipts r WHERE r.store_id=NEW.store_id
              AND r.entity_type=NEW.entity_type AND r.entity_id=NEW.fact_id
              AND r.contract_state='v2' AND r.application_status='staged' AND r.payload_hash IS NOT NULL
              AND r.protocol_version=2 AND r.change_feed_version=2
              AND r.bootstrap_generation_id=s.bootstrap_generation_id))));
END;
CREATE TRIGGER inventory_replication_activation_v106 BEFORE UPDATE OF dataset_status ON local_dataset_state
WHEN NEW.dataset_status IN ('validated','active') AND EXISTS(SELECT 1 FROM inventory_replication_admissions_v106)
BEGIN
    SELECT RAISE(ABORT,'INVENTORY_REPLICATION_ADMISSION_UNFINISHED');
END;
CREATE TRIGGER inventory_replication_admission_immutable_v106 BEFORE UPDATE ON inventory_replication_admissions_v106 BEGIN
    SELECT RAISE(ABORT,'INVENTORY_REPLICATION_ADMISSION_IMMUTABLE');
END;

CREATE TRIGGER trg_inventory_movement_validate
BEFORE INSERT ON inventory_movements
WHEN NOT EXISTS (SELECT 1 FROM inventory_replication_admissions_v106 a
  WHERE a.store_id=NEW.store_id AND a.fact_id=NEW.id AND a.entity_type='inventory_movement')
BEGIN
    SELECT RAISE(ABORT, 'INVENTORY_PERIOD_NOT_OPEN')
    WHERE NOT EXISTS (
        SELECT 1
        FROM accounting_periods p
        WHERE p.store_id = NEW.store_id
          AND p.id = NEW.accounting_period_id
          AND p.status = 'open'
          AND NEW.occurred_at >= p.starts_at
          AND NEW.occurred_at < p.ends_at
    );

    SELECT RAISE(ABORT, 'PRODUCT_NOT_TRACKED_IN_INVENTORY')
    WHERE NOT EXISTS (
        SELECT 1
        FROM products pr
        WHERE pr.store_id = NEW.store_id
          AND pr.id = NEW.product_id
          AND pr.track_inventory = 1
          AND pr.status = 'active'
    );

    SELECT RAISE(ABORT, 'INVENTORY_QUANTITY_BEFORE_MISMATCH')
    WHERE NEW.quantity_before_milli <>
        COALESCE((
            SELECT sb.quantity_milli
            FROM stock_balances sb
            WHERE sb.store_id = NEW.store_id
              AND sb.product_id = NEW.product_id
        ), 0);

    SELECT RAISE(ABORT, 'INVENTORY_VALUE_BEFORE_MISMATCH')
    WHERE NEW.inventory_value_before_minor <>
        COALESCE((
            SELECT sb.inventory_value_minor
            FROM stock_balances sb
            WHERE sb.store_id = NEW.store_id
              AND sb.product_id = NEW.product_id
        ), 0);

    SELECT RAISE(ABORT, 'NEGATIVE_STOCK_NOT_ALLOWED')
    WHERE NEW.quantity_after_milli < 0
      AND COALESCE(
          (
            SELECT pr.allow_negative_stock_override
            FROM products pr
            WHERE pr.store_id = NEW.store_id
              AND pr.id = NEW.product_id
          ),
          (
            SELECT st.allow_negative_stock
            FROM app_settings st
            WHERE st.store_id = NEW.store_id
          ),
          0
      ) = 0;

    SELECT RAISE(ABORT, 'INVENTORY_AVERAGE_COST_INCONSISTENT')
    WHERE NEW.quantity_after_milli > 0
      AND NEW.has_pending_cost_after = 0
      AND ABS(
          NEW.inventory_value_after_minor * 1000
          - NEW.average_unit_cost_after_minor * NEW.quantity_after_milli
      ) > MAX(1000, ABS(NEW.quantity_after_milli));
END;
CREATE TRIGGER trg_inventory_movement_apply_balance
AFTER INSERT ON inventory_movements
WHEN NOT EXISTS (SELECT 1 FROM inventory_replication_admissions_v106 a
  WHERE a.store_id=NEW.store_id AND a.fact_id=NEW.id AND a.entity_type='inventory_movement')
BEGIN
    INSERT INTO stock_balances (
        store_id,
        product_id,
        quantity_milli,
        average_unit_cost_minor,
        inventory_value_minor,
        cost_state,
        has_pending_cost,
        last_movement_id,
        updated_at,
        version
    )
    VALUES (
        NEW.store_id,
        NEW.product_id,
        NEW.quantity_after_milli,
        NEW.average_unit_cost_after_minor,
        NEW.inventory_value_after_minor,
        NEW.cost_state_after,
        NEW.has_pending_cost_after,
        NEW.id,
        NEW.occurred_at,
        1
    )
    ON CONFLICT(store_id, product_id) DO UPDATE SET
        quantity_milli = excluded.quantity_milli,
        average_unit_cost_minor = excluded.average_unit_cost_minor,
        inventory_value_minor = excluded.inventory_value_minor,
        cost_state = excluded.cost_state,
        has_pending_cost = excluded.has_pending_cost,
        last_movement_id = excluded.last_movement_id,
        updated_at = excluded.updated_at,
        version = stock_balances.version + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_inventory_movements_no_update
BEFORE UPDATE ON inventory_movements
BEGIN
    SELECT RAISE(ABORT, 'INVENTORY_MOVEMENTS_ARE_IMMUTABLE');
END;
CREATE TRIGGER IF NOT EXISTS trg_inventory_movements_no_delete
BEFORE DELETE ON inventory_movements
BEGIN
    SELECT RAISE(ABORT, 'INVENTORY_MOVEMENTS_CANNOT_BE_DELETED');
END;
CREATE TRIGGER inventory_movements_no_replace_v106 BEFORE INSERT ON inventory_movements
WHEN EXISTS(SELECT 1 FROM inventory_movements WHERE id=NEW.id) BEGIN
  SELECT RAISE(ABORT,'INVENTORY_MOVEMENTS_ARE_IMMUTABLE');
END;
CREATE VIEW replicated_inventory_movements_v106 AS SELECT * FROM inventory_movements WHERE 0;
CREATE TRIGGER replicated_inventory_movements_insert_v106 INSTEAD OF INSERT ON replicated_inventory_movements_v106 BEGIN
    INSERT INTO inventory_replication_admissions_v106 VALUES(NEW.store_id,NEW.id,'inventory_movement');
    INSERT INTO inventory_movements(id,store_id,product_id,accounting_period_id,movement_type,quantity_before_milli,quantity_delta_milli,quantity_after_milli,inventory_value_before_minor,value_delta_minor,inventory_value_after_minor,average_unit_cost_after_minor,cost_status,has_pending_cost_after,reference_type,reference_id,transaction_group_id,occurred_at,reversal_of_id,reason,device_id,operation_id,created_at,product_unit_id,selected_quantity_milli,factor_num,factor_den,business_date,posting_date,cost_state_before,cost_state_after,quantity_fact_kind) VALUES(NEW.id,NEW.store_id,NEW.product_id,NEW.accounting_period_id,NEW.movement_type,NEW.quantity_before_milli,NEW.quantity_delta_milli,NEW.quantity_after_milli,NEW.inventory_value_before_minor,NEW.value_delta_minor,NEW.inventory_value_after_minor,NEW.average_unit_cost_after_minor,NEW.cost_status,NEW.has_pending_cost_after,NEW.reference_type,NEW.reference_id,NEW.transaction_group_id,NEW.occurred_at,NEW.reversal_of_id,NEW.reason,NEW.device_id,NEW.operation_id,NEW.created_at,NEW.product_unit_id,NEW.selected_quantity_milli,NEW.factor_num,NEW.factor_den,NEW.business_date,NEW.posting_date,NEW.cost_state_before,NEW.cost_state_after,NEW.quantity_fact_kind);
    DELETE FROM inventory_replication_admissions_v106 WHERE store_id=NEW.store_id AND fact_id=NEW.id AND entity_type='inventory_movement';
END;

CREATE VIEW replicated_stock_balances_v106 AS SELECT * FROM stock_balances WHERE 0;
CREATE TRIGGER replicated_stock_balances_insert_v106 INSTEAD OF INSERT ON replicated_stock_balances_v106 BEGIN
    INSERT INTO inventory_replication_admissions_v106 VALUES(NEW.store_id,NEW.product_id,'stock_balance');
    INSERT INTO stock_balances(store_id,product_id,quantity_milli,average_unit_cost_minor,inventory_value_minor,has_pending_cost,last_movement_id,updated_at,version,cost_state) VALUES(NEW.store_id,NEW.product_id,NEW.quantity_milli,NEW.average_unit_cost_minor,NEW.inventory_value_minor,NEW.has_pending_cost,NEW.last_movement_id,NEW.updated_at,NEW.version,NEW.cost_state) ON CONFLICT(store_id,product_id) DO UPDATE SET quantity_milli=excluded.quantity_milli,average_unit_cost_minor=excluded.average_unit_cost_minor,inventory_value_minor=excluded.inventory_value_minor,has_pending_cost=excluded.has_pending_cost,last_movement_id=excluded.last_movement_id,updated_at=excluded.updated_at,version=excluded.version,cost_state=excluded.cost_state WHERE excluded.version>=stock_balances.version;
    DELETE FROM inventory_replication_admissions_v106 WHERE store_id=NEW.store_id AND fact_id=NEW.product_id AND entity_type='stock_balance';
END;

UPDATE local_meta SET value='1.6.0' WHERE key='schema_version';
PRAGMA user_version=10600;
COMMIT;
