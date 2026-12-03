-- SQLite 10500 / replication v2. Apply to a fresh 10400 staging database only.
-- Existing initialized replicas require a fresh bootstrap; no cursor reinterpretation.
PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;
CREATE TEMP TABLE dokana_v105_precondition (valid INTEGER NOT NULL CHECK (valid = 1)) STRICT;
INSERT INTO dokana_v105_precondition
SELECT CASE WHEN user_version = 10400
    AND NOT EXISTS (SELECT 1 FROM local_dataset_state WHERE dataset_status <> 'uninitialized')
    AND NOT EXISTS (SELECT 1 FROM sync_inbox_receipts)
    AND NOT EXISTS (SELECT 1 FROM sync_state)
    THEN 1 ELSE 0 END FROM pragma_user_version;
DROP TABLE dokana_v105_precondition;

CREATE TABLE expense_correction_history (
    store_id TEXT NOT NULL REFERENCES stores(id),
    id TEXT NOT NULL,
    original_expense_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('expenses.cancel','expenses.edit')),
    occurred_at INTEGER NOT NULL,
    business_date TEXT NOT NULL,
    posting_date TEXT NOT NULL,
    accounting_period_id TEXT NOT NULL,
    amount_delta_minor INTEGER NOT NULL CHECK (amount_delta_minor < 0),
    replacement_expense_id TEXT,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version = 1),
    PRIMARY KEY (store_id,id),
    FOREIGN KEY (store_id,original_expense_id) REFERENCES expenses(store_id,id),
    FOREIGN KEY (store_id,replacement_expense_id) REFERENCES expenses(store_id,id),
    FOREIGN KEY (store_id,accounting_period_id) REFERENCES accounting_periods(store_id,id),
    CHECK ((action='expenses.cancel' AND replacement_expense_id IS NULL)
        OR (action='expenses.edit' AND replacement_expense_id IS NOT NULL
            AND replacement_expense_id<>original_expense_id))
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_expense_correction_history_original
    ON expense_correction_history(store_id,original_expense_id);
CREATE TRIGGER expense_correction_history_no_update
BEFORE UPDATE ON expense_correction_history BEGIN
    SELECT RAISE(ABORT,'EXPENSE_CORRECTION_HISTORY_IMMUTABLE');
END;
CREATE TRIGGER expense_correction_history_no_delete
BEFORE DELETE ON expense_correction_history BEGIN
    SELECT RAISE(ABORT,'EXPENSE_CORRECTION_HISTORY_IMMUTABLE');
END;
CREATE TRIGGER expense_correction_history_no_replace
BEFORE INSERT ON expense_correction_history
WHEN EXISTS (SELECT 1 FROM expense_correction_history WHERE store_id=NEW.store_id AND id=NEW.id)
BEGIN
    SELECT RAISE(ABORT,'EXPENSE_CORRECTION_HISTORY_IMMUTABLE');
END;

