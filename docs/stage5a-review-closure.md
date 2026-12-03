# Independent review — Stage 5A

## Offline bootstrap / initial pull / consistent replication closure

Date: 2026-12-03. Start HEAD: `9abb24dbf8838c0c47f31d2328dd037123f0a368`, `main`.
Verdict: **PASS for the bounded server/reference SQLite review**. Stage 5B and 5C
were not started. This is not production-mobile approval or external Fable sign-off.
Implementation and separate Roadmap commits identify the reviewed diff.

## Candidate closure

| Candidate | Result and observed evidence |
| --- | --- |
| S5A2-01 | PASS. Historical devices remain in the Store snapshot; forward/reversal references resolve under deferred staging FKs; closed-period committed Money imports without authorizing new closed-period posting. |
| S5A2-04 | PASS. 101 Customer masters span 100+1 pages. A real financial commit during materialization is absent from the frozen snapshot and appears exactly once after its base cursor. No mixed-time state or handoff gap. |
| S5A2-03 | PASS. Split Expense payment events produce paid 100 / due 200 and Money -100. Complete bounded application, receipts and safe cursor commit together; incomplete batches and injected interruptions expose no partial effects. |
| S5A2-02 | PASS. Original/correction/replacement identity and authoritative correction period survive bootstrap and pull. Expense Option B retains P1 +1000 and P2 -500 in the combined fixture. Owner liability 100 and equity 0 reconstruct exactly; allocation metadata is not another balance effect. |
| S5A2-06 | PASS. Money ±9007199254740993, integer milli-units, all inventory fields, known-zero/unknown/known-nonzero cost, multiple movements, reversal lineage, server dates/periods, stock replacement, replay and rollback reconcile. Signed sc4 compatibility also passes. |
| S5A2-05 | PASS within reachable production scope. Archive/restore emits explicit lifecycle representations and preserves rows. No shared-entity hard-delete HTTP/offline command exists; persisted draft-child editing/deletion is application-unreachable. An additional runtime-role unreferenced Product delete is rejected. |
| S5A2-07 | PASS. Partial or corrupted downloads cannot activate; frozen-page retry is identical; completion activates atomically. Artifact corruption/expiry returns restart-required, missing page returns not-found, and removed membership blocks further download. |

## Findings

**Critical 0; High 7 FIXED; Medium 0; Low 0; unresolved 0 within this scope.**
The seventh identifier records the separately confirmed compatibility defect from
the S5A2-06 owner decision; it does not rename the S5A2-07 candidate.

| Finding | Root cause and consequence | Correction / status |
| --- | --- | --- |
| S5A2-F01 — HIGH | Current-device-only bootstrap omitted identities referenced by financial history. | Store-scoped historical devices included; FIXED. |
| S5A2-F02 — HIGH | Immediate SQLite FK checking depended on incidental UUID/dataset order and rejected valid forward/reversal references. | One staging transaction with deferred FKs and complete final integrity validation; FIXED. |
| S5A2-F03 — HIGH | Importing committed Money history reran open-period posting admission and rejected valid closed-period snapshots. | SQLite 10400 scoped historical import, sealed staging and unchanged normal-posting rejection; FIXED. |
| S5A2-F04 — HIGH | Cancelled/replacement Expense roots omitted the durable correction edge and P2 recognition metadata. | Authorized migration 0041, sanitized immutable correction dataset/feed entity, SQLite 10500 and compatible v2 cutover; FIXED. |
| S5A2-F05 — HIGH | SQLite rejected unknown inventory cost and omitted nine movement fields plus stock cost state. | Explicit SQLite 10600 mapping; all current inventory representation fields required; FIXED. |
| S5A2-F06 — HIGH | Replicated inventory reran local posting/current-projection validation and stock effects. | Scoped fact import suppresses reposting; authoritative projections replace state. Real projection-before-movement ordering, rollback and retry pass; FIXED. |
| S5A2-F07 — HIGH | Valid sc3 carried no consumer-schema identity, allowing a 10500 consumer to receive 10600 inventory. | Owner-approved sc4 signs SQLite 10600; old sc3 and signed obsolete schemas require rebootstrap; tampering remains invalid; FIXED. |

Retained failing proofs remain in ignored local logs. Harness failures from stale
version/action expectations, fixture setup and strict test typing were corrected
without weakening accounting assertions or changing approved product policy.

## Reconciliation and activation

PostgreSQL, bootstrap/pull JSON, SQLite facts/projections and receipts/safe cursor
agree for the tested histories. Final FK violations, partial activation, handoff
gaps, boundary duplication, duplicate event application, missing/duplicate economic
effects and partial economic visibility: **0**.

Inventory comparison checks complete movement, projection and manual-entry rows,
not only balances. In the dedicated cost fixture there are five movements,
including one reversal; three final quantities are 1001 milli-units and values are
0 known, 0 explicitly unknown, and 1001 known. Seventeen events are applied once.
Occurrence `2026-11-23T22:30:00Z` preserves authoritative business/posting date
`2026-11-24`; period and source/unit/reversal identities remain exact. Timestamp
storage uses the existing approved UTC epoch-millisecond normalization.

