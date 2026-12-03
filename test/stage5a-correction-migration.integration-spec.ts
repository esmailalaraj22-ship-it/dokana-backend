import { randomUUID } from 'node:crypto';
import { applyMigration, verifyMigrationSession } from '../scripts/migrate';
import { createInventoryTestDatabase } from './inventory-postgresql-fixture';

describe('S5A2-F04 populated 0040 -> 0041 migration', () => {
  jest.setTimeout(180_000);
  it('backfills both tenants under RLS, preserves old events, seals the boundary and protects immutable lineage', async () => {
    const database = await createInventoryTestDatabase('0041_expense_correction_replication.sql');
    const stores = [randomUUID(), randomUUID()];
    const originals = [randomUUID(), randomUUID()];
    const corrections = [randomUUID(), randomUUID()];
    const periods = [randomUUID(), randomUUID()];
    const devices = [randomUUID(), randomUUID()];
    try {
      expect(
        (
          await database.admin.query<Record<string, unknown>>(
            'select count(*)::int as count from platform.schema_migrations',
          )
        ).rows[0]?.count,
      ).toBe(40);
      // Synthetic pre-upgrade source fixtures only. All migration work below runs
      // with the real migrator role, normal triggers, and forced source RLS.
      for (let i = 0; i < 2; i++) {
        await database.admin.query<Record<string, unknown>>(
          "insert into ledger.stores(id,name,status) values($1,'S5A migration fixture','active')",
          [stores[i]],
        );
        await database.admin.query<Record<string, unknown>>(
          `insert into ledger.devices(id,store_id,device_name,platform,installation_id,device_prefix,status)
          values($1,$2,'migration','android',$3,$4,'active')`,
          [devices[i], stores[i], randomUUID(), `S5AM${i.toString()}`],
        );
        await database.admin.query<Record<string, unknown>>(
          `insert into ledger.accounting_periods(id,store_id,period_year,period_month,starts_at,ends_at,status,closed_at,operation_id)
          values($1,$2,2026,11,'2026-10-31T22:00Z','2026-11-30T22:00Z','closed','2026-11-30T22:00Z',$3)`,
          [periods[i], stores[i], randomUUID()],
        );
        await database.admin.query<Record<string, unknown>>(
          `insert into ledger.expenses(id,store_id,description,amount_minor,expense_at,payment_timing,status,cancelled_at,operation_id)
          values($1,$2,'historical correction',500,'2026-09-15T10:00Z','due_later','cancelled','2026-11-20T10:00Z',$3)`,
          [originals[i], stores[i], randomUUID()],
        );
        await database.admin.query<Record<string, unknown>>(
          `insert into sync.processed_operations(store_id,operation_id,device_id,aggregate_type,aggregate_id,action,request_hash,status,response_code,response_body,completed_at)
          values($1,$2,$3,'expense',$4,'expenses.cancel',$5,'applied',201,$6,now())`,
          [
            stores[i],
            corrections[i],
            devices[i],
            originals[i],
            'a'.repeat(64),
            JSON.stringify({
              operationId: corrections[i],
              target: { expenseId: originals[i] },
              reversal: { amountDeltaMinor: '-500' },
              occurredAt: '2026-11-20T10:00:00Z',
              businessDate: '2026-11-20',
              postingDate: '2026-11-20',
              accountingPeriodId: periods[i],
              replacement: null,
            }),
          ],
        );
        await database.admin.query<Record<string, unknown>>(
          `insert into sync.store_change_watermarks_v1(store_id,last_sequence,minimum_replayable_sequence) values($1,1,0)`,
          [stores[i]],
        );
        await database.admin.query<Record<string, unknown>>(
          `insert into sync.store_change_events_v1(store_id,store_sequence,entity_type,entity_key,entity_id,action,entity_version,payload,occurred_at,representation_version,representation)
          values($1,1,'expense',$2::text,$2::uuid,'cancel',2,'{}','2026-11-20T10:00Z',1,$3)`,
          [
            stores[i],
            originals[i],
            JSON.stringify({ id: originals[i], store_id: stores[i], status: 'cancelled' }),
          ],
        );
      }
      const before = (
        await database.admin.query<Record<string, unknown>>(
          'select * from sync.store_change_events_v1 order by store_id,store_sequence',
        )
      ).rows;
      const migration = await database.migration.connect();
      try {
        await verifyMigrationSession(migration);
        await applyMigration(migration, database.file);
      } finally {
        await migration.query('reset role');
        migration.release();
      }
      expect(
        (
          await database.admin.query<Record<string, unknown>>(
            'select count(*)::int as count from platform.schema_migrations',
          )
        ).rows[0]?.count,
      ).toBe(41);
      expect(
        (
          await database.admin.query<Record<string, unknown>>(
            'select * from sync.store_change_events_v1 order by store_id,store_sequence',
          )
        ).rows,
      ).toEqual(before);
      expect(
        (
          await database.admin.query<Record<string, unknown>>(
            'select last_sequence::text,minimum_replayable_sequence::text from sync.store_change_watermarks_v1',
          )
        ).rows,
      ).toEqual([
        { last_sequence: '1', minimum_replayable_sequence: '1' },
        { last_sequence: '1', minimum_replayable_sequence: '1' },
      ]);
      const history = (
        await database.admin.query<Record<string, unknown>>(
          'select * from sync.expense_correction_history',
        )
      ).rows;
      expect(history).toHaveLength(2);
      for (let i = 0; i < 2; i++)
        expect(history.find((row) => row.store_id === stores[i])).toMatchObject({
          id: corrections[i],
          original_expense_id: originals[i],
          replacement_expense_id: null,
          amount_delta_minor: '-500',
          accounting_period_id: periods[i],
          action: 'expenses.cancel',
          version: '1',
        });
      const protectedState = await database.admin.query<
        Record<string, unknown>
      >(`select relrowsecurity,relforcerowsecurity,
        pg_get_userbyid(relowner) as owner from pg_class where oid='sync.expense_correction_history'::regclass`);
      expect(protectedState.rows).toEqual([
        { relrowsecurity: true, relforcerowsecurity: true, owner: 'shop_app_migrator' },
      ]);
      const writer = await database.migration.connect();
      try {
        await verifyMigrationSession(writer);
        for (const statement of [
          'update sync.expense_correction_history set amount_delta_minor=-1',
          'delete from sync.expense_correction_history',
        ]) {
          await writer.query('begin');
          await writer.query("select set_config('app.store_id',$1,true)", [stores[0]]);
          await expect(writer.query(statement)).rejects.toBeDefined();
          await writer.query('rollback');
        }
        await writer.query('begin');
        await writer.query("select set_config('app.store_id',$1,true)", [stores[0]]);
        await expect(
          writer.query(
            `insert into sync.expense_correction_history
          (store_id,id,original_expense_id,action,occurred_at,business_date,posting_date,accounting_period_id,amount_delta_minor)
          values($1,$2,$3,'expenses.cancel','2026-11-20T10:00Z','2026-11-20','2026-11-20',$4,-500)`,
            [stores[0], randomUUID(), originals[1], periods[0]],
          ),
        ).rejects.toMatchObject({ code: '23503' });
        await writer.query('rollback');
      } finally {
        await writer.query('reset role');
        writer.release();
      }
    } finally {
      await database.close();
    }
  });
});
