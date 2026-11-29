-- S4F2-F01: attribution only; owner/money ledgers remain balance authorities.
-- Pre-release transition: never infer allocations for existing reimbursements.
DO $block$
BEGIN
    IF EXISTS (
        SELECT 1 FROM ledger.owner_ledger_entries
        WHERE entry_type = 'owner_reimbursement'
           OR (entry_type = 'correction' AND reversal_of_id IS NULL
               AND owner_liability_delta_minor < 0)
    ) THEN
        RAISE EXCEPTION 'Historical owner reimbursement attribution decision required';
    END IF;
END;
$block$;

CREATE TABLE ledger.owner_reimbursement_allocations (
    id uuid PRIMARY KEY,
    store_id uuid NOT NULL,
    reimbursement_entry_id uuid NOT NULL,
    funding_entry_id uuid NOT NULL,
    amount_minor bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT owner_reimbursement_allocations_store_fkey
        FOREIGN KEY (store_id) REFERENCES ledger.stores(id)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT owner_reimbursement_allocations_reimbursement_fkey
        FOREIGN KEY (store_id, reimbursement_entry_id)
        REFERENCES ledger.owner_ledger_entries(store_id, id)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT owner_reimbursement_allocations_funding_fkey
        FOREIGN KEY (store_id, funding_entry_id)
        REFERENCES ledger.owner_ledger_entries(store_id, id)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT owner_reimbursement_allocations_pair_key
        UNIQUE (store_id, reimbursement_entry_id, funding_entry_id),
    CONSTRAINT owner_reimbursement_allocations_amount_check CHECK (amount_minor > 0),
    CONSTRAINT owner_reimbursement_allocations_distinct_check
        CHECK (reimbursement_entry_id <> funding_entry_id)
);

CREATE INDEX idx_owner_reimbursement_allocations_funding
    ON ledger.owner_reimbursement_allocations(store_id, funding_entry_id);

ALTER TABLE ledger.owner_reimbursement_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger.owner_reimbursement_allocations FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_reimbursement_allocations_store_isolation
    ON ledger.owner_reimbursement_allocations
    USING (store_id = platform.current_store_id())
    WITH CHECK (store_id = platform.current_store_id());
REVOKE ALL ON ledger.owner_reimbursement_allocations FROM PUBLIC;
GRANT SELECT, INSERT ON ledger.owner_reimbursement_allocations TO shop_app_runtime;
GRANT SELECT ON ledger.owner_reimbursement_allocations TO shop_app_readonly;

CREATE TRIGGER trg_owner_reimbursement_allocations_no_mutation
    BEFORE UPDATE OR DELETE ON ledger.owner_reimbursement_allocations
    FOR EACH ROW EXECUTE FUNCTION ledger.prevent_mutation();
CREATE TRIGGER trg_owner_reimbursement_allocations_audit
    AFTER INSERT ON ledger.owner_reimbursement_allocations
    FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change();
