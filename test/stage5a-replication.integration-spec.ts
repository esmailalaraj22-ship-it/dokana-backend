import { createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile, unlink } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Logger, PARAMS_PROVIDER_TOKEN } from 'nestjs-pino';
import type { Pool } from 'pg';
import request from 'supertest';

import { AUTH_DATABASE_POOL } from '../src/auth/auth.constants';
import { PasswordService } from '../src/auth/password.service';
import { configureApplication } from '../src/bootstrap';
import { createLoggingParams } from '../src/common/logging/logging.module';
import { AppConfigService } from '../src/config/app-config.service';
import { DATABASE_POOL } from '../src/database/database.constants';
import { BOOTSTRAP_ARTIFACT_ROOT } from '../src/sync/bootstrap-artifact.store';
import { bootstrapChecksum } from '../src/sync/bootstrap-canonical-json';
import { bootstrapBusinessDatasets } from '../src/sync/bootstrap-datasets';
import type {
  BootstrapJsonValue,
  BootstrapManifest,
  BootstrapPage,
  BootstrapRecord,
} from '../src/sync/bootstrap.types';
import { SyncCursorService } from '../src/sync/sync-cursor.service';
import { BootstrapRepository } from '../src/sync/bootstrap.repository';
import type { ChangePullResponse } from '../src/sync/change-pull.types';
import type { ExpenseRecognitionCorrectionResponse } from '../src/expenses/expense-correction.types';
import {
  createInventoryTestDatabase,
  type InventoryTestDatabase,
  upgradeInventoryTestDatabaseToCurrent,
} from './inventory-postgresql-fixture';
import { createTestPool, readLocalPostgresTestEnvironment } from './postgresql-test-environment';
import {
  referenceText,
  activateBootstrapInSqlite,
  assertBootstrapCompatibility,
  bootstrapPageKey,
  createCurrentSqliteDatabase,
  insertBootstrapRecord,
  applyTransferPullBatch,
} from './sqlite-bootstrap-reference';

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error('Required Stage 5A fixture is missing');
  return value;
}

