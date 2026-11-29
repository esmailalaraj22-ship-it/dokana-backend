# Money Posting Contract v1

## 1. Status and Authority

This document freezes Dokana Station 10 / Task 10.1 for independent review. It is a
backend-owner-approved contract record, not an implementation-status record. Current
implementation status is tracked in the Backend Execution Roadmap and Task records.

The contract is subordinate to current backend-owner decisions, root
[`AGENTS.md`](../../AGENTS.md), the
[approved PRD v1.1](../product/Dokana_PRD_v1.1_APPROVED.md), applied migrations, and the
closed [Accounting Period Contract v1](./accounting-period-v1.md) and
[Store Settings / Operational Time Contract v1](./store-settings-operational-time-v1.md).
The PostgreSQL and SQLite SQL baselines remain **unchanged**: Station 10 adds
**zero** migrations, columns, constraints, indexes, views, RLS policies, grants, functions,
or triggers. All Station 10 invariants below are enforced in application code over the
existing physical schema.

Stage 3B's owner-approved pre-release identity cutover updates D10-P9a and the existing
reference integration guides. It introduces no database schema change.

## 2. Scope and Ownership

S10 owns authoritative money posting on top of the closed S8 Money Account catalog and S9
accounting-period authority:

```text
money movements (authoritative facts)
+ derived Money Account balances
+ opening money state
+ owner ledger (equity / liability) events
+ internal transfers
+ same-domain reversal / replacement
```

S10 does **not** own and must not implement: inventory/costing (S11), supplier
invoices/payables (S12), supplier payments (S13), sales/receivables (S14), customer
collections/settlement (S15), expense recognition/payment (S16), cross-domain correction
coordination (S17), generic offline sync (S19), or reporting/dashboards (S20).

## 3. Frozen Decisions (D10-P1 … D10-P15)

### D10-P1 — Money source of truth
`ledger.money_movements` is the **authoritative, append-only** record of Money Account
monetary history. The Money Account balance is a **derived projection**, defined by
`ledger.v_money_account_balances` as `COALESCE(SUM(amount_delta_minor), 0)` per account. No
S10 service may maintain a second mutable monetary balance authority; `money_accounts` has
no balance column and must not gain one.

### D10-P2 — Money representation and the bigint edge
Storage is `bigint` minor units; the domain layer uses bigint-safe integers; the public API
uses exact decimal strings per the existing money contract. JavaScript floating point is
never monetary authority. Because transfers and reversals negate amounts, the valid absolute
posting amount domain **excludes** any value whose signed inverse is unrepresentable — i.e.
the PostgreSQL bigint minimum `-9223372036854775808` and any magnitude `> 9223372036854775807`
are rejected deterministically at validation, before any database arithmetic. Movement amount
deltas are non-zero (existing `CHECK (amount_delta_minor <> 0)`).

### D10-P3 — S10 posting-date policy
For S10 MVP the domain posting date is frozen as:

```text
postingDate = businessDate(occurredAt)   in Asia/Hebron (S7 rule)
```

This is an **S10 domain policy**, not a global redefinition of the distinct concepts
`occurredAt` / `businessDate` / `postingDate` / `accountingPeriodId` (S9 remains globally
authoritative). It exists so the existing physical `occurred_at` + `accounting_period_id`
columns and the existing `ledger.enforce_period_open('occurred_at')` trigger remain valid
**without** a `posting_date` column. Proven equivalence (Asia/Hebron, verified at
local-midnight, spring/autumn DST, year-rollover, and leap-day instants):

```text
period selected from businessDate(occurredAt)  ==  the period whose [starts_at, ends_at)
                                                    half-open UTC range contains occurredAt
```

Because S9 period boundaries are the Store-local month midnights expressed as UTC instants,
`occurredAt ∈ [starts_at, ends_at)` always holds for the period S10 assigns, so
`enforce_period_open('occurred_at')` only effectively enforces `status = 'open'` — exactly
S9 eligibility. The trigger is **not** modified.

### D10-P4 — S9 consumption
Every posting-capable S10 command runs inside the caller business-write transaction and
consumes the closed S9 authority `AccountingPeriodPostingContextService.resolveForWrite` (and
`AccountingPeriodProvisioningService.ensureMonthlyAccountingPeriod`). Canonical order:

```text
trusted Store write-eligibility
-> processed-operation lookup/claim
-> derive postingDate = businessDate(occurredAt)
-> S9 resolveForWrite (provisions/loads canonical period, holds period FOR SHARE)
-> resolve affected Money Account identity/identities
-> lock EVERY affected Money Account row FOR UPDATE
   (single- and multi-account commands alike; multiple accounts in canonical
   order per D10-P13)
-> revalidate account lifecycle/write eligibility and perform all account-dependent
   validation UNDER the lock
-> insert immutable accounting facts
-> build response snapshot
-> complete processed operation
-> commit / rollback
```

The period `FOR SHARE` lock (step 4) is always acquired **before** the Money Account
`FOR UPDATE` locks (step 6); account locks are held until the caller transaction commits
or rolls back. S10 must not reimplement month calculation, period identity, provisioning,
OPEN/CLOSED checks, or close-vs-post locking.

### D10-P4a — Money Account serialization (mandatory for every posting command)
Every new posting-capable S10 command — opening balance, owner contribution, owner loan,
owner reimbursement, owner withdrawal, internal transfer, and any reversal/replacement that
posts a Money Account effect — must acquire an **exclusive `FOR UPDATE` row lock on each
affected `money_accounts` row** (the same row S8 lifecycle locks), then **revalidate account
lifecycle/write eligibility and run all account-dependent validation while the lock is held**,
holding the lock through commit. This is not limited to transfers; single-account commands
lock their one account. "Account-dependent validation" (validation that depends on mutable
account state, and must therefore occur under the lock) includes: account is active/available
for new posting, account belongs to the trusted Store, account type is valid for the command,
**no original opening balance already exists** (D10-P5), `source ≠ destination` and both
accounts remain eligible for a transfer. Account locking exists for lifecycle/invariant
serialization only — it does **not** introduce balance non-negativity (D10-P8). Required
proofs (all via the existing `money_accounts` row lock; no new constraint or lock table):

```text
Opening uniqueness — two distinct overlapping opening operations on account X:
  A locks X FOR UPDATE -> sees no original opening -> inserts opening -> commits
  B waits for X -> acquires after A -> re-checks -> sees the original opening -> rejects
  => at most one success.

Posting-first / archive-second:
  S10 locks X FOR UPDATE -> revalidates eligible -> inserts fact -> commits
  S8 archive waits for X -> acquires after commit -> evaluates archive against the new state
  => no posting occurs after an archive decision made on stale ACTIVE state.

Archive-first / posting-second:
  S8 archive locks X FOR UPDATE -> archives -> commits
  S10 waits for X -> acquires later -> revalidates -> sees archived/unavailable -> rejects
  => no new money fact is posted on a pre-lock ACTIVE read.
```

This serialization is required purely for backend transactional correctness under realistically
overlapping HTTP requests (including retries and foreground/background overlap from the **single
primary MVP device**). It introduces no multi-device architecture, distributed locking, queueing,
conflict-resolution, or S19 sync behavior. It reuses the existing PostgreSQL row lock, the
existing business-write transaction, and the existing S8 lifecycle semantics only. Lock order is
non-cyclic: S10 posting takes period `FOR SHARE` then account `FOR UPDATE`; S8 archive takes only
account `FOR UPDATE`; S9 close takes period `FOR UPDATE` and no account lock — so no transaction
acquires a conflicting pair in reverse order.

### D10-P5 — Opening balance
Opening balance is money already present when Dokana's accounting history begins. It is
represented as a single `money_movements` row with `movement_type = 'opening_balance'` under
the normal S10 posting / S9-eligibility path. It does **not** auto-create owner equity or
liability (pre-Dokana composition is not authoritatively reconstructable). Rules:
at most **one** original opening-balance operation per Money Account, enforced in application
under the account `FOR UPDATE` lock per D10-P4a (the "does an original opening already exist?"
check is an account-dependent validation and must occur after the lock is held — a pre-check
then later insert is unsafe; no new DB constraint); a zero amount creates **no** fact; a posted
opening balance is never edited or deleted; an archived/unavailable account cannot receive a new
opening posting; correction is via the D10-P15 reversal/replacement model.