-- Apply the server's root cancellation through a one-statement replication path.
-- Metadata must already be staged in this same atomic catch-up transaction.
-- Ordinary local status writes retain their original admission rule.
CREATE TABLE expense_cancellation_admissions_v105 (
    store_id TEXT NOT NULL, expense_id TEXT NOT NULL,
    PRIMARY KEY (store_id,expense_id),
    FOREIGN KEY (store_id,expense_id) REFERENCES expenses(store_id,id)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER expense_cancellation_admission_requires_history_v105
BEFORE INSERT ON expense_cancellation_admissions_v105 BEGIN
    SELECT RAISE(ABORT,'EXPENSE_CANCELLATION_REPLICATION_HISTORY_REQUIRED')
    WHERE NOT EXISTS (
        SELECT 1 FROM expense_correction_history h
        JOIN expenses e ON e.store_id=h.store_id AND e.id=h.original_expense_id
        JOIN local_dataset_state s ON s.store_id=h.store_id
        WHERE e.store_id=NEW.store_id AND e.id=NEW.expense_id AND e.status='posted'
          AND h.amount_delta_minor=-e.amount_minor
          AND s.dataset_status='active' AND s.protocol_version=2 AND s.change_feed_version=2
    );
END;
CREATE TRIGGER expense_cancellation_admission_no_update_v105
BEFORE UPDATE ON expense_cancellation_admissions_v105 BEGIN
    SELECT RAISE(ABORT,'EXPENSE_CANCELLATION_ADMISSION_IMMUTABLE');
END;
DROP TRIGGER trg_expense_status_transition;
CREATE TRIGGER trg_expense_status_transition
BEFORE UPDATE OF status ON expenses WHEN NEW.status<>OLD.status BEGIN
    SELECT RAISE(ABORT,'INVALID_EXPENSE_STATUS_TRANSITION')
    WHERE NOT ((OLD.status='draft' AND NEW.status IN ('posted','cancelled'))
        OR (OLD.status='posted' AND NEW.status='cancelled' AND EXISTS (
            SELECT 1 FROM expense_cancellation_admissions_v105
            WHERE store_id=OLD.store_id AND expense_id=OLD.id)));
END;
CREATE VIEW replicated_expense_cancellations_v105 AS
SELECT store_id,id,cancelled_at,updated_at,version FROM expenses WHERE 0;
CREATE TRIGGER replicated_expense_cancellation_v105
INSTEAD OF INSERT ON replicated_expense_cancellations_v105 BEGIN
    SELECT RAISE(ABORT,'EXPENSE_CANCELLATION_REPLICATION_VERSION_INVALID')
    WHERE NEW.cancelled_at IS NULL OR NEW.updated_at IS NULL OR NOT EXISTS (
        SELECT 1 FROM expenses WHERE store_id=NEW.store_id AND id=NEW.id AND NEW.version=version+1);
    INSERT INTO expense_cancellation_admissions_v105 VALUES(NEW.store_id,NEW.id);
    UPDATE expenses SET status='cancelled',cancelled_at=NEW.cancelled_at,
        updated_at=NEW.updated_at,version=NEW.version WHERE store_id=NEW.store_id AND id=NEW.id;
    DELETE FROM expense_cancellation_admissions_v105 WHERE store_id=NEW.store_id AND expense_id=NEW.id;
END;

-- Preserve 10400's one-fact staging admission, bind it to the supported v2 contract.
DROP TRIGGER bootstrap_money_admission_staging_only_v104;
CREATE TRIGGER bootstrap_money_admission_staging_only_v105
BEFORE INSERT ON bootstrap_money_admissions_v104 BEGIN
    SELECT RAISE(ABORT,'HISTORICAL_REPLICATION_REQUIRES_STAGING')
    WHERE NOT EXISTS (
        SELECT 1 FROM local_dataset_state
        WHERE singleton_id=1 AND dataset_status='staging'
          AND store_id=NEW.store_id AND checksum_manifest_json IS NOT NULL
          AND protocol_version=2 AND change_feed_version=2
    );
END;

-- Precondition proves this is empty. V1 receipts/cursors are never relabelled as v2.
DROP TABLE sync_inbox_receipts;
CREATE TABLE sync_inbox_receipts (
    id TEXT PRIMARY KEY,
    store_id TEXT NOT NULL REFERENCES stores(id),
    contract_state TEXT NOT NULL CHECK (contract_state='v2'),
    protocol_version INTEGER NOT NULL CHECK (protocol_version=2),
    change_feed_version INTEGER NOT NULL CHECK (change_feed_version=2),
    cursor TEXT NOT NULL CHECK (length(trim(cursor))>0),
    server_event_id TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    server_version INTEGER CHECK (server_version IS NULL OR server_version>=1),
    bootstrap_generation_id TEXT,
    payload_hash TEXT,
    application_status TEXT NOT NULL CHECK (application_status IN ('received','staged','applied','failed')),
    received_at INTEGER NOT NULL,
    applied_at INTEGER,
    CHECK (application_status<>'applied' OR applied_at IS NOT NULL),
    UNIQUE (store_id,id),
    UNIQUE (store_id,server_event_id)
) STRICT;
CREATE UNIQUE INDEX uq_sync_inbox_store_cursor ON sync_inbox_receipts(store_id,cursor);

UPDATE local_meta SET value='1.5.0' WHERE key='schema_version';
PRAGMA user_version=10500;
COMMIT;
