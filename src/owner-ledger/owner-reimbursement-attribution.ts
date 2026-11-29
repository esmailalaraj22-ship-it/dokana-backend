import { sql } from 'drizzle-orm';

import type { DatabaseTransaction } from '../database/database.types';
import { deriveMoneyFactId } from '../money-movements/money-movement-identity';

export const ownerFundingReimbursedFailure = {
  code: 'OWNER_FUNDING_REIMBURSED',
  message: 'Reverse the active owner reimbursement before correcting its funding.',
  statusCode: 409,
} as const;

export class OwnerFundingReimbursedError extends Error {
  constructor() {
    super(ownerFundingReimbursedFailure.message);
    this.name = 'OwnerFundingReimbursedError';
  }
}

// Callers hold the existing Store lock from transaction admission: reimbursement
// and its corrections take UPDATE; funding writers/corrections take SHARE (or
// UPDATE for owner loans). Thus no reimbursement can race a funding removal.
export async function assertOwnerFundingUnconsumed(
  transaction: DatabaseTransaction,
  storeId: string,
  fundingEntryId: string,
): Promise<void> {
  const result = await transaction.execute<{ consumed: boolean }>(sql`
    select exists (
      select 1 from ledger.owner_reimbursement_allocations a
      where a.store_id=${storeId}::uuid and a.funding_entry_id=${fundingEntryId}::uuid
        and not exists (
          select 1 from ledger.owner_ledger_entries inverse
          where inverse.store_id=a.store_id
            and inverse.reversal_of_id=a.reimbursement_entry_id
        )
    ) as consumed
  `);
  if (result.rows[0]?.consumed) throw new OwnerFundingReimbursedError();
}

export async function allocateOwnerReimbursement(
  transaction: DatabaseTransaction,
  storeId: string,
  reimbursementEntryId: string,
  amount: bigint,
): Promise<void> {
  // Positive correction rows are eligible ONLY when an applied owner-loan
  // replacement operation establishes them as new funding. Inverse entries are
  // never funding. Expense/Supplier replacements retain their native entry type.
  const funding = await transaction.execute<{ id: string; remaining: string }>(sql`
    select f.id, (f.owner_liability_delta_minor - coalesce((
      select sum(a.amount_minor) from ledger.owner_reimbursement_allocations a
      where a.store_id=f.store_id and a.funding_entry_id=f.id
        and not exists (
          select 1 from ledger.owner_ledger_entries inverse
          where inverse.store_id=a.store_id
            and inverse.reversal_of_id=a.reimbursement_entry_id
        )
    ),0))::text as remaining
    from ledger.owner_ledger_entries f
    where f.store_id=${storeId}::uuid
      and f.owner_liability_delta_minor>0 and f.equity_delta_minor=0
      and f.reversal_of_id is null
      and (f.entry_type in ('owner_loan_to_store','owner_paid_expense','owner_paid_supplier')
        or (f.entry_type='correction' and exists (
          select 1 from sync.processed_operations p
          where p.store_id=f.store_id and p.operation_id=f.transaction_group_id
            and p.status='applied'
            and p.action='accounting_correction.replacement.owner_loan'
        )))
      and not exists (
        select 1 from ledger.owner_ledger_entries inverse
        where inverse.store_id=f.store_id and inverse.reversal_of_id=f.id
      )
    order by f.occurred_at, f.id
  `);
  let unallocated = amount;
  for (const origin of funding.rows) {
    const remaining = BigInt(origin.remaining);
    if (remaining < 0n) throw new Error('Owner funding capacity is inconsistent.');
    if (remaining === 0n) continue;
    const allocated = remaining < unallocated ? remaining : unallocated;
    const id = deriveMoneyFactId(
      storeId,
      reimbursementEntryId,
      `owner-reimbursement-allocation:${origin.id}`,
    );
    await transaction.execute(sql`
      insert into ledger.owner_reimbursement_allocations
        (id,store_id,reimbursement_entry_id,funding_entry_id,amount_minor)
      values (${id}::uuid,${storeId}::uuid,${reimbursementEntryId}::uuid,
              ${origin.id}::uuid,${allocated.toString()}::bigint)
    `);
    unallocated -= allocated;
    if (unallocated === 0n) break;
  }
  // Aggregate admission already checked liability. Missing eligible capacity is
  // an integrity failure, never permission to manufacture historical attribution.
  if (unallocated !== 0n) throw new Error('Owner reimbursement funding capacity is inconsistent.');
}