### D10-P6 — Owner accounting classification
Owner money events are never revenue or expense. Each is represented by `owner_ledger_entries`
(equity/liability deltas), paired with a `money_movements` row when money actually moves,
sharing one transaction group:

| Event | Money Account | Equity Δ | Owner-liability Δ | Revenue | Expense |
|---|---|---|---|---|---|
| Owner contribution (`capital_contribution`) | +X | +X | 0 | no | no |
| Owner loan to store (`owner_loan_to_store`) | +X | 0 | +X | no | no |
| Owner reimbursement / loan repayment (`owner_reimbursement`) | −X | 0 | −X | no | no |
| Owner personal/capital withdrawal (`personal_withdrawal` / `capital_withdrawal`) | −X | −X | 0 | no | no |

Owner liability and equity are derived projections (`ledger.v_owner_position`:
`store_owes_owner_minor = SUM(owner_liability_delta_minor)`,
`owner_equity_movement_minor = SUM(equity_delta_minor)`).

### D10-P7 — Profit withdrawal deferred
The physical `entry_type = 'profit_withdrawal'` remains **dormant**. S10 MVP exposes no
command that lets a caller declare money as "profit," because the server has no authoritative
retained-profit information (sales revenue, COGS, expenses, and corrections are not yet
implemented). The enum value is not removed; future domain authority may activate it.

### D10-P8 — Negative derived balance allowed
A negative derived Money Account balance is a valid auditable projection and is **not** an
S10 posting prohibition (offline-first, delayed/out-of-order future sync, optional missing
opening state, late-arriving facts, preservation of real facts). No mutable overdraft state
and no per-account overdraft configuration is introduced. Consequently balance
non-negativity does not require serializing postings.

### D10-P9 — Business operation vs accounting fact identity
The business command `operationId` is owned by the existing `sync.processed_operations`
infrastructure (Store binding, device binding, canonical request fingerprint, exact replay,
changed-request conflict, in-progress handling, stored response). S10 builds **no** new
idempotency system. One command may produce several immutable facts; command identity is not
fact identity.

### D10-P9a — Deterministic fact-identity contract
Existing per-table `UNIQUE(store_id, operation_id)` is unchanged. Each generated fact
receives deterministic, offline-reproducible identities derived by RFC 4122 UUIDv5:

```text
S10_FACT_NAMESPACE = faafc598-0d3d-5010-a246-0c178972e337
   = uuidv5("dokana:s10:money-fact-identity:v1", RFC4122 URL namespace 6ba7b811-9dad-11d1-80b4-00c04fd430c8)

canonicalStoreId = lowercase hyphenated trusted tenant Store UUID
canonicalCommandOp = lowercase hyphenated business operationId
factId(effect)          = uuidv5(S10_FACT_NAMESPACE, `${canonicalStoreId}|${canonicalCommandOp}|${discriminator}|id`)
factOperationId(effect) = uuidv5(S10_FACT_NAMESPACE, `${canonicalStoreId}|${canonicalCommandOp}|${discriminator}|op`)
transaction_group_id    = canonicalCommandOp        (groups all facts of one command)
```

Frozen effect discriminators: `opening`, `owner-money`, `owner-entry`, `transfer-source`,
`transfer-destination`, `transfer-header`, and for a correction the reversing fact of an
original effect `E`: `reversal:${E}` / `replacement:${E}`. Properties: same Store+command+effect →
same identity; different Store, effect or command → different identity; no locale, device-clock, or
random input. Verification vectors (Store `10000000-0000-4000-8000-000000000001`,
command `7f3a9c2e-1b4d-4a6f-8c0e-2d5b7e9a1c33`):

```text
opening              id=d79ad69a-59ee-554a-94a1-9a85fb28c365  op=c90a83e9-ab85-542d-9164-e0c6f22d1de0
owner-money          id=1760fb70-7beb-531a-b9fc-6339c4f1e3ce  op=22aca6f1-b2d0-57b6-bc60-5b5bd12954da
owner-entry          id=6a2373f1-bb6a-5ee5-b393-4ec9c15e2178  op=aa586aed-a607-5192-95db-e2b168a2c1c8
transfer-source      id=92db34a1-c74b-5f98-bc4f-db7c9110cea1  op=4bf222e6-8a0e-577e-929a-d3813d7b30e1
transfer-destination id=004d2fc2-06da-5aac-a688-56d4c850717b  op=5f08609c-2749-5a0d-b8bd-4e7aa4340c18
transfer-header      id=ed64cda6-c5b0-5868-af4b-073f6e000cbb  op=8474e615-b4e1-5702-b755-a724a9ba21aa
```