Customer masters are populated in the multi-page proof. Expense publication
controls prove no unintended Customer/Supplier ledger effects. A broad populated
Customer/Supplier financial replay campaign was not run and is not claimed here.
Owner reimbursement allocation rows are **NOT REQUIRED FOR STAGE 5A READ PARITY**
of the established Owner balance/history fields; offline write/recovery attribution
is deferred to 5B/5C.

Hard-delete reachability was checked in controllers, persistence writes and the
complete offline operation registry. Sale/invoice draft children are private to
atomic posting, with no exposed persisted-draft delete workflow to exercise.
Attachment DELETE is logical removal; notification retention deletion is outside
the shared bootstrap/feed dataset. No tombstone protocol was invented. Future
supported physical deletion requires its own explicit replication decision.

## Database and compatibility governance

PostgreSQL 18.4, local `DOCANA`, verified `dokana_runtime_login`; **41 applied /
0 pending**, ceiling **0041**. The sole Stage 5A PostgreSQL migration is
`0041_expense_correction_replication.sql`. It adds forced-RLS, immutable,
Store-scoped `sync.expense_correction_history`, source projection/completion
capture and v2 publication. Existing events are retained and replay boundaries
are sealed. Runtime has SELECT access, not direct writes. Drizzle matches this
relation and the v2 feed constraints/default. No financial posting authority or
accounting totals were changed.

Applied 0041 was not edited. SHA256:
`00031742838ba208ddf5073f8568168cbf48641152d862cbcc50b1e40d44d830`.
Migrations 0001–0040 and historical reference files remain unchanged. No 0042.
Populated two-Store 0040→0041 upgrade and canonical clean install through 0041
passed at the retained F04 checkpoint; development application completed there.

Supported compatibility: **bootstrap 2 / protocol 2 / feed 2 / sc4 / SQLite 10600**.
Old sc3 produces 410 `SYNC_REBOOTSTRAP_REQUIRED`, zero events and no next cursor.
Fresh manifest/base cursor agree on 10600; continuation/retry retain that claim.
Wrong Store, recovery, head/floor and signing controls remain enforced. Signed
obsolete schema is rejected; an altered unsigned claim cannot override the HMAC.
The server and compatible consumer must cut over together; older replicas require
fresh bootstrap. Offline push remains v1 and was not redesigned.

No dependency or environment-variable change. Contracts:
[Expense correction replication](contracts/expense-correction-replication-v2.md),
[inventory/schema-bound continuation](contracts/inventory-replication-10600.md).

## Executed verification

The consolidated command:

```text
npm.cmd run test:integration -- --runTestsByPath test/stage5a-replication.integration-spec.ts
```

**12 passed, 0 failed, 0 skipped, 40.926 s, exit 0** (`stage5a-final-runtime.log`).
It covers real PostgreSQL/HTTP, frozen artifacts, concurrent materialization,
split catch-up, SQLite activation, four-layer accounting reconciliation and the
interruption/access controls. It does not mock the database property under test.

After strict type cleanup, focused sc4 controls passed again and the inventory
proof passed **1/1, 11 deliberately excluded, 28.616 s**. One intermediate failure
was error-message formatting of a native SQLite error, corrected without changing
the import or assertions. Cursor/pull units: **10 passed** at the sc4 checkpoint.
Earlier canonical JSON and populated migration evidence was retained, not rerun.

`typecheck`, `lint`, `build`, `db:migrate:verify`, and `db:check`: **PASS**.
Working/staged whitespace checks are included in repository closure. Initial
lint failures were repaired with explicit query/response types, fixture-presence
guards and scalar conversion validation; no lint rule was disabled.

Cleanup checks: temporary test databases **0**, idle test transactions **0**,
Stage 5A Store residue **0**, test bootstrap/SQLite artifact directories **0**.
Applied migration checksum matches the file.

## Limits and handoff

Server/reference behavior is verified for these bounded scenarios. Production
Flutter/Drift is **not present / not verified**. The reference consumer downloads
a bounded complete batch outside the SQLite transaction and uses limit=1 receipt
cursors; this is not a general consumer or memory/scale proof.

Full repository unit/integration campaigns, broad Stage 4 suites, offline push,
disaster recovery, and baseline `06_runtime_tests.sql` were not run. Push/DR test
fixture literals were updated only for the authorized bootstrap/feed cutover;
their workflows are deferred. No production-readiness or external Fable approval
is implied.

Stage 5B deferrals: offline-generated writes, dependency ordering, stale versions,
replay/conflict admission after archive or period close, and correction/Owner
funding attribution. Stage 5C deferrals: recovery/restore and reconstruction of
the expanded replicated history. Do not begin either stage without the next
authorized task.
