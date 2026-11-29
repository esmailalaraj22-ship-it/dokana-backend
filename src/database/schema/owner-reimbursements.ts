import { sql } from 'drizzle-orm';
import { bigint, check, foreignKey, index, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

import { ledgerSchema, ownerLedgerEntries, stores } from './ledger';

export const ownerReimbursementAllocations = ledgerSchema.table(
  'owner_reimbursement_allocations',
  {
    id: uuid('id').primaryKey(),
    storeId: uuid('store_id').notNull(),
    reimbursementEntryId: uuid('reimbursement_entry_id').notNull(),
    fundingEntryId: uuid('funding_entry_id').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'owner_reimbursement_allocations_store_fkey',
      columns: [table.storeId],
      foreignColumns: [stores.id],
    })
      .onUpdate('cascade')
      .onDelete('restrict'),
    foreignKey({
      name: 'owner_reimbursement_allocations_reimbursement_fkey',
      columns: [table.storeId, table.reimbursementEntryId],
      foreignColumns: [ownerLedgerEntries.storeId, ownerLedgerEntries.id],
    })
      .onUpdate('cascade')
      .onDelete('restrict'),
    foreignKey({
      name: 'owner_reimbursement_allocations_funding_fkey',
      columns: [table.storeId, table.fundingEntryId],
      foreignColumns: [ownerLedgerEntries.storeId, ownerLedgerEntries.id],
    })
      .onUpdate('cascade')
      .onDelete('restrict'),
    unique('owner_reimbursement_allocations_pair_key').on(
      table.storeId,
      table.reimbursementEntryId,
      table.fundingEntryId,
    ),
    index('idx_owner_reimbursement_allocations_funding').on(table.storeId, table.fundingEntryId),
    check('owner_reimbursement_allocations_amount_check', sql`${table.amountMinor} > 0`),
    check(
      'owner_reimbursement_allocations_distinct_check',
      sql`${table.reimbursementEntryId} <> ${table.fundingEntryId}`,
    ),
  ],
);