The backend-owner-approved pre-release clean cutover establishes this as the single
canonical model for all generated financial and inventory facts using this helper.
There are no deployed customer clients or production offline queues to preserve; no
legacy identity parser, alias, identity-version field, or queue translation is added.
The namespace remains stable; the UUIDv5 name now includes Store identity.

Store identity is supplied explicitly from authenticated tenant transaction context, never
from a command payload. Both fact IDs and fact-operation IDs include that Store. Existing
UUID columns, global fact primary keys, Store-qualified foreign keys, and
`UNIQUE(store_id, operation_id)` remain unchanged. `transaction_group_id` is still the
command UUID and must be interpreted within its Store. Accepted client-generated root
UUIDs are preserved; this rule applies only to server-derived deterministic facts.

Stored-response validation uses the same trusted Store and canonical derivation. Corrections
load persisted original facts within that Store, validate their identities and relationships,
and append reversal/replacement facts; they never rewrite originals. Development fixtures
must be regenerated with this convention. Unrelated historical audit/change rows are not
rewritten. Restoring pre-cutover development snapshots
requires an explicit disposable reset or separately reviewed data transition before use.

First-release offline clients and SQLite projections must use the same UUIDv5 bytes and UTF-8
name, including the canonical Store UUID. For example, a queued Sale uses discriminator
`sale`, its first line uses `sale-item:0`, and a dependent Return's `saleId`/`saleItemId`
reference those derived IDs before upload. Dependency IDs order execution; they do not
translate payload references. Retrying an envelope preserves its operation ID, payload,
sequence, and dependencies. PostgreSQL UUIDs and SQLite UUID TEXT columns represent this
same identity without a schema migration. This contract supersedes the earlier Store-less
formula in pre-release client notes and fixtures.

### D10-P10 — Immutability (physical + application)
Posted `money_movements` and `owner_ledger_entries` are immutable. This is **already enforced
physically**: the existing triggers `trg_money_movements_no_mutation` and
`trg_owner_ledger_no_mutation` run `ledger.prevent_mutation()` `BEFORE UPDATE OR DELETE` and
raise `55000` ("… is append-only. Create a reversal entry instead."), so any UPDATE/DELETE of a
posted money or owner fact is rejected **regardless of the runtime role's SQL grants**.
Independently of that guard, S10 exposes **no** UPDATE / PATCH / DELETE /
destructive-cancellation path for posted facts. Correction is reversal/replacement (D10-P15).
Narrowing the runtime role's broad `UPDATE`/`DELETE` grant remains optional defense-in-depth
(the trigger already prevents the mutation), not a correctness requirement.

### D10-P11 — Transfer accounting invariant
An internal transfer is one command → one atomic transaction producing a source movement
`−X` and a destination movement `+X` with `X > 0`, `source ≠ destination`, same Store, same
S9 posting context/period, equal absolute amount, net Store money effect `0`, zero revenue,
zero expense. Both accounts must satisfy S8 availability/lifecycle. A transfer never commits
one side only. The existing `money_transfers` header is populated atomically with both
`source_movement_id` and `destination_movement_id` (the nullable columns are never left
unset on a posted transfer).

### D10-P12 — Transfer status immutability
Physical `money_transfers.status` values (`draft`/`posted`/`cancelled`) are not all exposed
as product transitions. A posted transfer is **never** flipped `posted -> cancelled` to erase
its effect; correction is via reversal (D10-P15). No API mutates transfer state to bypass
financial reversal.

### D10-P13 — Canonical account order
A single-account command locks its one account (D10-P4a). When a command affects more than one
Money Account, all accounts are locked in **ascending lowercase canonical UUID string order**,
independent of business source/destination direction, so concurrent `A→B` and `B→A` transfers
acquire the same pair of locks in the same order and cannot form a lock cycle. Canonical
ordering is the multi-account rule; it does **not** mean locking is required only for transfers.

