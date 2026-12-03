-- SQLite 10400: S5A2-F03, approved historical Money bootstrap admission.
-- Apply after 10300. The historical files retain their original semantics.
-- This is a replica-import entry point, NOT an alternate business posting API.
-- Only a checksum-validated separate staging database may use the view below.
-- Incremental application to an active database is deliberately not authorized here.
PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TEMP TABLE dokana_v104_precondition (
    valid INTEGER NOT NULL CHECK (valid = 1)
) STRICT;
INSERT INTO dokana_v104_precondition
SELECT CASE WHEN user_version = 10300 THEN 1 ELSE 0 END FROM pragma_user_version;
DROP TABLE dokana_v104_precondition;

-- One-row, one-statement admission generated/consumed by the import view.
-- Never a persistent/global "disable validation" switch. Normal inserts still
-- use the original guard; active/validated replicas cannot create admissions.
CREATE TABLE bootstrap_money_admissions_v104 (
    store_id TEXT NOT NULL,
    fact_id TEXT NOT NULL,
    PRIMARY KEY (store_id, fact_id),
    FOREIGN KEY (store_id) REFERENCES stores(id)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER bootstrap_money_admission_staging_only_v104
BEFORE INSERT ON bootstrap_money_admissions_v104
BEGIN
    SELECT RAISE(ABORT, 'HISTORICAL_REPLICATION_REQUIRES_STAGING')
    WHERE NOT EXISTS (
        SELECT 1 FROM local_dataset_state
        WHERE singleton_id = 1 AND dataset_status = 'staging'
          AND store_id = NEW.store_id AND checksum_manifest_json IS NOT NULL
          AND protocol_version = 1 AND change_feed_version = 1
    );
END;

CREATE TRIGGER bootstrap_money_admission_no_update_v104
BEFORE UPDATE ON bootstrap_money_admissions_v104
BEGIN
    SELECT RAISE(ABORT, 'HISTORICAL_REPLICATION_ADMISSION_IMMUTABLE');
END;

-- Once validation seals staging, neither ordinary business code nor a retry
-- may reopen it. A new bootstrap requires a new database file.
CREATE TRIGGER bootstrap_staging_cannot_reopen_v104
BEFORE UPDATE ON local_dataset_state
WHEN OLD.dataset_status IN ('validated', 'active', 'rejected')
 AND NEW.dataset_status IN ('uninitialized', 'staging')
BEGIN
    SELECT RAISE(ABORT, 'BOOTSTRAP_STAGING_SEALED');
END;

CREATE TRIGGER bootstrap_dataset_identity_no_delete_v104
BEFORE DELETE ON local_dataset_state
WHEN OLD.dataset_status <> 'uninitialized'
BEGIN
    SELECT RAISE(ABORT, 'BOOTSTRAP_DATASET_IDENTITY_IMMUTABLE');
END;

-- INSERT OR REPLACE must not evade the seal on a reopened connection whose
-- recursive_triggers pragma differs. This check runs before replacement.
CREATE TRIGGER bootstrap_dataset_identity_no_replace_v104
BEFORE INSERT ON local_dataset_state
WHEN EXISTS (SELECT 1 FROM local_dataset_state WHERE dataset_status <> 'uninitialized')
BEGIN
    SELECT RAISE(ABORT, 'BOOTSTRAP_DATASET_IDENTITY_IMMUTABLE');
END;

CREATE TRIGGER bootstrap_seal_requires_no_admissions_v104
BEFORE UPDATE ON local_dataset_state
WHEN NEW.dataset_status IN ('validated', 'active')
 AND EXISTS (SELECT 1 FROM bootstrap_money_admissions_v104)
BEGIN
    SELECT RAISE(ABORT, 'BOOTSTRAP_ADMISSION_NOT_CONSUMED');
END;

DROP TRIGGER trg_money_movement_period_open;
CREATE TRIGGER trg_money_movement_period_open
BEFORE INSERT ON money_movements
BEGIN
    SELECT RAISE(ABORT, 'MONEY_MOVEMENT_PERIOD_NOT_OPEN')
    WHERE NOT EXISTS (
        SELECT 1 FROM accounting_periods p
        WHERE p.store_id = NEW.store_id AND p.id = NEW.accounting_period_id
          AND NEW.occurred_at >= p.starts_at AND NEW.occurred_at < p.ends_at
          AND (
              p.status = 'open'
              OR EXISTS (
                  SELECT 1 FROM bootstrap_money_admissions_v104 a
                  JOIN local_dataset_state s ON s.store_id = a.store_id
                  WHERE a.store_id = NEW.store_id AND a.fact_id = NEW.id
                    AND s.singleton_id = 1 AND s.dataset_status = 'staging'
                    AND s.checksum_manifest_json IS NOT NULL
              )
          )
    );
END;

CREATE VIEW bootstrap_money_history_v104 AS SELECT * FROM money_movements WHERE 0;
CREATE TRIGGER bootstrap_money_history_insert_v104
INSTEAD OF INSERT ON bootstrap_money_history_v104
BEGIN
    INSERT INTO bootstrap_money_admissions_v104(store_id, fact_id)
    VALUES (NEW.store_id, NEW.id);

    INSERT INTO money_movements (
        id, store_id, account_id, accounting_period_id, movement_type,
        amount_delta_minor, reference_type, reference_id, transaction_group_id,
        transfer_group_id, counter_account_id, counterparty_name, external_reference,
        notes, occurred_at, reversal_of_id, device_id, operation_id, created_at
    ) VALUES (
        NEW.id, NEW.store_id, NEW.account_id, NEW.accounting_period_id, NEW.movement_type,
        NEW.amount_delta_minor, NEW.reference_type, NEW.reference_id, NEW.transaction_group_id,
        NEW.transfer_group_id, NEW.counter_account_id, NEW.counterparty_name, NEW.external_reference,
        NEW.notes, NEW.occurred_at, NEW.reversal_of_id, NEW.device_id, NEW.operation_id, NEW.created_at
    );

    DELETE FROM bootstrap_money_admissions_v104
    WHERE store_id = NEW.store_id AND fact_id = NEW.id;
END;

-- Existing fact no-update/no-delete triggers, all CHECK/FK/UNIQUE constraints
-- and the other accounting admission triggers remain unchanged.
UPDATE local_meta SET value = '1.4.0' WHERE key = 'schema_version';
PRAGMA user_version = 10400;
COMMIT;
