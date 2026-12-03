import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  date,
  foreignKey,
  index,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { expenses } from './expenses';
import { accountingPeriods, stores } from './ledger';
import { syncSchema } from './sync';

// Reference-only key mapping for the existing infrastructure authority. Not
// exported as a new managed table and never exposed in bootstrap or pull.
const correctionOperationSource = syncSchema.table('processed_operations', {
  storeId: uuid('store_id').notNull(),
  operationId: uuid('operation_id').notNull(),
});

export const expenseCorrectionHistory = syncSchema.table(
  'expense_correction_history',
  {
    storeId: uuid('store_id')
      .notNull()
      .references(() => stores.id, { onDelete: 'restrict' }),
    id: uuid('id').notNull(),
    originalExpenseId: uuid('original_expense_id').notNull(),
    action: text('action').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    businessDate: date('business_date', { mode: 'string' }).notNull(),
    postingDate: date('posting_date', { mode: 'string' }).notNull(),
    accountingPeriodId: uuid('accounting_period_id').notNull(),
    amountDeltaMinor: bigint('amount_delta_minor', { mode: 'bigint' }).notNull(),
    replacementExpenseId: uuid('replacement_expense_id'),
    version: bigint('version', { mode: 'bigint' }).notNull().default(1n),
  },
  (table) => [
    primaryKey({ columns: [table.storeId, table.id] }),
    foreignKey({
      columns: [table.storeId, table.id],
      foreignColumns: [correctionOperationSource.storeId, correctionOperationSource.operationId],
    }),
    foreignKey({
      columns: [table.storeId, table.originalExpenseId],
      foreignColumns: [expenses.storeId, expenses.id],
    }),
    foreignKey({
      columns: [table.storeId, table.replacementExpenseId],
      foreignColumns: [expenses.storeId, expenses.id],
    }),
    foreignKey({
      columns: [table.storeId, table.accountingPeriodId],
      foreignColumns: [accountingPeriods.storeId, accountingPeriods.id],
    }),
    index('idx_expense_correction_history_original').on(table.storeId, table.originalExpenseId),
    check(
      'expense_correction_history_action_check',
      sql`${table.action} in ('expenses.cancel','expenses.edit')`,
    ),
    check('expense_correction_history_amount_delta_minor_check', sql`${table.amountDeltaMinor}<0`),
    check('expense_correction_history_version_check', sql`${table.version}=1`),
    check(
      'expense_correction_history_check',
      sql`(${table.action}='expenses.cancel' and ${table.replacementExpenseId} is null) or (${table.action}='expenses.edit' and ${table.replacementExpenseId} is not null and ${table.replacementExpenseId}<>${table.originalExpenseId})`,
    ),
  ],
);