// Group A is shared by relational and later shape/accounting proofs. Every financial
// history row is created through the real authenticated HTTP workflow/runtime role.
describe('Stage 5A reference replication on isolated PostgreSQL', () => {
  jest.setTimeout(180_000);
  let database: InventoryTestDatabase | undefined;
  let authPool: Pool | undefined;
  let runtimePool: Pool | undefined;
  let app: NestExpressApplication | undefined;
  let server: Server;
  let artifactRoot: string;
  let sqliteRoot: string;
  let token: string;
  let licenseId: string;
  let manifest: BootstrapManifest;
  let pages: Map<string, BootstrapPage>;
  const storeId = randomUUID();
  const foreignStoreId = randomUUID();
  const userId = randomUUID();
  const oldDeviceId = randomUUID();
  const currentDeviceId = randomUUID();
  const foreignDeviceId = randomUUID();
  const accounts = [randomUUID(), randomUUID(), randomUUID()];
  const transferOperation = randomUUID();
  const correctionOperation = randomUUID();
  const occurredAt = '2026-10-20T10:00:00Z';
  const email = `s5a-${userId}@example.test`;
  const password = randomUUID();

  function db(): InventoryTestDatabase {
    if (!database) throw new Error('Stage 5A disposable database unavailable');
    return database;
  }

  function auth() {
    return { authorization: `Bearer ${token}` };
  }

  async function login(deviceId: string): Promise<void> {
    const response = await request(server)
      .post('/v1/auth/login')
      .send({
        email,
        password,
        storeId,
        deviceId,
        deviceName: 'Stage 5A fixture',
        devicePlatform: 'android',
      })
      .expect(200);
    const body = response.body as { accessToken: string; deviceId: string };
    expect(body.deviceId).toBe(deviceId);
    token = body.accessToken;
  }

  async function snapshot(): Promise<void> {
    const response = await request(server)
      .post('/v1/sync/bootstrap')
      .set(auth())
      .send({ bootstrapVersion: 2, licenseId })
      .expect(200);
    manifest = response.body as BootstrapManifest;
    pages = new Map();
    for (const dataset of manifest.datasets) {
      for (let pageNumber = 1; pageNumber <= dataset.pageCount; pageNumber++) {
        const page = await request(server)
          .get(
            `/v1/sync/bootstrap/${manifest.sessionId}/datasets/${dataset.id}/pages/${pageNumber.toString()}`,
          )
          .set(auth())
          .expect(200);
        pages.set(bootstrapPageKey(dataset.id, pageNumber), page.body as BootstrapPage);
      }
    }
  }

  function records(dataset: string): BootstrapRecord[] {
    return [...pages.values()]
      .filter((page) => page.datasetId === dataset)
      .flatMap((page) => page.records);
  }

  beforeAll(async () => {
    const environment = readLocalPostgresTestEnvironment();
    if (!environment) throw new Error('Approved local non-production PostgreSQL required');
    database = await createInventoryTestDatabase('0040_owner_reimbursement_attribution.sql');
    await upgradeInventoryTestDatabaseToCurrent(db(), []);
    const authUrl = new URL(environment.authUrl);
    authUrl.pathname = `/${db().databaseName}`;
    authPool = createTestPool(authUrl.toString(), 'dokana-s5a-auth', 2);
    const runtimeUrl = new URL(environment.runtimeUrl);
    runtimeUrl.pathname = `/${db().databaseName}`;
    runtimePool = createTestPool(runtimeUrl.toString(), 'dokana-s5a-runtime', 4);
    artifactRoot = await mkdtemp(join(tmpdir(), 'dokana-s5a-artifacts-'));
    sqliteRoot = await mkdtemp(join(tmpdir(), 'dokana-s5a-sqlite-'));
    const passwordHash = await new PasswordService().hash(password);
    await db().admin.query<Record<string, unknown>>(
      `insert into ledger.stores(id,name,status)
      values($1,'Stage 5A Store','active'),($2,'Stage 5A foreign','active')`,
      [storeId, foreignStoreId],
    );
    await db().admin.query<Record<string, unknown>>(
      `insert into ledger.app_settings(store_id,timezone_name)
      values($1,'Asia/Hebron')`,
      [storeId],
    );
    await db().admin.query<Record<string, unknown>>(
      `insert into platform.users(id,email,normalized_email,password_hash,full_name)
      values($1,$2,$2,$3,'Stage 5A Owner')`,
      [userId, email, passwordHash],
    );
    await db().admin.query<Record<string, unknown>>(
      `insert into platform.store_memberships(id,store_id,user_id,role,status)
      values($1,$2,$3,'owner','active')`,
      [randomUUID(), storeId, userId],
    );
    await upgradeInventoryTestDatabaseToCurrent(db(), [storeId, foreignStoreId]);
    for (const [index, accountId] of accounts.entries()) {
      await db().admin.query<Record<string, unknown>>(
        `insert into ledger.money_accounts
        (id,store_id,name,normalized_name,account_type,availability,status,operation_id)
        values($1,$2,$3,$3,$4,'available','active',$5)`,
        [
          accountId,
          storeId,
          `account ${index.toString()}`,
          index === 0 ? 'cash' : 'transfer',
          randomUUID(),
        ],
      );
    }
    await db().admin.query<Record<string, unknown>>(
      `insert into ledger.devices
      (id,store_id,device_name,platform,installation_id,device_prefix,status)
      values($1,$2,'Foreign','android',$3,'FOREIGN','active')`,
      [foreignDeviceId, foreignStoreId, randomUUID()],
    );
    const { AppModule } = await import('../src/app.module');
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DATABASE_POOL)
      .useValue(runtimePool)
      .overrideProvider(AUTH_DATABASE_POOL)
      .useValue(authPool)
      .overrideProvider(BOOTSTRAP_ARTIFACT_ROOT)
      .useValue(artifactRoot)
      .overrideProvider(PARAMS_PROVIDER_TOKEN)
      .useFactory({
        factory: (config: AppConfigService) =>
          createLoggingParams(config, { write: () => undefined }),
        inject: [AppConfigService],
      })
      .compile();
    app = module.createNestApplication<NestExpressApplication>({ bodyParser: false });
    app.useLogger(app.get(Logger));
    configureApplication(app, app.get(AppConfigService));
    await app.init();
    server = app.getHttpServer();
    await login(oldDeviceId);
    await request(server)
      .post('/v1/money-transfers')
      .set(auth())
      .send({
        operationId: transferOperation,
        sourceAccountId: accounts[0],
        destinationAccountId: accounts[1],
        amountMinor: '1000',
        occurredAt,
      })
      .expect(201);
    await request(server)
      .post(`/v1/money-transfers/${transferOperation}/replacement`)
      .set(auth())
      .send({
        operationId: correctionOperation,
        destinationAccountId: accounts[2],
        amountMinor: '700',
        occurredAt,
      })
      .expect(201);
    // Fixture configuration models a previously replaced device. No recovery
    // or device-replacement workflow is under test at this Stage 5A checkpoint.
    await db().admin.query<Record<string, unknown>>(
      `update ledger.devices set status='replaced',version=version+1 where id=$1`,
      [oldDeviceId],
    );
    await login(currentDeviceId);
    const license = await request(server)
      .post('/v1/licenses/verify')
      .set(auth())
      .send({ operationId: randomUUID() })
      .expect(200);
    licenseId = (license.body as { license: { payload: { licenseId: string } } }).license.payload
      .licenseId;
    await snapshot();
  });

  afterAll(async () => {
    try {
      if (app) await app.close();
      else await Promise.all([authPool?.end(), runtimePool?.end()]);
      if (database) {
        const idle = await database.admin.query<
          Record<string, unknown>
        >(`select count(*)::int as count from pg_stat_activity
          where datname=current_database() and state like 'idle in transaction%'`);
        expect(idle.rows).toEqual([{ count: 0 }]);
      }
    } finally {
      await database?.close();
      if (artifactRoot) await rm(artifactRoot, { recursive: true, force: true });
      if (sqliteRoot) await rm(sqliteRoot, { recursive: true, force: true });
    }
  });

  it('S5A2-01 preserves historical device reference closure without another Store', async () => {
    const financial = await db().admin.query<Record<string, unknown>>(
      `select id,device_id,amount_delta_minor::text as amount,
      reversal_of_id from ledger.money_movements where store_id=$1 order by id`,
      [storeId],
    );
    expect(financial.rows).toHaveLength(6);
    expect(financial.rows.every((row) => row.device_id === oldDeviceId)).toBe(true);
    expect(financial.rows.filter((row) => row.reversal_of_id !== null)).toHaveLength(2);
    expect(
      records('money_movements')
        .map((row) => row.id)
        .sort(),
    ).toEqual(financial.rows.map((row) => row.id).sort());
    expect(
      records('devices')
        .map((row) => row.id)
        .sort(),
    ).toEqual([oldDeviceId, currentDeviceId].sort());
    expect(records('devices').some((row) => row.id === foreignDeviceId)).toBe(false);
  });

  it('S5A2-01 activates populated transfer/replacement history with exact facts and safe base cursor', async () => {
    const path = join(sqliteRoot, 'group-a.db');
    try {
      activateBootstrapInSqlite(path, manifest, pages);
    } catch (error) {
      const partial = new DatabaseSync(path);
      try {
        expect(partial.prepare('select count(*) as count from stores').get()).toEqual({ count: 0 });
        expect(partial.prepare('select count(*) as count from local_dataset_state').get()).toEqual({
          count: 0,
        });
        expect(partial.prepare('select count(*) as count from sync_state').get()).toEqual({
          count: 0,
        });
      } finally {
        partial.close();
      }
      throw error;
    }
    const sqlite = new DatabaseSync(path);
    try {
      expect(sqlite.prepare('pragma foreign_keys').get()).toEqual({ foreign_keys: 1 });
      expect(sqlite.prepare('pragma foreign_key_check').all()).toEqual([]);
      for (const dataset of manifest.datasets) {
        expect(sqlite.prepare(`select count(*) as count from "${dataset.id}"`).get()).toEqual({
          count: dataset.recordCount,
        });
      }
      for (const dataset of bootstrapBusinessDatasets) {
        const scope = dataset.id === 'stores' ? 'id' : 'store_id';
        const count = await db().admin.query<Record<string, unknown>>(
          `select count(*)::int as count from ${dataset.relation} where ${scope}=$1`,
          [storeId],
        );
        expect(records(dataset.id)).toHaveLength(count.rows[0]?.count as number);
      }
      const sql = `select id,store_id,account_id,cast(amount_delta_minor as text) as amount,
        reversal_of_id,transaction_group_id,transfer_group_id,reference_type,reference_id,
        operation_id,device_id,accounting_period_id from money_movements order by id`;
      const authoritative = await db().admin.query<Record<string, unknown>>(
        sql.replace('from money_movements', 'from ledger.money_movements where store_id=$1'),
        [storeId],
      );
      expect(sqlite.prepare(sql).all()).toEqual(authoritative.rows);
      for (const row of authoritative.rows) {
        expect(records('money_movements').find((fact) => fact.id === row.id)).toMatchObject({
          ...Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'amount')),
          amount_delta_minor: row.amount,
        });
      }
      const state = sqlite
        .prepare(`select last_safe_cursor,cursor_application_status from sync_state`)
        .get();
      expect(state).toEqual({
        last_safe_cursor: manifest.baseCursor,
        cursor_application_status: 'ready',
      });
      expect(
        sqlite.prepare(`select dataset_status,safe_base_cursor from local_dataset_state`).get(),
      ).toEqual({ dataset_status: 'active', safe_base_cursor: manifest.baseCursor });
      expect(sqlite.prepare('select count(*) as count from sync_inbox_receipts').get()).toEqual({
        count: 0,
      });
      const watermark = await db().admin.query<Record<string, unknown>>(
        `select last_sequence::text as value from sync.store_change_watermarks_v1 where store_id=$1`,
        [storeId],
      );
      expect(app?.get(SyncCursorService).decode(manifest.baseCursor).sequence.toString()).toBe(
        watermark.rows[0]?.value,
      );
    } finally {
      sqlite.close();
    }
  });

  it('S5A2-01 activates the same immutable history after its period is closed', async () => {
    const period = records('accounting_periods')[0];
    if (!period || typeof period.id !== 'string') throw new Error('Expected historical period');
    const before = await db().admin.query<Record<string, unknown>>(
      `select id,amount_delta_minor::text as amount,reversal_of_id,
      accounting_period_id from ledger.money_movements where store_id=$1 order by id`,
      [storeId],
    );
    await request(server)
      .post(`/v1/accounting-periods/${period.id}/close`)
      .set(auth())
      .send({ operationId: randomUUID(), expectedVersion: period.version })
      .expect(200);
    await snapshot();
    expect(records('accounting_periods')).toEqual([
      expect.objectContaining({ id: period.id, status: 'closed', version: '2' }),
    ]);
    const after = await db().admin.query<Record<string, unknown>>(
      `select id,amount_delta_minor::text as amount,reversal_of_id,
      accounting_period_id from ledger.money_movements where store_id=$1 order by id`,
      [storeId],
    );
    expect(after.rows).toEqual(before.rows);
    expect(
      records('money_movements')
        .map((row) => row.id)
        .sort(),
    ).toEqual(before.rows.map((row) => row.id).sort());
    const path = join(sqliteRoot, 'closed-history.db');
    try {
      activateBootstrapInSqlite(path, manifest, pages);
    } catch (error) {
      const partial = new DatabaseSync(path);
      try {
        expect(partial.prepare('select count(*) as count from stores').get()).toEqual({ count: 0 });
        expect(partial.prepare('select count(*) as count from local_dataset_state').get()).toEqual({
          count: 0,
        });
        expect(partial.prepare('select count(*) as count from sync_state').get()).toEqual({
          count: 0,
        });
      } finally {
        partial.close();
      }
      throw error;
    }
    const sqlite = new DatabaseSync(path);
    try {
      expect(sqlite.prepare('pragma foreign_key_check').all()).toEqual([]);
      expect(
        sqlite
          .prepare('select id,status,cast(version as text) as version from accounting_periods')
          .all(),
      ).toEqual([{ id: period.id, status: 'closed', version: '2' }]);
      expect(
        sqlite
          .prepare(
            `select id,cast(amount_delta_minor as text) as amount,reversal_of_id,
        accounting_period_id from money_movements order by id`,
          )
          .all(),
      ).toEqual(before.rows);
      expect(sqlite.prepare('select last_safe_cursor from sync_state').get()).toEqual({
        last_safe_cursor: manifest.baseCursor,
      });
      const exactFacts = await db().admin.query<Record<string, unknown>>(
        `select id,store_id,account_id,accounting_period_id,
        movement_type,amount_delta_minor::text as amount,reference_type,reference_id,
        transaction_group_id,transfer_group_id,counter_account_id,counterparty_name,
        external_reference,notes,reversal_of_id,device_id,operation_id,
        floor(extract(epoch from occurred_at)*1000)::text as occurred_ms,
        floor(extract(epoch from created_at)*1000)::text as created_ms
        from ledger.money_movements where store_id=$1 order by id`,
        [storeId],
      );
      expect(
        sqlite
          .prepare(
            `select id,store_id,account_id,accounting_period_id,movement_type,
        cast(amount_delta_minor as text) as amount,reference_type,reference_id,
        transaction_group_id,transfer_group_id,counter_account_id,counterparty_name,
        external_reference,notes,reversal_of_id,device_id,operation_id,
        cast(occurred_at as text) as occurred_ms,cast(created_at as text) as created_ms
        from money_movements order by id`,
          )
          .all(),
      ).toEqual(exactFacts.rows);
      for (const fact of exactFacts.rows) {
        const transported = records('money_movements').find((row) => row.id === fact.id);
        if (!transported) throw new Error('Missing transported Money fact');
        expect(transported).toMatchObject(
          Object.fromEntries(
            Object.entries(fact).filter(
              ([key]) => !['amount', 'occurred_ms', 'created_ms'].includes(key),
            ),
          ),
        );
        expect(transported.amount_delta_minor).toBe(fact.amount);
        expect(BigInt(Date.parse(referenceText(transported.occurred_at))).toString()).toBe(
          fact.occurred_ms,
        );
        expect(BigInt(Date.parse(referenceText(transported.created_at))).toString()).toBe(
          fact.created_ms,
        );
      }
      expect(manifest.sqliteSchemaVersion).toBe(10600);
      expect(sqlite.prepare('pragma user_version').get()).toEqual({ user_version: 10600 });
      expect(sqlite.prepare('pragma foreign_keys').get()).toEqual({ foreign_keys: 1 });
      expect(
        sqlite.prepare('select count(*) as count from bootstrap_money_admissions_v104').get(),
      ).toEqual({ count: 0 });
      expect(sqlite.prepare('select count(*) as count from sync_inbox_receipts').get()).toEqual({
        count: 0,
      });
      const original = records('money_movements')[0];
      if (!original) throw new Error('Expected immutable historical Money fact');
      const fresh = {
        ...original,
        id: randomUUID(),
        operation_id: randomUUID(),
        reversal_of_id: null,
      };
      // Normal local posting stays protected after activation; even an explicit
      // attempt to use the replication view cannot reopen the staging authority.
      for (const [replication, message] of [
        [false, 'MONEY_MOVEMENT_PERIOD_NOT_OPEN'],
        [true, 'HISTORICAL_REPLICATION_REQUIRES_STAGING'],
      ] as const) {
        let rejection: unknown;
        try {
          insertBootstrapRecord(sqlite, 'money_movements', fresh, replication);
        } catch (error) {
          rejection = error;
        }
        expect(rejection).toMatchObject({ cause: { message } });
      }
      expect(() => sqlite.exec("update local_dataset_state set dataset_status='staging'")).toThrow(
        'BOOTSTRAP_STAGING_SEALED',
      );
      expect(() => sqlite.exec('delete from local_dataset_state')).toThrow(
        'BOOTSTRAP_DATASET_IDENTITY_IMMUTABLE',
      );
      expect(() =>
        sqlite.exec(`insert or replace into local_dataset_state
        (singleton_id,store_id,device_id,dataset_id,bootstrap_generation_id,snapshot_id,
         protocol_version,change_feed_version,dataset_status,started_at)
        select singleton_id,store_id,device_id,dataset_id,bootstrap_generation_id,snapshot_id,
          protocol_version,change_feed_version,'staging',started_at from local_dataset_state`),
      ).toThrow('BOOTSTRAP_DATASET_IDENTITY_IMMUTABLE');
      expect(() => sqlite.exec('update money_movements set amount_delta_minor=1')).toThrow();
      expect(() => sqlite.exec('delete from money_movements')).toThrow();
      expect(sqlite.prepare('select count(*) as count from money_movements').get()).toEqual({
        count: 6,
      });
      expect(sqlite.prepare('select last_safe_cursor from sync_state').get()).toEqual({
        last_safe_cursor: manifest.baseCursor,
      });
      expect(() => assertBootstrapCompatibility(manifest, 10300)).toThrow(
        'BOOTSTRAP_SCHEMA_UNSUPPORTED',
      );
      expect(() =>
        assertBootstrapCompatibility({
          ...manifest,
          sqliteSchemaVersion: 10500,
        } as unknown as BootstrapManifest),
      ).toThrow('BOOTSTRAP_SCHEMA_UNSUPPORTED');
      const legacy = createCurrentSqliteDatabase(join(sqliteRoot, 'legacy-10300.db'), 10300);
      try {
        expect(legacy.prepare('pragma user_version').get()).toEqual({ user_version: 10300 });
        expect(
          legacy
            .prepare(
              "select count(*) as count from sqlite_schema where name='bootstrap_money_history_v104'",
            )
            .get(),
        ).toEqual({ count: 0 });
      } finally {
        legacy.close();
      }
    } finally {
      sqlite.close();
    }
  });

  it('S5A2-04 preserves a coherent multi-page snapshot and every concurrent financial event through first pull', async () => {
    // Force 100+1 pagination; seeded masters are fixture setup, not the operation under test.
    for (let index = 0; index < 101; index++) {
      await db().admin.query<Record<string, unknown>>(
        `insert into ledger.customers
        (id,store_id,name,normalized_name,operation_id,device_id,phone,normalized_phone)
        values($1,$2,$3,$3,$4,$5,$6,$7)`,
        [
          randomUUID(),
          storeId,
          `s5a boundary ${index.toString()}`,
          randomUUID(),
          currentDeviceId,
          `0597${index.toString().padStart(6, '0')}`,
          `+970597${index.toString().padStart(6, '0')}`,
        ],
      );
    }
    const moneySql = `select id,account_id,amount_delta_minor::text as amount,accounting_period_id,
      transaction_group_id,reference_type,reference_id,reversal_of_id,device_id,operation_id
      from ledger.money_movements where store_id=$1 order by id`;
    const before = await db().admin.query<Record<string, unknown>>(moneySql, [storeId]);
    const operationId = randomUUID();
    if (!app) throw new Error('Application unavailable');
    const repository = app.get(BootstrapRepository);
    const original = repository.readDatasetPage.bind(repository);
    let committedInsideMaterialization = false;
    const boundaryHook = jest
      .spyOn(repository, 'readDatasetPage')
      .mockImplementation(async (...args) => {
        const rows = await original(...args);
        if (args[2].id === 'customers' && args[3] === 0 && !committedInsideMaterialization) {
          await request(server)
            .post('/v1/money-transfers')
            .set(auth())
            .send({
              operationId,
              sourceAccountId: accounts[0],
              destinationAccountId: accounts[1],
              amountMinor: '333',
              occurredAt: '2026-11-15T10:00:00Z',
            })
            .expect(201);
          committedInsideMaterialization = true;
        }
        return rows;
      });
    try {
      await snapshot();
    } finally {
      boundaryHook.mockRestore();
    }
    expect(committedInsideMaterialization).toBe(true);
    expect(manifest.datasets.find((dataset) => dataset.id === 'customers')).toMatchObject({
      recordCount: 101,
      pageCount: 2,
    });
    expect(new Set(records('customers').map((row) => row.id)).size).toBe(101);
    expect(
      records('money_movements')
        .map((row) => row.id)
        .sort(),
    ).toEqual(before.rows.map((row) => row.id).sort());
    expect(records('money_transfers').some((row) => row.operation_id === operationId)).toBe(false);
    expect(records('accounting_periods').some((row) => row.period_month === '11')).toBe(false);
    const after = await db().admin.query<Record<string, unknown>>(moneySql, [storeId]);
    expect(after.rows).toHaveLength(before.rows.length + 2);
    const concurrent = after.rows.filter((row) => row.transaction_group_id === operationId);
    expect(concurrent.map((row) => row.amount).sort()).toEqual(['-333', '333']);
    const base = app.get(SyncCursorService).decode(manifest.baseCursor).sequence;
    const expectedEvents = await db().admin.query<Record<string, unknown>>(
      `select store_sequence::text as sequence,
      event_id,entity_type,entity_key,entity_version::text as version,representation
      from sync.store_change_events_v1 where store_id=$1 and store_sequence>$2 order by store_sequence`,
      [storeId, base.toString()],
    );
    expect(expectedEvents.rows.length).toBeGreaterThan(2);
    const responses: ChangePullResponse[] = [];
    let cursor = manifest.baseCursor;
    do {
      const response = await request(server)
        .get('/v1/sync/pull')
        .query({ cursor, limit: 1 })
        .set(auth())
        .expect(200);
      const page = response.body as ChangePullResponse;
      responses.push(page);
      cursor = page.nextCursor;
      if (responses.length > 100) throw new Error('Unexpected unbounded fixture change stream');
    } while (responses.at(-1)?.hasMore);
    const changes = responses.flatMap((page) => page.changes);
    expect(
      changes.map((change) => ({
        sequence: change.sequence,
        event_id: change.eventId,
        entity_type: change.entityType,
        entity_key: change.entityKey,
        version: change.entityVersion,
        representation: change.representation,
      })),
    ).toEqual(expectedEvents.rows);
    expect(
      changes
        .filter((change) => change.entityType === 'money_movement')
        .map((change) => change.entityId)
        .sort(),
    ).toEqual(concurrent.map((row) => row.id).sort());
    const path = join(sqliteRoot, 'boundary.db');
    activateBootstrapInSqlite(path, manifest, pages);
    const sqlite = new DatabaseSync(path);
    try {
      expect(sqlite.prepare('select count(*) as count from money_movements').get()).toEqual({
        count: before.rows.length,
      });
      applyTransferPullBatch(sqlite, manifest, responses);
      const localSql = moneySql
        .replace('amount_delta_minor::text', 'cast(amount_delta_minor as text)')
        .replace('ledger.money_movements where store_id=$1', 'money_movements where store_id=?');
      expect(sqlite.prepare(localSql).all(storeId)).toEqual(after.rows);
      expect(
        sqlite
          .prepare('select server_event_id from sync_inbox_receipts order by server_event_id')
          .all(),
      ).toEqual(
        changes
          .map((change) => ({ server_event_id: change.eventId }))
          .sort((a, b) => a.server_event_id.localeCompare(b.server_event_id)),
      );
      expect(sqlite.prepare('select last_safe_cursor from sync_state').get()).toEqual({
        last_safe_cursor: cursor,
      });
      expect(app.get(SyncCursorService).decode(cursor).sequence.toString()).toBe(
        expectedEvents.rows.at(-1)?.sequence,
      );
      expect(sqlite.prepare('pragma foreign_key_check').all()).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it('S5A2-03 keeps split Expense settlement facts, projection, receipts and cursor atomic across crash/retry', async () => {
    const expenseId = randomUUID();
    await request(server)
      .post('/v1/expenses')
      .set(auth())
      .send({
        id: expenseId,
        operationId: randomUUID(),
        categoryId: null,
        description: 'Stage 5A catch-up',
        amountMinor: '300',
        occurredAt: '2026-11-15T10:00:00Z',
        dueAt: '2026-12-01T10:00:00Z',
        mode: 'DUE',
      })
      .expect(201);
    await snapshot();
    const paymentOperation = randomUUID();
    await request(server)
      .post(`/v1/expenses/${expenseId}/payments`)
      .set(auth())
      .send({
        operationId: paymentOperation,
        paymentSource: 'money_account',
        moneyAccountId: accounts[0],
        amountMinor: '100',
        occurredAt: '2026-11-16T10:00:00Z',
      })
      .expect(201);
    const responses: ChangePullResponse[] = [];
    let cursor = manifest.baseCursor;
    do {
      const response = await request(server)
        .get('/v1/sync/pull')
        .set(auth())
        .query({ cursor, limit: 1 })
        .expect(200);
      const page = response.body as ChangePullResponse;
      responses.push(page);
      cursor = page.nextCursor;
      if (responses.length > 100) throw new Error('Unbounded catch-up fixture');
    } while (responses.at(-1)?.hasMore);
    const changes = responses.flatMap((page) => page.changes);
    expect(changes.length).toBeGreaterThan(2);
    expect(changes.some((change) => change.entityType === 'money_movement')).toBe(true);
    expect(
      changes.some(
        (change) =>
          change.entityType === 'expense_payment' &&
          change.representation.status === 'posted' &&
          change.representation.amount_minor === '100',
      ),
    ).toBe(true);
    const path = join(sqliteRoot, 'crash-retry.db');
    activateBootstrapInSqlite(path, manifest, pages);
    const state = () => {
      const reader = new DatabaseSync(path);
      try {
        return {
          facts: reader
            .prepare(
              'select id,cast(amount_delta_minor as text) as amount from money_movements order by id',
            )
            .all(),
          expense: reader
            .prepare(
              'select expense_id as id,cast(paid_minor as text) as paid from v_expense_balances where expense_id=?',
            )
            .get(expenseId),
          payments: reader.prepare('select id,status from expense_payments order by id').all(),
          receipts: reader
            .prepare(
              'select server_event_id,payload_hash,application_status from sync_inbox_receipts order by server_event_id',
            )
            .all(),
          cursor: reader
            .prepare('select last_safe_cursor,cursor_application_status from sync_state')
            .get(),
        };
      } finally {
        reader.close();
      }
    };
    const baseline = state();
    expect(baseline.expense).toEqual({ id: expenseId, paid: '0' });
    // A: download is not acknowledgement; an incomplete batch cannot become visible.
    expect(state()).toEqual(baseline);
    const writer = new DatabaseSync(path);
    try {
      expect(() => applyTransferPullBatch(writer, manifest, responses.slice(0, 1))).toThrow(
        'REFERENCE_CATCHUP_INCOMPLETE',
      );
      expect(state()).toEqual(baseline);
      // B and C are inside one local transaction. A durable facts-only state is
      // unreachable: exceptions after inserts/before the cursor roll everything back.
      for (const point of ['during_apply', 'before_cursor'] as const) {
        expect(() => applyTransferPullBatch(writer, manifest, responses, point)).toThrow(
          'REFERENCE_SIMULATED_CRASH',
        );
        expect(state()).toEqual(baseline);
      }
      applyTransferPullBatch(writer, manifest, responses);
      const durable = state();
      expect(durable.expense).toEqual({ id: expenseId, paid: '100' });
      expect(durable.receipts).toHaveLength(changes.length);
      expect(durable.cursor).toEqual({
        last_safe_cursor: cursor,
        cursor_application_status: 'ready',
      });
      // D: a retry after durable completion cannot duplicate facts or receipts.
      applyTransferPullBatch(writer, manifest, responses);
      expect(state()).toEqual(durable);
      const facts = await db().admin.query<Record<string, unknown>>(
        `select id,amount_delta_minor::text as amount
        from ledger.money_movements where store_id=$1 order by id`,
        [storeId],
      );
      expect(durable.facts).toEqual(facts.rows);
      const payments = await db().admin.query<Record<string, unknown>>(
        `select id,status from ledger.expense_payments where store_id=$1 order by id`,
        [storeId],
      );
      expect(durable.payments).toEqual(payments.rows);
      expect(
        facts.rows
          .filter((row) => !baseline.facts.some((old) => old.id === row.id))
          .map((row) => row.amount),
      ).toEqual(['-100']);
      expect(
        writer
          .prepare(
            'select cast(due_minor as text) as due from v_expense_balances where expense_id=?',
          )
          .get(expenseId),
      ).toEqual({ due: '200' });
      const canonical = await db().admin.query<Record<string, unknown>>(
        `select expense_id as id,paid_minor::text as paid,
        due_minor::text as due from ledger.v_expense_balances where store_id=$1 and expense_id=$2`,
        [storeId, expenseId],
      );
      expect(canonical.rows).toEqual([{ id: expenseId, paid: '100', due: '200' }]);
      expect(writer.prepare('pragma foreign_key_check').all()).toEqual([]);
      for (const change of changes) {
        expect(
          durable.receipts.find((row) => row.server_event_id === change.eventId),
        ).toMatchObject({ application_status: 'applied' });
      }
    } finally {
      writer.close();
    }
  });

  it('S5A2-F04 incrementally applies cancellation history, rejects old contracts, and atomically rolls back failed publication', async () => {
    const id = randomUUID();
    const operationId = randomUUID();
    await request(server)
      .post('/v1/expenses')
      .set(auth())
      .send({
        id,
        operationId,
        categoryId: null,
        description: 'F04 cancellation control',
        amountMinor: '500',
        occurredAt: '2026-09-18T10:00:00Z',
        dueAt: '2026-12-01T10:00:00Z',
        mode: 'DUE',
      })
      .expect(201);
    await snapshot();
    const initialManifest = manifest;
    const path = join(sqliteRoot, 'f04-incremental.db');
    activateBootstrapInSqlite(path, manifest, pages);
    const correctionId = randomUUID();
    const command = {
      operationId: correctionId,
      occurredAt: '2026-11-22T10:00:00Z',
      reason: 'F04 cancel',
    };
    const counts = async () =>
      (
        await db().admin.query<Record<string, number> & { history: number; events: number }>(
          `select
      (select count(*)::int from ledger.expenses where store_id=$1) as expenses,
      (select count(*)::int from ledger.money_movements where store_id=$1) as money,
      (select count(*)::int from ledger.owner_ledger_entries where store_id=$1) as owner,
      (select count(*)::int from ledger.customer_ledger_entries where store_id=$1) as customer,
      (select count(*)::int from ledger.supplier_ledger_entries where store_id=$1) as supplier,
      (select count(*)::int from ledger.inventory_movements where store_id=$1) as inventory,
      (select count(*)::int from ledger.expense_payments where store_id=$1) as payments,
      (select count(*)::int from sync.expense_correction_history where store_id=$1) as history,
      (select count(*)::int from sync.store_change_events_v1 where store_id=$1) as events`,
          [storeId],
        )
      ).rows[0] as Record<string, number> & { history: number; events: number };
    const before = await counts();
    // Late failure after metadata AND its event were inserted must roll everything back.
    await db().admin.query<
      Record<string, unknown>
    >(`create function sync.s5a_fail_publication() returns trigger language plpgsql as
      'begin raise exception ''S5A_TEST_PUBLICATION_FAILURE''; end';
      create trigger zzz_s5a_fail_publication after insert on sync.expense_correction_history
      for each row execute function sync.s5a_fail_publication()`);
    try {
      await request(server)
        .post(`/v1/expenses/${operationId}/cancel`)
        .set(auth())
        .send(command)
        .expect(500);
      expect(await counts()).toEqual(before);
      expect(
        (
          await db().admin.query<Record<string, unknown>>(
            'select status from ledger.expenses where id=$1',
            [id],
          )
        ).rows[0]?.status,
      ).toBe('posted');
      expect(
        (
          await db().admin.query<Record<string, unknown>>(
            'select status from sync.processed_operations where store_id=$1 and operation_id=$2',
            [storeId, correctionId],
          )
        ).rows,
      ).toHaveLength(0);
      const noEvent = await request(server)
        .get('/v1/sync/pull')
        .set(auth())
        .query({ cursor: initialManifest.baseCursor })
        .expect(200);
      expect((noEvent.body as ChangePullResponse).changes).toEqual([]);
    } finally {
      await db().admin.query<Record<string, unknown>>(
        'drop trigger zzz_s5a_fail_publication on sync.expense_correction_history; drop function sync.s5a_fail_publication()',
      );
    }
    const success = await request(server)
      .post(`/v1/expenses/${operationId}/cancel`)
      .set(auth())
      .send(command)
      .expect(201);
    const after = await counts();
    expect(after).toMatchObject({ ...before, history: before.history + 1, events: after.events });
    expect(after.events).toBeGreaterThan(before.events);
    const replay = await request(server)
      .post(`/v1/expenses/${operationId}/cancel`)
      .set(auth())
      .send(command)
      .expect(201);
    expect(replay.body).toEqual(success.body);
    expect(await counts()).toEqual(after);
    const responses: ChangePullResponse[] = [];
    let cursor = initialManifest.baseCursor;
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await request(server)
        .get('/v1/sync/pull')
        .set(auth())
        .query({ cursor, limit: 1 })
        .expect(200);
      const page = response.body as ChangePullResponse;
      responses.push(page);
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }
    const changes = responses.flatMap((p) => p.changes);
    const history = changes.filter((c) => c.entityType === 'expense_correction_history');
    expect(history).toHaveLength(1);
    expect(history[0]?.representation).toMatchObject({
      id: correctionId,
      original_expense_id: id,
      action: 'expenses.cancel',
      replacement_expense_id: null,
      amount_delta_minor: '-500',
    });
    const sqlite = new DatabaseSync(path);
    try {
      expect(() =>
        sqlite
          .prepare("update expenses set status='cancelled',cancelled_at=? where id=?")
          .run(Date.now(), id),
      ).toThrow('INVALID_EXPENSE_STATUS_TRANSITION');
      expect(() =>
        sqlite
          .prepare(
            `insert into replicated_expense_cancellations_v105
        select store_id,id,?,updated_at,version+1 from expenses where id=?`,
          )
          .run(Date.now(), id),
      ).toThrow('EXPENSE_CANCELLATION_REPLICATION_HISTORY_REQUIRED');
      expect(() =>
        applyTransferPullBatch(sqlite, initialManifest, responses, 'before_cursor'),
      ).toThrow('REFERENCE_SIMULATED_CRASH');
      expect(
        sqlite
          .prepare('select count(*) as count from expense_correction_history where id=?')
          .get(correctionId),
      ).toEqual({ count: 0 });
      expect(sqlite.prepare('select last_safe_cursor from sync_state').get()).toEqual({
        last_safe_cursor: initialManifest.baseCursor,
      });
      applyTransferPullBatch(sqlite, initialManifest, responses);
      applyTransferPullBatch(sqlite, initialManifest, responses);
      expect(
        sqlite
          .prepare('select count(*) as count from expense_correction_history where id=?')
          .get(correctionId),
      ).toEqual({ count: 1 });
      expect(sqlite.prepare('select count(*) as count from sync_inbox_receipts').get()).toEqual({
        count: changes.length,
      });
      expect(sqlite.prepare('select last_safe_cursor from sync_state').get()).toEqual({
        last_safe_cursor: cursor,
      });
      expect(sqlite.prepare('pragma foreign_key_check').all()).toEqual([]);
      expect(
        sqlite.prepare('select count(*) as count from expense_cancellation_admissions_v105').get(),
      ).toEqual({ count: 0 });
      const monthly = sqlite.prepare(`select cast(coalesce(sum(amount),0) as text) as amount from (
        select amount_minor as amount from expenses where status in ('posted','cancelled')
          and strftime('%Y-%m',expense_at/1000,'unixepoch')=?
        union all select amount_delta_minor from expense_correction_history where substr(posting_date,1,7)=?)`);
      for (const month of ['09', '11']) {
        const report = await request(server)
          .get('/v1/reports/expenses')
          .set(auth())
          .query({ fromDate: `2026-${month}-01`, toDate: `2026-${month}-30` })
          .expect(200);
        expect(monthly.get(`2026-${month}`, `2026-${month}`)).toEqual({
          amount: (report.body as { totals: { filtered: { recognizedMinor: string } } }).totals
            .filtered.recognizedMinor,
        });
      }
      expect(() =>
        sqlite.exec('update expense_correction_history set amount_delta_minor=-1'),
      ).toThrow('EXPENSE_CORRECTION_HISTORY_IMMUTABLE');
      expect(() => sqlite.exec('delete from expense_correction_history')).toThrow(
        'EXPENSE_CORRECTION_HISTORY_IMMUTABLE',
      );
      expect(() =>
        sqlite.exec(
          'insert or replace into expense_correction_history select * from expense_correction_history',
        ),
      ).toThrow('EXPENSE_CORRECTION_HISTORY_IMMUTABLE');
    } finally {
      sqlite.close();
    }
    const oldBootstrap = await request(server)
      .post('/v1/sync/bootstrap')
      .set(auth())
      .send({ bootstrapVersion: 1, licenseId })
      .expect(410);
    expect((oldBootstrap.body as Record<string, unknown>).code).toBe('SYNC_REBOOTSTRAP_REQUIRED');
    const oldCursor = await request(server)
      .get('/v1/sync/pull')
      .set(auth())
      .query({ cursor: cursor.replace(/^sc4\./, 'sc2.') })
      .expect(410);
    expect((oldCursor.body as Record<string, unknown>).code).toBe('SYNC_REBOOTSTRAP_REQUIRED');
    expect(() => assertBootstrapCompatibility(initialManifest, 10400)).toThrow(
      'BOOTSTRAP_SCHEMA_UNSUPPORTED',
    );
    // The historical reference remains independently installable and has no new table.
    const legacy = createCurrentSqliteDatabase(join(sqliteRoot, 'f04-10400.db'), 10400);
    try {
      expect(legacy.prepare('pragma user_version').get()).toEqual({ user_version: 10400 });
      expect(
        legacy
          .prepare("select name from sqlite_schema where name='expense_correction_history'")
          .all(),
      ).toEqual([]);
    } finally {
      legacy.close();
    }
    // Runtime role sees only its current Store; no-context fails closed.
    const runtime = await db().runtime.connect();
    try {
      await runtime.query('begin');
      expect((await runtime.query('select id from sync.expense_correction_history')).rows).toEqual(
        [],
      );
      await runtime.query("select set_config('app.store_id',$1,true)", [foreignStoreId]);
      expect(
        (
          await runtime.query('select id from sync.expense_correction_history where id=$1', [
            correctionId,
          ])
        ).rows,
      ).toEqual([]);
      await runtime.query("select set_config('app.store_id',$1,true)", [storeId]);
      expect(
        (
          await runtime.query('select id from sync.expense_correction_history where id=$1', [
            correctionId,
          ])
        ).rows,
      ).toEqual([{ id: correctionId }]);
      await expect(
        runtime.query('delete from sync.expense_correction_history where id=$1', [correctionId]),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await runtime.query('rollback');
      runtime.release();
    }
  });

  it('S5A2-02 carries canonical cross-period Expense correction lineage and classifies Owner attribution', async () => {
    const report = async (month: '09' | '11') => {
      const response = await request(server)
        .get('/v1/reports/expenses')
        .set(auth())
        .query({ fromDate: `2026-${month}-01`, toDate: `2026-${month}-30` })
        .expect(200);
      return response.body as { totals: { filtered: { recognizedMinor: string } } };
    };
    const beforeP1 = await report('09');
    const beforeP2 = await report('11');
    const originalId = randomUUID();
    const originalOperation = randomUUID();
    await request(server)
      .post('/v1/expenses')
      .set(auth())
      .send({
        id: originalId,
        operationId: originalOperation,
        categoryId: null,
        description: 'Stage 5A Option B',
        amountMinor: '1000',
        occurredAt: '2026-09-15T10:00:00Z',
        dueAt: '2026-12-01T10:00:00Z',
        mode: 'DUE',
      })
      .expect(201);
    await request(server)
      .post('/v1/expenses')
      .set(auth())
      .send({
        id: randomUUID(),
        operationId: randomUUID(),
        categoryId: null,
        description: 'Stage 5A owner funding',
        amountMinor: '200',
        occurredAt: '2026-11-15T10:00:00Z',
        mode: 'OWNER_FUNDED',
      })
      .expect(201);
    await request(server)
      .post('/v1/owner-ledger/reimbursements')
      .set(auth())
      .send({
        operationId: randomUUID(),
        moneyAccountId: accounts[0],
        amountMinor: '100',
        occurredAt: '2026-11-16T10:00:00Z',
      })
      .expect(201);
    await snapshot();
    const preCorrectionCursor = manifest.baseCursor;
    const preCorrectionManifest = manifest;
    const incrementalPath = join(sqliteRoot, 'f04-edit-incremental.db');
    activateBootstrapInSqlite(incrementalPath, manifest, pages);
    const correctionId = randomUUID();
    const replacementId = randomUUID();
    const correction = await request(server)
      .post(`/v1/expenses/${originalOperation}/edit`)
      .set(auth())
      .send({
        operationId: correctionId,
        occurredAt: '2026-11-20T10:00:00Z',
        reason: 'Stage 5A correction history',
        replacement: {
          id: replacementId,
          categoryId: null,
          description: 'Stage 5A replacement',
          amountMinor: '300',
          occurredAt: '2026-11-21T10:00:00Z',
          dueAt: '2026-12-01T10:00:00Z',
          mode: 'DUE',
        },
      })
      .expect(201);
    const outcome = correction.body as ExpenseRecognitionCorrectionResponse;
    expect(outcome).toMatchObject({
      operationId: correctionId,
      target: { expenseId: originalId },
      reversal: { amountDeltaMinor: '-1000' },
      postingDate: '2026-11-20',
      replacement: { expense: { id: replacementId } },
    });
    const persisted = await db().admin.query<Record<string, unknown>>(
      `select response_body from sync.processed_operations
      where store_id=$1 and operation_id=$2 and status='applied'`,
      [storeId, correctionId],
    );
    expect(persisted.rows[0]?.response_body).toEqual(outcome);
    const afterP1 = await report('09');
    const afterP2 = await report('11');
    expect(
      BigInt(afterP1.totals.filtered.recognizedMinor) -
        BigInt(beforeP1.totals.filtered.recognizedMinor),
    ).toBe(1000n);
    expect(
      BigInt(afterP2.totals.filtered.recognizedMinor) -
        BigInt(beforeP2.totals.filtered.recognizedMinor),
    ).toBe(-500n);
    const incrementalResponses: ChangePullResponse[] = [];
    let incrementalCursor = preCorrectionCursor;
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await request(server)
        .get('/v1/sync/pull')
        .set(auth())
        .query({ cursor: incrementalCursor, limit: 1 })
        .expect(200);
      const page = response.body as ChangePullResponse;
      incrementalResponses.push(page);
      incrementalCursor = page.nextCursor;
      if (!page.hasMore) break;
    }
    const incremental = new DatabaseSync(incrementalPath);
    try {
      applyTransferPullBatch(incremental, preCorrectionManifest, incrementalResponses);
      applyTransferPullBatch(incremental, preCorrectionManifest, incrementalResponses);
      expect(
        incremental
          .prepare(
            'select original_expense_id,replacement_expense_id,cast(amount_delta_minor as text) as amount,posting_date from expense_correction_history where id=?',
          )
          .get(correctionId),
      ).toEqual({
        original_expense_id: originalId,
        replacement_expense_id: replacementId,
        amount: '-1000',
        posting_date: '2026-11-20',
      });
      expect(incremental.prepare('select status from expenses where id=?').get(originalId)).toEqual(
        { status: 'cancelled' },
      );
      expect(
        incremental
          .prepare('select accounting_period_id from expenses where id=?')
          .get(replacementId),
      ).toEqual({ accounting_period_id: outcome.replacement?.accountingPeriodId });
      expect(incremental.prepare('select last_safe_cursor from sync_state').get()).toEqual({
        last_safe_cursor: incrementalCursor,
      });
      expect(incremental.prepare('pragma foreign_key_check').all()).toEqual([]);
    } finally {
      incremental.close();
    }
    await snapshot();
    const response = await request(server)
      .get('/v1/sync/pull')
      .set(auth())
      .query({ cursor: preCorrectionCursor, limit: 100 })
      .expect(200);
    const pull = response.body as ChangePullResponse;
    expect(pull.hasMore).toBe(false);
    const base = app?.get(SyncCursorService).decode(preCorrectionCursor).sequence;
    const persistedEvents = await db().admin.query<Record<string, unknown>>(
      `select representation from sync.store_change_events_v1
      where store_id=$1 and store_sequence>$2 order by store_sequence`,
      [storeId, base?.toString()],
    );
    expect(pull.changes.map((change) => ({ representation: change.representation }))).toEqual(
      persistedEvents.rows,
    );
    const allocation = await db().admin.query<Record<string, unknown>>(
      `select id,funding_entry_id,reimbursement_entry_id,amount_minor::text as amount
      from ledger.owner_reimbursement_allocations where store_id=$1`,
      [storeId],
    );
    expect(allocation.rows).toHaveLength(1);
    expect(allocation.rows[0]?.amount).toBe('100');
    const path = join(sqliteRoot, 'accounting-history.db');
    activateBootstrapInSqlite(path, manifest, pages);
    const sqlite = new DatabaseSync(path);
    try {
      const ownerSql = `select id,cast(owner_liability_delta_minor as text) as liability,
        cast(equity_delta_minor as text) as equity,reference_type,reference_id,reversal_of_id
        from owner_ledger_entries order by id`;
      const ownerFacts = await db().admin.query<Record<string, unknown>>(
        ownerSql.replace(
          'from owner_ledger_entries',
          'from ledger.owner_ledger_entries where store_id=$1',
        ),
        [storeId],
      );
      expect(sqlite.prepare(ownerSql).all()).toEqual(ownerFacts.rows);
      expect(
        sqlite
          .prepare(
            `select cast(sum(owner_liability_delta_minor) as text) as liability,
        cast(sum(equity_delta_minor) as text) as equity from owner_ledger_entries`,
          )
          .get(),
      ).toEqual({ liability: '100', equity: '0' });
      expect(sqlite.prepare('pragma foreign_key_check').all()).toEqual([]);
      expect(sqlite.prepare('select last_safe_cursor from sync_state').get()).toEqual({
        last_safe_cursor: manifest.baseCursor,
      });
      expect(sqlite.prepare('select count(*) as count from sync_inbox_receipts').get()).toEqual({
        count: 0,
      });
      // Look across ALL actual representations, not a proposed field spelling.
      // A durable correction-target edge needs both stable identities; timestamp
      // proximity or an invented UUID derivation is not approved lineage.
      const linksOriginalToCorrection = (value: unknown) => {
        const encoded = JSON.stringify(value);
        return encoded.includes(originalId) && encoded.includes(correctionId);
      };
      const bootstrapLinks = [...pages.values()]
        .flatMap((page) => page.records)
        .filter(linksOriginalToCorrection);
      const pullLinks = pull.changes.filter(linksOriginalToCorrection);
      const localLinks = bootstrapBusinessDatasets
        .flatMap((dataset) => sqlite.prepare(`select * from "${dataset.id}"`).all())
        .filter(linksOriginalToCorrection);
      console.info(
        'S5A2-02 retained evidence',
        JSON.stringify({
          originalId,
          correctionId,
          replacementId,
          correctionPeriod: outcome.accountingPeriodId,
          postingDate: outcome.postingDate,
          p1RecognitionDelta: '1000',
          p2RecognitionDelta: '-500',
          bootstrapCorrectionEdges: bootstrapLinks.length,
          pullCorrectionEdges: pullLinks.length,
          sqliteCorrectionEdges: localLinks.length,
          ownerAllocationCount: allocation.rows.length,
          ownerLiability: '100',
          ownerEquity: '0',
          foreignKeyViolations: 0,
        }),
      );
      expect({
        bootstrapCorrectionEdges: bootstrapLinks.length > 0,
        pullCorrectionEdges: pullLinks.length > 0,
        sqliteCorrectionEdges: localLinks.length > 0,
      }).toEqual({
        bootstrapCorrectionEdges: true,
        pullCorrectionEdges: true,
        sqliteCorrectionEdges: true,
      });
      const history = records('expense_correction_history').find((row) => row.id === correctionId);
      const authoritative = await db().admin.query<Record<string, unknown>>(
        `select sync.sanitize_bootstrap_record_v1(to_jsonb(h)) as record
        from sync.expense_correction_history h where store_id=$1 and id=$2`,
        [storeId, correctionId],
      );
      expect(history).toEqual(authoritative.rows[0]?.record);
      expect(history).toMatchObject({
        id: correctionId,
        store_id: storeId,
        original_expense_id: originalId,
        replacement_expense_id: replacementId,
        action: 'expenses.edit',
        amount_delta_minor: '-1000',
        accounting_period_id: outcome.accountingPeriodId,
        business_date: outcome.businessDate,
        posting_date: outcome.postingDate,
        version: '1',
      });
      expect(
        pull.changes
          .filter((c) => c.entityType === 'expense_correction_history')
          .map((c) => c.representation),
      ).toEqual([history]);
      const local = sqlite.prepare('select * from expense_correction_history where id=?');
      local.setReadBigInts(true);
      expect(local.get(correctionId)).toEqual({
        ...history,
        occurred_at: BigInt(Date.parse(referenceText(history?.occurred_at))),
        amount_delta_minor: -1000n,
        version: 1n,
      });
      // Recognition includes cancelled roots exactly once; metadata supplies the
      // P2 counter-effect exactly once. Status cancellation is not a second reversal.
      for (const [month, canonical] of [
        ['09', afterP1],
        ['11', afterP2],
      ] as const) {
        const localTotal = sqlite
          .prepare(
            `select cast(coalesce(sum(amount),0) as text) as amount from (
          select amount_minor as amount from expenses where status in ('posted','cancelled')
            and strftime('%Y-%m',expense_at/1000,'unixepoch')=?
          union all select amount_delta_minor from expense_correction_history
            where substr(posting_date,1,7)=?)`,
          )
          .get(`2026-${month}`, `2026-${month}`);
        expect(localTotal).toEqual({ amount: canonical.totals.filtered.recognizedMinor });
      }
    } finally {
      sqlite.close();
    }
  });
  it('S5A2-06 compatibility rejects a pre-10600 sc3 continuation before delivering unsupported inventory', async () => {
    await snapshot();
    const position = required(app).get(SyncCursorService).decode(manifest.baseCursor);
    const signing = required(app).get(AppConfigService).authenticationTokens;
    // A real signed cursor in the exact format issued to the existing 10500
    // consumer. No schema identity exists in this historical cursor format.
    const unsigned = `sc3.${Buffer.from(signing.activeKeyId).toString('base64url')}.${position.storeId}.${position.recoveryGenerationId}.${position.sequence.toString()}`;
    const legacyCursor = `${unsigned}.${createHmac('sha256', Buffer.from(signing.activeSecret, 'base64url')).update(unsigned).digest('base64url')}`;
    const productId = randomUUID();
    const productUnitId = randomUUID();
    await request(server)
      .post('/v1/products')
      .set(auth())
      .send({
        id: productId,
        operationId: randomUUID(),
        name: 'S5A schema negotiation probe',
        measurementType: 'weight',
        trackInventory: true,
        initialBaseUnit: { id: productUnitId, unitName: 'kg', salePriceMinor: '1000' },
      })
      .expect(201);
    await request(server)
      .post('/v1/inventory/increase')
      .set(auth())
      .send({
        operationId: randomUUID(),
        productId,
        productUnitId,
        selectedQuantityMilli: '1001',
        occurredAt: '2026-11-23T10:00:00Z',
      })
      .expect(201);
    const response = await request(server)
      .get('/v1/sync/pull')
      .set(auth())
      .query({ cursor: legacyCursor, limit: 100 });
    const result = response.body as Partial<ChangePullResponse> & { code?: string };
    console.info(
      'S5A2-06 compatibility evidence',
      JSON.stringify({
        bootstrapSchema: manifest.sqliteSchemaVersion,
        legacyCursorFormat: 'sc3',
        requestedSchemaField: false,
        status: response.status,
        code: result.code ?? null,
        unknownInventoryDelivered:
          result.changes?.filter(
            (change) =>
              change.entityType === 'inventory_movement' &&
              change.representation.cost_status === 'unknown',
          ).length ?? 0,
        nextCursorIssued: typeof result.nextCursor === 'string',
      }),
    );
    expect(result.changes).toBeUndefined();
    expect(result.nextCursor).toBeUndefined();
    expect({ status: response.status, code: result.code }).toEqual({
      status: 410,
      code: 'SYNC_REBOOTSTRAP_REQUIRED',
    });
  });

  it('S5A2-06 sc4 fresh bootstrap binds schema and preserves signed continuation fences', async () => {
    const productId = randomUUID(),
      productUnitId = randomUUID();
    await request(server)
      .post('/v1/products')
      .set(auth())
      .send({
        id: productId,
        operationId: randomUUID(),
        name: 'S5A sc4 control',
        measurementType: 'weight',
        trackInventory: true,
        initialBaseUnit: { id: productUnitId, unitName: 'kg', salePriceMinor: '1000' },
      })
      .expect(201);
    await snapshot();
    const cursors = required(app).get(SyncCursorService);
    const initial = cursors.decode(manifest.baseCursor);
    expect(manifest.sqliteSchemaVersion).toBe(10600);
    expect(manifest.baseCursor.startsWith('sc4.')).toBe(true);
    expect(initial.sqliteSchemaVersion).toBe(manifest.sqliteSchemaVersion);
    const path = join(sqliteRoot, 'sc4-compatible.db');
    activateBootstrapInSqlite(path, manifest, pages);
    await request(server)
      .post('/v1/inventory/increase')
      .set(auth())
      .send({
        operationId: randomUUID(),
        productId,
        productUnitId,
        selectedQuantityMilli: '1001',
        occurredAt: '2026-11-23T10:00:00Z',
      })
      .expect(201);
    const pullPages: ChangePullResponse[] = [];
    let cursor = manifest.baseCursor;
    for (let i = 0; i < 100; i++) {
      const response = await request(server)
        .get('/v1/sync/pull')
        .set(auth())
        .query({ cursor, limit: 1 })
        .expect(200);
      const page = response.body as ChangePullResponse;
      const position = cursors.decode(page.nextCursor);
      expect(position).toMatchObject({
        storeId: initial.storeId,
        recoveryGenerationId: initial.recoveryGenerationId,
        sqliteSchemaVersion: 10600,
      });
      expect(position.sequence).toBeGreaterThan(initial.sequence);
      pullPages.push(page);
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }
    expect(pullPages.length).toBeGreaterThan(1);
    expect(
      pullPages
        .flatMap((p) => p.changes)
        .some(
          (c) =>
            c.entityType === 'inventory_movement' && c.representation.cost_status === 'unknown',
        ),
    ).toBe(true);
    const retry = await request(server)
      .get('/v1/sync/pull')
      .set(auth())
      .query({ cursor: manifest.baseCursor, limit: 1 })
      .expect(200);
    expect(retry.body).toEqual(pullPages[0]);
    const signing = required(app).get(AppConfigService).authenticationTokens;
    const signed = (store: string, generation: string, schema: number, sequence: bigint) => {
      const unsigned = [
        'sc4',
        Buffer.from(signing.activeKeyId).toString('base64url'),
        store,
        generation,
        schema,
        sequence,
      ].join('.');
      return (
        unsigned +
        '.' +
        createHmac('sha256', Buffer.from(signing.activeSecret, 'base64url'))
          .update(unsigned)
          .digest('base64url')
      );
    };
    for (const [bad, status] of [
      [signed(initial.storeId, initial.recoveryGenerationId, 10500, initial.sequence), 410],
      [manifest.baseCursor.replace('.10600.', '.10500.'), 400],
      [signed(randomUUID(), initial.recoveryGenerationId, 10600, initial.sequence), 400],
      [signed(initial.storeId, randomUUID(), 10600, initial.sequence), 410],
      [signed(initial.storeId, initial.recoveryGenerationId, 10600, 9223372036854775807n), 400],
    ] as const) {
      const response = await request(server)
        .get('/v1/sync/pull')
        .set(auth())
        .query({ cursor: bad })
        .expect(status);
      expect((response.body as Record<string, unknown>).changes).toBeUndefined();
      expect((response.body as Record<string, unknown>).nextCursor).toBeUndefined();
      if (status === 410)
        expect((response.body as Record<string, unknown>).code).toBe('SYNC_REBOOTSTRAP_REQUIRED');
    }
    const local = new DatabaseSync(path);
    try {
      expect(local.prepare('pragma user_version').get()).toEqual({ user_version: 10600 });
      expect(local.prepare('select last_safe_cursor from sync_state').get()).toEqual({
        last_safe_cursor: manifest.baseCursor,
      });
      expect(local.prepare('select count(*) as n from sync_inbox_receipts').get()).toEqual({
        n: 0,
      });
    } finally {
      local.close();
    }
  });

  it('S5A2-06 preserves large Money, inventory cost state and authoritative dates through bootstrap and pull', async () => {
    const magnitude = '9007199254740993';
    const largeOperation = randomUUID();
    await request(server)
      .post('/v1/money-transfers')
      .set(auth())
      .send({
        operationId: largeOperation,
        sourceAccountId: accounts[0],
        destinationAccountId: accounts[1],
        amountMinor: magnitude,
        occurredAt: '2026-11-23T10:00:00Z',
      })
      .expect(201);
    const products = [
      { id: randomUUID(), unit: randomUUID() },
      { id: randomUUID(), unit: randomUUID() },
      { id: randomUUID(), unit: randomUUID() },
    ];
    for (const [i, product] of products.entries())
      await request(server)
        .post('/v1/products')
        .set(auth())
        .send({
          id: product.id,
          operationId: randomUUID(),
          name: `S5A cost ${i.toString()}`,
          measurementType: 'weight',
          trackInventory: true,
          initialBaseUnit: { id: product.unit, unitName: 'kg', salePriceMinor: '1000' },
        })
        .expect(201);
    await snapshot();
    const initialManifest = manifest;
    const initialPath = join(sqliteRoot, 'precision-initial.db');
    activateBootstrapInSqlite(initialPath, manifest, pages);
    const moneyFacts = (
      await db().admin.query<Record<string, unknown>>(
        `select id,amount_delta_minor::text as amount from ledger.money_movements
      where store_id=$1 and abs(amount_delta_minor)=$2::bigint order by id`,
        [storeId, magnitude],
      )
    ).rows;
    expect(moneyFacts).toHaveLength(2);
    const initial = new DatabaseSync(initialPath);
    try {
      expect(
        initial
          .prepare(
            'select id,cast(amount_delta_minor as text) as amount from money_movements where abs(amount_delta_minor)=? order by id',
          )
          .all(BigInt(magnitude)),
      ).toEqual(moneyFacts);
      expect(
        records('money_movements')
          .filter((row) => referenceText(row.amount_delta_minor).replace('-', '') === magnitude)
          .map((row) => ({ id: row.id, amount: row.amount_delta_minor }))
          .sort((a, b) => referenceText(a.id).localeCompare(referenceText(b.id))),
      ).toEqual(moneyFacts);
    } finally {
      initial.close();
    }
    for (const [i, product] of products.entries())
      await request(server)
        .post('/v1/inventory/increase')
        .set(auth())
        .send({
          operationId: randomUUID(),
          productId: product.id,
          productUnitId: product.unit,
          selectedQuantityMilli: '1001',
          occurredAt: '2026-11-23T22:30:00Z',
          ...(i === 0
            ? { totalPurchaseCostMinor: '0' }
            : i === 2
              ? { totalPurchaseCostMinor: '1001' }
              : {}),
        })
        .expect(201);
    const secondOperation = randomUUID();
    await request(server)
      .post('/v1/inventory/increase')
      .set(auth())
      .send({
        operationId: secondOperation,
        productId: required(products[2]).id,
        productUnitId: required(products[2]).unit,
        selectedQuantityMilli: '1001',
        totalPurchaseCostMinor: '2002',
        occurredAt: '2026-11-24T10:00:00Z',
      })
      .expect(201);
    await request(server)
      .post('/v1/inventory/corrections')
      .set(auth())
      .send({
        operationId: randomUUID(),
        targetOperationId: secondOperation,
        correctionType: 'REVERSAL',
        occurredAt: '2026-11-24T11:00:00Z',
      })
      .expect(201);
    await snapshot();
    const stock = (
      await db().admin.query<Record<string, unknown>>(
        `select product_id,cost_state,quantity_milli::text as quantity,
      inventory_value_minor::text as value from ledger.stock_balances where store_id=$1 and product_id=any($2::uuid[]) order by product_id`,
        [storeId, products.map((p) => p.id)],
      )
    ).rows;
    expect(stock).toHaveLength(3);
    expect(stock.map((row) => row.cost_state).sort()).toEqual(['known', 'known', 'unknown']);
    expect(
      stock.every(
        (row) =>
          row.quantity === '1001' &&
          row.value === (row.product_id === required(products[2]).id ? '1001' : '0'),
      ),
    ).toBe(true);
    const movements = (
      await db().admin.query<{ record: BootstrapRecord }>(
        `select sync.sanitize_bootstrap_record_v1(to_jsonb(m)) as record
      from ledger.inventory_movements m where store_id=$1 order by id`,
        [storeId],
      )
    ).rows.map((row) => row.record);
    expect(
      records('inventory_movements').sort((a, b) =>
        referenceText(a.id).localeCompare(referenceText(b.id)),
      ),
    ).toEqual(movements);
    const responses: ChangePullResponse[] = [];
    let cursor = initialManifest.baseCursor;
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await request(server)
        .get('/v1/sync/pull')
        .set(auth())
        .query({ cursor, limit: 1 })
        .expect(200);
      const page = response.body as ChangePullResponse;
      responses.push(page);
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }
    expect(
      responses
        .flatMap((page) => page.changes)
        .filter((c) => c.entityType === 'inventory_movement')
        .map((c) => c.representation)
        .sort((a, b) => referenceText(a.id).localeCompare(referenceText(b.id))),
    ).toEqual(
      movements.filter((m: BootstrapRecord) => products.some((p) => p.id === m.product_id)),
    );
    const errors: string[] = [];
    const errorChain = (error: unknown): string =>
      error instanceof Error
        ? `${error.message}${error.cause ? ':' + errorChain(error.cause) : ''}`
        : String(error);
    try {
      activateBootstrapInSqlite(join(sqliteRoot, 'precision-complete.db'), manifest, pages);
    } catch (error) {
      errors.push(`bootstrap:${errorChain(error)}`);
    }
    const replica = new DatabaseSync(initialPath);
    const omitted: Record<string, string[]> = {};
    try {
      for (const dataset of manifest.datasets) {
        const columns = new Set(
          replica
            .prepare('select name from pragma_table_info(?)')
            .all(dataset.id)
            .map((row) => referenceText(row.name)),
        );
        const missing = [
          ...new Set(
            records(dataset.id).flatMap((row) =>
              Object.keys(row).filter((field) => !columns.has(field)),
            ),
          ),
        ].sort();
        if (missing.length) omitted[dataset.id] = missing;
      }
      const durable = () => ({
        stock: replica.prepare('select * from stock_balances order by product_id').all(),
        movements: replica.prepare('select * from inventory_movements order by id').all(),
        receipts: replica.prepare('select * from sync_inbox_receipts order by id').all(),
        cursor: replica.prepare('select last_safe_cursor from sync_state').get(),
      });
      const before = durable();
      for (const fault of ['during_apply', 'before_cursor'] as const) {
        expect(() => applyTransferPullBatch(replica, initialManifest, responses, fault)).toThrow(
          'REFERENCE_SIMULATED_CRASH',
        );
        expect(durable()).toEqual(before);
      }
      try {
        applyTransferPullBatch(replica, initialManifest, responses);
      } catch (error) {
        errors.push(`pull:${errorChain(error)}`);
      }
      console.info(
        'S5A2-06 retained evidence',
        JSON.stringify({
          money: moneyFacts,
          stock,
          omitted,
          errors,
          localStock: replica.prepare('select * from stock_balances').all(),
          cursor: replica.prepare('select last_safe_cursor from sync_state').get(),
          receipts: replica.prepare('select count(*) as count from sync_inbox_receipts').get(),
          foreignKeys: replica.prepare('pragma foreign_key_check').all(),
        }),
      );
      expect(errors).toEqual([]);
      const complete = new DatabaseSync(join(sqliteRoot, 'precision-complete.db'));
      try {
        for (const dataset of [
          'inventory_movements',
          'stock_balances',
          'manual_inventory_entries',
        ]) {
          const columns = replica
            .prepare('select name,type from pragma_table_info(?)')
            .all(dataset);
          const normalize = (record: BootstrapRecord) =>
            Object.fromEntries<unknown>(
              columns.map((col) => {
                const value = record[referenceText(col.name)];
                return [
                  referenceText(col.name),
                  value === null
                    ? null
                    : col.type === 'INTEGER'
                      ? typeof value === 'boolean'
                        ? value
                          ? 1n
                          : 0n
                        : BigInt(
                            /^[-]?[0-9]+$/.test(referenceText(value))
                              ? referenceText(value)
                              : Date.parse(referenceText(value)),
                          )
                      : value,
                ];
              }),
            );
          const order = dataset === 'stock_balances' ? 'product_id' : 'id';
          const expected = records(dataset)
            .map(normalize)
            .sort((a, b) => referenceText(a[order]).localeCompare(referenceText(b[order])));
          for (const database of [replica, complete]) {
            const stmt = database.prepare('select * from ' + dataset + ' order by ' + order);
            stmt.setReadBigInts(true);
            expect(stmt.all()).toEqual(expected);
            expect(database.prepare('pragma foreign_key_check').all()).toEqual([]);
            expect(
              database
                .prepare('select count(*) as n from inventory_replication_admissions_v106')
                .get(),
            ).toEqual({ n: 0 });
          }
        }
      } finally {
        complete.close();
      }
      expect(
        movements.filter(
          (m: BootstrapRecord) =>
            products.some((p) => p.id === m.product_id) && m.reversal_of_id !== null,
        ),
      ).toHaveLength(1);
      const localCost = replica.prepare(
        "select case when cost_state='known' then inventory_value_minor else null end as cost from stock_balances where product_id=?",
      );
      expect(localCost.get(required(products[0]).id)).toEqual({ cost: 0 });
      expect(localCost.get(required(products[1]).id)).toEqual({ cost: null });
      expect(localCost.get(required(products[2]).id)).toEqual({ cost: 1001 });
      const allChanges = responses.flatMap((p) => p.changes);
      for (const change of allChanges.filter((c) => c.entityType === 'inventory_movement')) {
        const projection = allChanges.find(
          (c) =>
            c.entityType === 'stock_balance' &&
            c.representation.last_movement_id === change.entityId,
        );
        expect(projection).toBeDefined();
        expect(BigInt(required(projection).sequence)).toBeLessThan(BigInt(change.sequence));
      }
      const applied = durable();
      applyTransferPullBatch(replica, initialManifest, responses);
      expect(durable()).toEqual(applied);
      expect(replica.prepare('select last_safe_cursor from sync_state').get()).toEqual({
        last_safe_cursor: required(responses.at(-1)).nextCursor,
      });
      expect(
        replica
          .prepare(
            "select count(*) as n from sync_inbox_receipts where application_status='applied'",
          )
          .get(),
      ).toEqual({ n: allChanges.length });
      const fact = required(
        movements.find((m: BootstrapRecord) => m.product_id === required(products[0]).id),
      );
      expect(fact.business_date).toBe('2026-11-24');
      expect(fact.posting_date).toBe('2026-11-24');
      const newFact = { ...fact, id: randomUUID(), operation_id: randomUUID() };
      for (const [replication, reason] of [
        [true, 'INVENTORY_REPLICATION_CONTEXT_REQUIRED'],
        [false, 'INVENTORY_QUANTITY_BEFORE_MISMATCH'],
      ] as const) {
        let rejection = '';
        try {
          insertBootstrapRecord(replica, 'inventory_movements', newFact, replication);
        } catch (error) {
          rejection = errorChain(error);
        }
        expect(rejection).toContain(reason);
      }
      expect(() =>
        replica
          .prepare('update inventory_movements set reason=? where id=?')
          .run('changed', referenceText(fact.id)),
      ).toThrow('INVENTORY_MOVEMENTS_ARE_IMMUTABLE');
      expect(() =>
        replica.prepare('delete from inventory_movements where id=?').run(referenceText(fact.id)),
      ).toThrow('INVENTORY_MOVEMENTS_CANNOT_BE_DELETED');
      expect(durable()).toEqual(applied);
      expect({
        errors,
        missingStockCost: omitted.stock_balances?.filter((x) => x === 'cost_state') ?? [],
        missingMovementAuthority: omitted.inventory_movements ?? [],
      }).toEqual({ errors: [], missingStockCost: [], missingMovementAuthority: [] });
    } finally {
      replica.close();
    }
  });

  it('S5A2-05 preserves archive and restore in replicas with no reachable shared hard-delete workflow', async () => {
    const productId = randomUUID(),
      unitId = randomUUID();
    await request(server)
      .post('/v1/products')
      .set(auth())
      .send({
        id: productId,
        operationId: randomUUID(),
        name: 'S5A lifecycle',
        measurementType: 'count',
        trackInventory: true,
        initialBaseUnit: { id: unitId, unitName: 'piece', salePriceMinor: '100' },
      })
      .expect(201);
    await snapshot();
    const initialManifest = manifest;
    const path = join(sqliteRoot, 'lifecycle.db');
    activateBootstrapInSqlite(path, manifest, pages);
    // Source reachability: no shared hard-delete controller or registry action;
    // draft children are private to atomic posting, not an exposed draft editor.
    await request(server)
      .delete('/v1/products/' + productId)
      .set(auth())
      .expect(404);
    await request(server)
      .delete('/v1/sales/' + randomUUID() + '/items/' + randomUUID())
      .set(auth())
      .expect(404);
    const empty = await request(server)
      .get('/v1/sync/pull')
      .set(auth())
      .query({ cursor: initialManifest.baseCursor })
      .expect(200);
    expect((empty.body as Record<string, unknown>).changes).toEqual([]);
    const runtime = await db().runtime.connect();
    try {
      await runtime.query('begin');
      await runtime.query(
        "select set_config('app.store_id',$1,true),set_config('app.user_id',$2,true),set_config('app.device_id',$3,true),set_config('app.request_id',$4,true)",
        [storeId, userId, currentDeviceId, randomUUID()],
      );
      // Extra DB guard control; this is not claimed to be a production API route.
      await expect(
        runtime.query('delete from ledger.products where store_id=$1 and id=$2', [
          storeId,
          productId,
        ]),
      ).rejects.toThrow();
    } finally {
      await runtime.query('rollback');
      runtime.release();
    }
    const sqlite = new DatabaseSync(path);
    let cursor = initialManifest.baseCursor;
    try {
      for (const [action, status, version] of [
        ['archive', 'archived', '1'],
        ['restore', 'active', '2'],
      ] as const) {
        await request(server)
          .post('/v1/products/' + productId + '/' + action)
          .set(auth())
          .send({ operationId: randomUUID(), expectedVersion: version })
          .expect(200);
        const responses: ChangePullResponse[] = [];
        for (let i = 0; i < 20; i++) {
          const response = await request(server)
            .get('/v1/sync/pull')
            .set(auth())
            .query({ cursor, limit: 1 })
            .expect(200);
          const page = response.body as ChangePullResponse;
          responses.push(page);
          cursor = page.nextCursor;
          if (!page.hasMore) break;
        }
        const update = responses
          .flatMap((p) => p.changes)
          .find((c) => c.entityType === 'product' && c.entityKey === productId);
        expect(update).toBeDefined();
        expect(required(update).action).toBe(action);
        expect(required(update).representation.status).toBe(status);
        applyTransferPullBatch(sqlite, initialManifest, responses);
        expect(
          sqlite.prepare('select id,status,version from products where id=?').get(productId),
        ).toEqual({ id: productId, status, version: Number(version) + 1 });
        expect(
          (
            await db().admin.query<Record<string, unknown>>(
              'select status,version::text from ledger.products where store_id=$1 and id=$2',
              [storeId, productId],
            )
          ).rows,
        ).toEqual([{ status, version: referenceText(Number(version) + 1) }]);
        await request(server)
          .get('/v1/products/' + productId)
          .set(auth())
          .expect(200);
        if (action === 'archive') {
          await request(server)
            .post('/v1/inventory/increase')
            .set(auth())
            .send({
              operationId: randomUUID(),
              productId,
              productUnitId: unitId,
              selectedQuantityMilli: '1000',
              occurredAt: '2026-11-24T10:00:00Z',
            })
            .expect(409);
        }
      }
      expect(sqlite.prepare('pragma foreign_key_check').all()).toEqual([]);
      expect(sqlite.prepare('select last_safe_cursor from sync_state').get()).toEqual({
        last_safe_cursor: cursor,
      });
      await snapshot();
      expect(records('products').find((p) => p.id === productId)).toMatchObject({
        id: productId,
        status: 'active',
        version: '3',
      });
    } finally {
      sqlite.close();
    }
  });

  it('S5A2-07 never activates interrupted or corrupt staging and fences expired artifacts and revoked access', async () => {
    const started = await request(server)
      .post('/v1/sync/bootstrap')
      .set(auth())
      .send({ bootstrapVersion: 2, licenseId })
      .expect(200);
    const frozen = started.body as BootstrapManifest;
    const url = (dataset: string, page: number) =>
      '/v1/sync/bootstrap/' +
      frozen.sessionId +
      '/datasets/' +
      dataset +
      '/pages/' +
      page.toString();
    const first = await request(server).get(url('stores', 1)).set(auth()).expect(200);
    const download = new Map<string, BootstrapPage>([
      [bootstrapPageKey('stores', 1), first.body as BootstrapPage],
    ]);
    const partialPath = join(sqliteRoot, 'interrupted.db');
    expect(() => activateBootstrapInSqlite(partialPath, frozen, download)).toThrow(
      'BOOTSTRAP_PAGE_MISSING',
    );
    const inactive = (path: string) => {
      const sqlite = new DatabaseSync(path);
      try {
        expect(sqlite.prepare('select count(*) as n from local_dataset_state').get()).toEqual({
          n: 0,
        });
        expect(sqlite.prepare('select count(*) as n from sync_state').get()).toEqual({ n: 0 });
        expect(sqlite.prepare('select count(*) as n from stores').get()).toEqual({ n: 0 });
      } finally {
        sqlite.close();
      }
    };
    inactive(partialPath);
    const retry = await request(server).get(url('stores', 1)).set(auth()).expect(200);
    expect(retry.body).toEqual(first.body);
    for (const dataset of frozen.datasets)
      for (let page = 1; page <= dataset.pageCount; page++) {
        const response = await request(server).get(url(dataset.id, page)).set(auth()).expect(200);
        download.set(bootstrapPageKey(dataset.id, page), response.body as BootstrapPage);
      }
    const corrupt = new Map(download);
    const bad = structuredClone(first.body) as BootstrapPage;
    required(bad.records[0]).name = 'corrupt';
    corrupt.set(bootstrapPageKey('stores', 1), bad);
    const corruptPath = join(sqliteRoot, 'interrupted-corrupt.db');
    expect(() => activateBootstrapInSqlite(corruptPath, frozen, corrupt)).toThrow(
      'BOOTSTRAP_PAGE_CHECKSUM_MISMATCH',
    );
    inactive(corruptPath);
    const activePath = join(sqliteRoot, 'interrupted-complete.db');
    activateBootstrapInSqlite(activePath, frozen, download);
    const active = new DatabaseSync(activePath);
    try {
      expect(active.prepare('select dataset_status from local_dataset_state').get()).toEqual({
        dataset_status: 'active',
      });
      expect(active.prepare('select last_safe_cursor from sync_state').get()).toEqual({
        last_safe_cursor: frozen.baseCursor,
      });
      expect(active.prepare('pragma foreign_key_check').all()).toEqual([]);
    } finally {
      active.close();
    }
    // Controlled corruption/loss of one owned test artifact, not source data.
    const pagePath = join(artifactRoot, frozen.sessionId, 'stores.00000001.json');
    const originalPage = await readFile(pagePath, 'utf8');
    try {
      await writeFile(pagePath, JSON.stringify(bad));
      const corruptResponse = await request(server).get(url('stores', 1)).set(auth()).expect(410);
      expect((corruptResponse.body as Record<string, unknown>).code).toBe(
        'BOOTSTRAP_RESTART_REQUIRED',
      );
      await unlink(pagePath);
      const missing = await request(server).get(url('stores', 1)).set(auth()).expect(404);
      expect((missing.body as Record<string, unknown>).code).toBe('BOOTSTRAP_PAGE_NOT_FOUND');
    } finally {
      await writeFile(pagePath, originalPage);
    }
    const manifestPath = join(artifactRoot, frozen.sessionId, 'manifest.json');
    const originalManifest = await readFile(manifestPath, 'utf8');
    try {
      const { manifestChecksum: ignored, ...core } = frozen;
      void ignored;
      const expired = { ...core, expiresAt: new Date(Date.now() - 1000).toISOString() };
      await writeFile(
        manifestPath,
        JSON.stringify({
          ...expired,
          manifestChecksum: bootstrapChecksum(expired as unknown as BootstrapJsonValue),
        }),
      );
      const expiredResponse = await request(server).get(url('stores', 1)).set(auth()).expect(410);
      expect((expiredResponse.body as Record<string, unknown>).code).toBe(
        'BOOTSTRAP_RESTART_REQUIRED',
      );
    } finally {
      await writeFile(manifestPath, originalManifest);
    }
    // Established membership authorization; no new license/recovery policy.
    await db().admin.query<Record<string, unknown>>(
      "update platform.store_memberships set status='removed' where store_id=$1 and user_id=$2",
      [storeId, userId],
    );
    try {
      const denied = await request(server).get(url('stores', 1)).set(auth()).expect(401);
      expect((denied.body as Record<string, unknown>).code).toBe('AUTHENTICATION_REQUIRED');
      expect((denied.body as Record<string, unknown>).records).toBeUndefined();
      inactive(partialPath);
    } finally {
      await db().admin.query<Record<string, unknown>>(
        "update platform.store_memberships set status='active' where store_id=$1 and user_id=$2",
        [storeId, userId],
      );
    }
    expect((await request(server).get(url('stores', 1)).set(auth()).expect(200)).body).toEqual(
      first.body,
    );
  });
});