### D10-P14 — Store / account eligibility and replay
Store `active` → new posting allowed; `read_only` → historical reads and exact completed
replay only, no new posting; `suspended`/`archived` → fail closed per existing auth/session
policy. Money Account available/active (S8) may receive new postings; archived/held/
unavailable rejects new postings while historical reads remain. An exact completed-operation
replay returns the stored response and creates **no** new facts (child identities are not
regenerated and re-inserted); changed canonical intent under the same `operationId` is a
deterministic conflict. S10 never silently reactivates an account or Store.

### D10-P15 — Reversal / replacement boundary
Posted S10 facts are corrected by reversal/replacement, never destructive rewrite. The
original fact is preserved; a reversal is a new immutable opposite-economic fact linked via
the existing `reversal_of_id`; a replacement is a new correct fact where the workflow
requires it. The application prevents duplicate reversal of the same original fact (no new DB
uniqueness constraint). Opening-balance correction follows the same model and a
correction-generated replacement is not counted as a second original opening operation
(D10-P5). S10 owns same-domain correction only; **S17** owns cross-domain correction
coordination.

## 4. Owner Withdrawal Limit Policy (resolved from authority)

No approved PRD or contract rule imposes an equity/liability non-negativity gate on owner
withdrawals. S10 therefore freezes only the **accounting classification** (D10-P6) and does
not impose an unsupported "available equity" withdrawal ceiling; a withdrawal is recorded as
an owner drawing fact even if `v_owner_position` becomes negative (consistent with D10-P8 for
money balances). Owner **reimbursement**, however, represents repayment of an actual owner
liability and must be validated by S10.3 against the authoritative outstanding liability
(`store_owes_owner_minor`) under an appropriate serialization; it is not a general withdrawal.

### S4F2-F01 — Approved Owner reimbursement attribution (0040)

The Backend Owner approved Option A and deterministic FIFO for new reimbursements.
`ledger.owner_reimbursement_allocations` records Store, reimbursement owner-entry,
originating funding owner-entry, and positive bigint minor-unit amount. It is immutable
dependency history, not another balance ledger. Owner liability/equity and Money remain
derived exclusively from their existing ledgers. API reimbursement requests and responses
retain their existing shape; clients do not select funding.

Eligible claims are unreversed positive-liability, zero-equity `owner_loan_to_store`,
`owner_paid_expense`, and `owner_paid_supplier` facts. Immediate Expense funding and
later Expense Payments both use `owner_paid_expense`. An applied owner-loan replacement
also establishes a new claim: its positive `correction` fact must have no `reversal_of_id`
and belong to `accounting_correction.replacement.owner_loan`. Inverse bookkeeping facts
and equity-only entries never establish claims.

Reimbursement allocates remaining capacity in ascending `occurred_at`, then PostgreSQL
UUID order. Its allocations must sum to the reimbursement amount. The allocation UUID
uses the existing Money fact namespace with Store UUID, reimbursement-entry UUID, and
`owner-reimbursement-allocation:<canonical funding-entry UUID>` as discriminator.
The reimbursement/funding pair is unique within the Store.

An allocation consumes capacity only while no authoritative owner inverse references
its reimbursement entry. Reversal preserves the original allocation and releases that
exact amount; it never recomputes FIFO. A replacement reimbursement creates new allocations
against then-current capacity after its original reimbursement has been reversed.

Any active allocation against a funding origin blocks its removal, even if unrelated
Store-wide liability is sufficient or a replacement would add liability. Expense,
Expense Payment, Supplier Payment, and owner-loan corrections return HTTP 409
`OWNER_FUNDING_REIMBURSED`. Reverse the dependent reimbursement explicitly, then retry
with a new correction operation ID. Completed/rejected operation replay remains frozen
under the existing idempotency contract.

Reimbursement and its corrections already acquire the Store UPDATE lock before fact
locks. Funding writers/corrections hold the Store SHARE lock (owner-loan corrections
hold UPDATE). Allocation and funding-dependency checks use that existing lock order;
no unlocked aggregate is used to admit concurrent reimbursement. The financial facts,
allocations, audit records, change evidence for existing economic roots, and operation
outcome commit or roll back together. Allocation has no independent business date or
accounting period; its economics belong to the referenced reimbursement.

