import { sql } from 'drizzle-orm';

// S4F2-04 Option B. Applied correction responses already durably contain the
// signed counter-effect and its posting authority. This projection creates no
// new accounting facts and never moves recognition out of its original period.
export function expenseCorrectionEvents(storeId: string) {
  return sql`
    select p.operation_id as id, e.id as expense_id, e.store_id, e.category_id,
      e.description, e.status, e.payment_timing,
      (p.response_body #>> '{reversal,amountDeltaMinor}')::bigint as amount_minor,
      (p.response_body ->> 'occurredAt')::timestamptz as expense_at,
      (p.response_body ->> 'businessDate')::date as business_date,
      (p.response_body ->> 'postingDate')::date as posting_date,
      (p.response_body ->> 'accountingPeriodId')::uuid as accounting_period_id,
      'reversal'::text as event_type, p.operation_id as correction_operation_id,
      (p.response_body #>> '{replacement,expense,id}')::uuid as replacement_id
    from sync.processed_operations p
    join ledger.expenses e on e.store_id=p.store_id
      and e.id=(p.response_body #>> '{target,expenseId}')::uuid
    where p.store_id=${storeId}::uuid and p.status='applied'
      and p.action in ('expenses.cancel','expenses.edit')
      and e.status='cancelled'
  `;
}

export function expenseRecognitionEvents(storeId: string) {
  return sql`
    select e.id, e.id as expense_id, e.store_id, e.category_id, e.description,
      e.status, e.payment_timing, e.amount_minor, e.expense_at,
      (e.expense_at at time zone 'Asia/Hebron')::date as business_date,
      (e.expense_at at time zone 'Asia/Hebron')::date as posting_date,
      e.accounting_period_id, 'recognition'::text as event_type,
      null::uuid as correction_operation_id, null::uuid as replacement_id
    from ledger.expenses e
    where e.store_id=${storeId}::uuid and e.status in ('posted','cancelled')
    union all
    ${expenseCorrectionEvents(storeId)}
  `;
}
