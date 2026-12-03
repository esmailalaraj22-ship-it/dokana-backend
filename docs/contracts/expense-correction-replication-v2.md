# Expense correction replication v2

Backend-owner decision S5A2-F04 authorizes this pre-release cutover. Stage 4F
Option B remains unchanged: original recognition stays in P1, the signed
counter-effect belongs to the correction period P2, and replacement recognition
is separate. Cancellation status is not an additional counter-effect.

## Durable source and publication

Migration `0041_expense_correction_replication.sql` adds
`sync.expense_correction_history`. Its composite key is `(store_id, id)`, where
`id` is the existing correction operation UUID. It includes only original and
optional replacement Expense IDs, action, authoritative occurrence/business/posting
dates, correction Accounting Period ID, signed amount delta, and immutable row
version `1`. Store-scoped foreign keys preserve lineage. Forced RLS limits runtime
reads to the current Store. Runtime has no direct write grant.

An applied `expenses.cancel` or `expenses.edit` outcome creates this sanitized
projection through a completion trigger. The same transaction publishes the
immutable representation to the existing commit-ordered stream. Any failure rolls
back business state, metadata and event. Exact business replay adds none of them.
Raw processed-operation outcomes remain server-only. No new Money, Owner, Expense
payment, Customer, Supplier or Inventory facts are created by this projection.

Migration backfill uses the protected Store stream registry and transaction-local
tenant context to read existing outcomes under forced RLS. Each valid posted
Expense operation already participates in this stream. Malformed supported
outcomes fail migration rather than being guessed or silently discarded. Source
history, source Expense rows and historical change events are never rewritten.
Writer locks cover the cutover; each Store's minimum replayable sequence advances
to its existing head after backfill. Fresh bootstrap includes the complete table.

## Compatibility

Supported bootstrap data contract, replication protocol, change-feed contract and
new event representation version are `2`. The Expense correction patch introduced
SQLite `10500`; the subsequent approved inventory cutover requires `10600`. The transport
routes and envelope shape remain unchanged. Offline push contract v1 is outside
this change and is not redefined.

Signed cursor prefix `sc4` additionally binds the SQLite schema marker while
preserving Store, Recovery Generation, lossless sequence, key rotation and HMAC.
Numeric, `sc1`, `sc2` and historical unbound `sc3` cursors require rebootstrap.
See [inventory replication compatibility](inventory-replication-10600.md).
Unsupported bootstrap requests
and obsolete artifact sessions return `410 SYNC_REBOOTSTRAP_REQUIRED`. A client
must upgrade before starting bootstrap v2; it must never treat a new cursor or
unsupported representation as applied. Historical v1 stream rows remain intact
behind the cutover boundary. Physical stream/helper names ending in v1/v2 are
implementation history, not the current logical compatibility generation.

## SQLite reference

Historical `10300` and `10400` files remain unchanged. The `10500` patch applies to
a fresh, uninitialized `10400` database; initialized replicas require a new staging
database and bootstrap. It adds the correction table and v2 receipts, and binds
the existing one-fact historical Money import to the v2 staging contract. Ordinary
new closed-period Money posting remains prohibited.

Correction metadata has no financial side-effect triggers. Historical correction
rows may reference a closed period. Updates, deletes and replacement writes to
these immutable rows are rejected.

An explicit `replicated_expense_cancellations_v105` path applies an authoritative
root cancellation only after matching correction metadata is staged. Admission
requires matching Store, original amount, active v2 dataset and the next root
version. It changes only status, cancellation/update timestamps and version.
Ordinary local posted-to-cancelled writes and changes to posted economic fields
remain rejected. This is replication admission, not authorization for a new local
correction. A one-statement admission is consumed immediately.

The bounded TypeScript reference consumer downloads a complete catch-up batch,
then stages metadata and applies entity changes, receipts and safe cursor in one
SQLite transaction with final FK validation. It currently uses one event per page
for actual server-issued receipt cursors. It is not a production mobile consumer
and does not establish large-batch memory/scale behavior.

## Deployment and rollback

Apply reviewed `0041` before starting the v2 backend; coordinated deployment must
stop old application instances from serving the prior data contract. Old client
cursors require a fresh bootstrap. No credentials or environment variables change.
Do not edit migrations `0001–0040` or applied `0041`. Do not roll application code
back to v1 against this stream. Remediation after deployment must use a new reviewed
forward migration and explicit compatibility decision; no destructive down migration
or historical event rewrite is supplied.

Owner reimbursement allocations remain **NOT REQUIRED FOR STAGE 5A READ PARITY**
of the established Owner balance/history fields. They are not additional economic
effects. Offline write and recovery attribution remain Stage 5B/5C work.