Deployment/rollback: stop writers during the pre-release 0039→0040 transition. Inspect
all historical reimbursements through the approved administrative connection before
applying 0040; FORCE RLS means a migrator's visible-row check alone is not a global
historical-data inventory. Do not fabricate historical attribution. Meaningful old
unallocated reimbursements require a Backend Owner decision. Deploy allocation-aware
code with 0040; do not roll back to writers that omit attribution after it is enabled.
Never delete allocation or ledger history as a rollback procedure.

The new relation follows composite Store foreign keys, forced RLS, runtime SELECT/INSERT
only, and append-only/audit triggers. It is server-derived dependency metadata; no new
offline mutation or public change-feed entity is introduced here. Future synchronization
and restore contracts must account for this durable relation without treating it as an
extra financial effect. Existing immutable database reference baseline remains unchanged;
0040 and the reviewed Drizzle schema define the additive physical contract.

### Stage 4F.2 approved Expense correction period reporting

Backend Owner decision S4F2-04, Option B: preserve Expense recognition in its
original period P1. Cancellation contributes the signed negative recognition
amount in correction period P2. A replacement contributes its own positive
recognition in its independently resolved period. Cancelling in the same period
nets recognition to zero; cancelling later never restates the original period.

Expense, profit, daily/monthly, and dashboard recognition reads use the same
projection of original Expense facts plus applied `expenses.cancel` / `expenses.edit`
outcomes. Existing durable correction responses supply the signed amount, occurrence,
business date, posting date, period and replacement lineage. Replays contribute no
additional event. This is a read projection, not another ledger or migration, and
requires retaining the existing durable processed-operation outcomes with the facts.

Expense report rows identify `eventType` (`recognition` or `reversal`), the original
`expenseId`, and nullable `correctionOperationId`. A reversal row's `id` is its
correction operation UUID; consumers identify a row by `(eventType, id)`. Signed
`amountMinor` and `recognizedMinor` include counter-effects. `cancelledMinor` is the
positive magnitude of reversal events in the selected period. Current root status
continues to govern the status filter; current paid/outstanding amounts attach only
to recognition rows and are not historical settlement snapshots. Date/period filters
apply to each event's own dates and period. Expense cursors are version-scoped and
include event type, so old cursors fail closed and require restarting pagination.

Expense correction activity is dated and grouped in the correction period, with
`reversalOfId` identifying the Expense and `replacementId` identifying the replacement
when present. This policy changes recognition reporting only; payment settlement,
Money and Owner ledger economics, closed-period admission, and immutable original
amount/date/period facts remain governed by their existing posting contracts.

## 5. Security, Offline, and Read Boundaries

Store/user/device identity is taken only from trusted runtime context; request bodies never
carry `storeId`/`tenantId`/role/period/computed balances/derived totals. Forced RLS and
same-Store composite foreign keys are relied upon unchanged. S10 exposes only operational
reads required by its workflows (current balance/history, owner position/history); analytical
reporting is S20. S10 keeps facts offline-safe (stable identities, amounts as decimal
strings, `occurredAt`, resolved `accountingPeriodId`, transaction grouping, reversal linkage,
provenance) but implements no S19 sync mechanism.

## 6. Deferred Defense-in-Depth (non-blocking)

The following are physically desirable but intentionally **deferred** under the frozen-database
directive and are handled by application invariants above; none blocks S10 correctness:
narrowing the runtime role's broad `UPDATE`/`DELETE` grant on the immutable fact tables (already
physically append-only via `prevent_mutation`, so this is pure defense-in-depth); absence of
central-audit (`audit.capture_row_change`) and sync change-event (`sync.capture_change_event`)
triggers on `money_movements`/`owner_ledger_entries`; optional `money_transfers` CHECK hardening
(posted ⇒ both movement links); DB-level duplicate-reversal uniqueness.

Note: posted-fact append-only immutability is **not** deferred — it is already enforced
physically by `trg_money_movements_no_mutation` / `trg_owner_ledger_no_mutation` (D10-P10).
