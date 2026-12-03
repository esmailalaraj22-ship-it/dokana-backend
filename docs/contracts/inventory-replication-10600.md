# Inventory replication and SQLite 10600

Backend-owner decisions S5A2-F05/F06 and S5A2-06 authorize this bounded reference
schema and signed-cursor cutover. PostgreSQL stays at 41 applied migrations,
ceiling `0041`. There is no PostgreSQL schema, financial posting, costing, RLS,
environment-variable or dependency change.

## Compatibility

Bootstrap, sync protocol, change feed and event representations remain version 2.
New manifests require SQLite `10600`. Their base cursor uses the signed format
`sc4.keyId.storeId.recoveryGenerationId.sqliteSchemaVersion.sequence.signature`.
The schema claim participates in the existing HMAC. Accepted pulls retain the
same supported claim in every continuation. Store, recovery, key retirement,
replay-floor and head validation remain cumulative requirements.

Historical `sc3` continuation returns `410 SYNC_REBOOTSTRAP_REQUIRED` with no
events or continuation cursor. A correctly signed obsolete schema also requires
rebootstrap; changing the schema without resigning is an invalid cursor. No
unsigned request parameter can override compatibility. A server-issued next
cursor is never evidence that a client durably applied the events.

The 10600 patch applies only to fresh, uninitialized 10500 reference databases
with no inventory, sync state or receipts. It refuses an initialized replica.
10500 is not reinterpreted or upgraded in place. Deploy the server and compatible
consumer together; old consumers must upgrade and bootstrap into a fresh staging
database before continuing. Rolling back to an unbound cursor generation is not
a supported deployment path.

## Field mapping

Every field in the current server inventory representation is required locally;
none is classified server-only. The importer rejects unknown inventory fields.
All existing 23 movement fields and nine stock fields are retained.

| Entity / fields                                                                                                                                                       | SQLite representation                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Movement `id`, `store_id`, `product_id`, `accounting_period_id`, `device_id`, `operation_id`                                                                          | Unchanged UUID text; Store-scoped foreign keys                                     |
| `movement_type`, `reference_type`, `reference_id`, `transaction_group_id`, `reversal_of_id`, `reason`                                                                 | Exact classification, lineage and optional reason; immutable                       |
| `quantity_before_milli`, `quantity_delta_milli`, `quantity_after_milli`                                                                                               | Signed integer milli-units; intrinsic arithmetic checks                            |
| `inventory_value_before_minor`, `value_delta_minor`, `inventory_value_after_minor`, `average_unit_cost_after_minor`                                                   | Integer minor units; explicit cost state controls meaning                          |
| `cost_status`, `has_pending_cost_after`                                                                                                                               | `known`, `unknown`, `pending`; integer Boolean                                     |
| `occurred_at`, `created_at`                                                                                                                                           | Existing approved UTC epoch-millisecond normalization                              |
| Added `product_unit_id`, `selected_quantity_milli`, `factor_num`, `factor_den`                                                                                        | Same-Product unit FK; exact integer quantity/factors; BigInt conversion validation |
| Added `business_date`, `posting_date`                                                                                                                                 | Exact server date strings; no device-timezone reconstruction                       |
| Added `cost_state_before`, `cost_state_after`, `quantity_fact_kind`                                                                                                   | Exact server states and movement/zero-establishment classification                 |
| Stock `store_id`, `product_id`, `quantity_milli`, `average_unit_cost_minor`, `inventory_value_minor`, `has_pending_cost`, `last_movement_id`, `updated_at`, `version` | Exact authoritative projection; deferred movement FK; integer values/version       |
| Added stock `cost_state`                                                                                                                                              | Explicit known/unknown/pending state                                               |

Unknown cost retains server zero storage placeholders with `unknown` state. Those
placeholders are not known zero cost. A read must inspect cost state before
presenting an amount. Known zero and known nonzero remain distinct. BigInt is used
for authoritative integer conversion, including values above JavaScript's safe
integer range.

## Replication and local posting

`replicated_inventory_movements_v106` and `replicated_stock_balances_v106` create
and consume a single Store/fact/type admission inside the import statement.
Admission requires a v2 staging manifest, or an active v2 dataset and a matching
staged event receipt in the same bootstrap generation. Activation rejects any
outstanding admission. The reference transaction verifies checksums, Store,
schema, event identity and payload hash before committing.

For this exact admitted movement, current-projection and new-posting eligibility
checks are bypassed, and the stock-update trigger is suppressed. The immutable
fact is stored without economic side effects. FK, type, cost-shape and identity
constraints remain active. Ordinary local insertion still runs its posting
guards and stock trigger; movement UPDATE, DELETE and replacement are rejected.
This is a trusted reference-import boundary, not a SQLite permission system for
arbitrary SQL or a general application validation-disable switch.

Projection events replace authoritative fields/version; they never add quantity
or cost. The reference consumer rejects conflicting stale/equal projection
versions. It consumes real server ordering, including projection-before-movement,
without rearranging inventory events to satisfy posting checks. Deferred FKs are
validated before the atomic commit.

The bounded reference consumer stages receipts before each fact, marks them
applied afterward, and advances the safe cursor only after the complete batch.
Facts, projections, receipts and cursor roll back together. Exact receipt replay
adds no facts or effects. Bootstrap and pull use the same inventory import views.
The consumer remains a focused test implementation, not a general mobile engine.

## Verification boundary

Focused real PostgreSQL/HTTP/SQLite proofs cover signed continuation, old-client
rejection, lossless large Money, milli-units, known-zero/unknown/known-nonzero cost,
multiple movements and reversal lineage, accounting dates, complete row parity,
actual feed order, retry, rollback and rejected invalid local posting. Historical
device, closed-period Money and Expense correction controls remain adjacent gates.
Production Flutter/Drift is absent and is not runtime verified by these tests.
