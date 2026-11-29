import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';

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
import { OwnerLedgerPostingRepository } from '../src/owner-ledger/owner-ledger-posting.repository';
import {
  deriveMoneyFactId,
  deriveMoneyFactOperationId,
} from '../src/money-movements/money-movement-identity';
import { deriveAccountingPeriodId } from '../src/accounting-periods/accounting-period-identity';
import { ExpenseRecognitionRepository } from '../src/expenses/expense-recognition.repository';
import type { OwnerLedgerMutationResponse } from '../src/owner-ledger/owner-ledger.types';
import type { AccountingCorrectionMutationResponse } from '../src/accounting-corrections/accounting-correction.types';
import { MoneyMovementPostingRepository } from '../src/money-movements/money-movement-posting.repository';
import { ExpenseCorrectionRepository } from '../src/expenses/expense-correction.repository';
import type {
  ExpensePaymentCorrectionResponse,
  ExpenseRecognitionCorrectionResponse,
} from '../src/expenses/expense-correction.types';
import type { ExpensePaymentPostingResponse } from '../src/expenses/expense-payment.types';
import type { ExpenseRecognitionResponse } from '../src/expenses/expense-recognition.types';
import { applyMigration, verifyMigrationSession } from '../scripts/migrate';
import {
  createInventoryTestDatabase,
  type InventoryTestDatabase,
  upgradeInventoryTestDatabaseToCurrent,
} from './inventory-postgresql-fixture';
import {
  createTestPool,
  provisionActiveTestEntitlements,
  readLocalPostgresTestEnvironment,
} from './postgresql-test-environment';

const migrationFilename = '0015_sale_customer_credit_tender.sql';
const recognitionAt = '2026-09-15T10:00:00Z';
const correctionAt = '2026-10-20T10:00:00Z';

interface Identity {
  storeId: string;
  userId: string;
  deviceId: string;
  email: string;
  token: string;
}

interface Recognized {
  operationId: string;
  requestBody: Record<string, unknown>;
  response: ExpenseRecognitionResponse;
}

const ownerA: Identity = {
  storeId: randomUUID(),
  userId: randomUUID(),
  deviceId: randomUUID(),
  email: `s164-owner-a-${randomUUID()}@example.test`,
  token: '',
};
const ownerB: Identity = {
  storeId: randomUUID(),
  userId: randomUUID(),
  deviceId: randomUUID(),
  email: `s164-owner-b-${randomUUID()}@example.test`,
  token: '',
};
const categoryId = randomUUID();
const accountIds = {
  cash: randomUUID(),
  bank: randomUUID(),
  archived: randomUUID(),
  foreign: randomUUID(),
} as const;

describe('S16.4 immutable Expense corrections on isolated PostgreSQL', () => {
  jest.setTimeout(120_000);

  let database: InventoryTestDatabase | undefined;
  let runtimePool: Pool | undefined;
  let authPool: Pool | undefined;
  let app: NestExpressApplication | undefined;
  let server: Server;

  function db(): InventoryTestDatabase {
    if (!database) throw new Error('S16.4 isolated database is unavailable.');
    return database;
  }

  function required<T>(value: T | null | undefined): T {
    if (value === null || value === undefined) throw new Error('Required test fact is missing.');
    return value;
  }

  function auth(identity = ownerA): { authorization: string } {
    return { authorization: `Bearer ${identity.token}` };
  }

  async function recognize(
    mode: 'DUE' | 'MONEY_PAID' | 'OWNER_FUNDED',
    input: {
      amountMinor?: string;
      category?: string | null;
      accountId?: string;
      at?: string;
      identity?: Identity;
    } = {},
  ): Promise<Recognized> {
    const operationId = randomUUID();
    const body: Record<string, unknown> = {
      id: randomUUID(),
      operationId,
      categoryId: input.category === undefined ? categoryId : input.category,
      description: `S16.4 ${mode} Expense`,
      amountMinor: input.amountMinor ?? '500',
      occurredAt: input.at ?? recognitionAt,
      mode,
      notes: 'S16.4 fixture',
    };
    if (mode === 'DUE') body.dueAt = '2026-12-01T10:00:00Z';
    if (mode === 'MONEY_PAID') body.moneyAccountId = input.accountId ?? accountIds.cash;
    const result = await request(server)
      .post('/v1/expenses')
      .set(auth(input.identity))
      .send(body)
      .expect(201);
    return { operationId, requestBody: body, response: result.body as ExpenseRecognitionResponse };
  }

  async function pay(
    expenseId: string,
    input: {
      operationId?: string;
      amountMinor?: string;
      source?: 'money_account' | 'owner_pocket';
      accountId?: string;
      identity?: Identity;
    } = {},
  ): Promise<{ operationId: string; response: ExpensePaymentPostingResponse }> {
    const operationId = input.operationId ?? randomUUID();
    const source = input.source ?? 'money_account';
    const body: Record<string, unknown> = {
      operationId,
      paymentSource: source,
      amountMinor: input.amountMinor ?? '200',
      occurredAt: correctionAt,
      notes: 'S16.4 payment fixture',
    };
    if (source === 'money_account') body.moneyAccountId = input.accountId ?? accountIds.cash;
    const result = await request(server)
      .post(`/v1/expenses/${expenseId}/payments`)
      .set(auth(input.identity))
      .send(body)
      .expect(201);
    return { operationId, response: result.body as ExpensePaymentPostingResponse };
  }

  function cancelExpense(targetOperationId: string, operationId = randomUUID(), identity = ownerA) {
    return request(server)
      .post(`/v1/expenses/${targetOperationId}/cancel`)
      .set(auth(identity))
      .send({ operationId, occurredAt: correctionAt, reason: 'Incorrect Expense' });
  }

  function editExpense(
    targetOperationId: string,
    replacement: Record<string, unknown>,
    operationId = randomUUID(),
  ) {
    return request(server).post(`/v1/expenses/${targetOperationId}/edit`).set(auth()).send({
      operationId,
      occurredAt: correctionAt,
      reason: 'Replace incorrect Expense',
      replacement,
    });
  }

  function cancelPayment(targetOperationId: string, operationId = randomUUID(), identity = ownerA) {
    return request(server)
      .post(`/v1/expense-payments/${targetOperationId}/cancel`)
      .set(auth(identity))
      .send({ operationId, occurredAt: correctionAt, reason: 'Incorrect Payment' });
  }

  function editPayment(
    targetOperationId: string,
    expenseId: string,
    input: {
      amountMinor: string;
      source?: 'money_account' | 'owner_pocket';
      accountId?: string;
      operationId?: string;
    },
  ) {
    const source = input.source ?? 'money_account';
    return request(server)
      .post(`/v1/expense-payments/${targetOperationId}/edit`)
      .set(auth())
      .send({
        operationId: input.operationId ?? randomUUID(),
        occurredAt: correctionAt,
        reason: 'Replace incorrect Payment',
        replacement: {
          expenseId,
          paymentSource: source,
          ...(source === 'money_account'
            ? { moneyAccountId: input.accountId ?? accountIds.bank }
            : {}),
          amountMinor: input.amountMinor,
          occurredAt: '2026-10-21T10:00:00Z',
          notes: 'Corrected Payment',
        },
      });
  }

  function dueReplacement(
    amountMinor: string,
    input: {
      mode?: 'DUE' | 'MONEY_PAID' | 'OWNER_FUNDED';
      category?: string;
      accountId?: string;
    } = {},
  ): Record<string, unknown> {
    const mode = input.mode ?? 'DUE';
    return {
      id: randomUUID(),
      categoryId: input.category ?? categoryId,
      description: 'Corrected Expense',
      amountMinor,
      occurredAt: '2026-10-21T10:00:00Z',
      ...(mode === 'DUE' ? { dueAt: '2026-12-15T10:00:00Z' } : {}),
      mode,
      ...(mode === 'MONEY_PAID' ? { moneyAccountId: input.accountId ?? accountIds.bank } : {}),
      notes: 'Corrected recognition',
    };
  }

  async function balance(accountId: string): Promise<string> {
    const result = await db().admin.query<{ value: string }>(
      `select coalesce(sum(amount_delta_minor),0)::text as value
       from ledger.money_movements where store_id=$1 and account_id=$2`,
      [ownerA.storeId, accountId],
    );
    return result.rows[0]?.value ?? 'missing';
  }

  async function ownerLiability(): Promise<string> {
    const result = await db().admin.query<{ value: string }>(
      `select coalesce(sum(owner_liability_delta_minor),0)::text as value
       from ledger.owner_ledger_entries where store_id=$1`,
      [ownerA.storeId],
    );
    return result.rows[0]?.value ?? 'missing';
  }

  async function settlement(expenseId: string) {
    const result = await db().admin.query<{ paid: string; due: string }>(
      `select paid_minor::text as paid,due_minor::text as due
       from ledger.v_expense_balances where store_id=$1 and expense_id=$2`,
      [ownerA.storeId, expenseId],
    );
    return result.rows[0] ?? null;
  }

  async function domainCounts() {
    const result = await db().admin.query<{
      customers: number;
      suppliers: number;
      inventory: number;
      sales: number;
    }>(
      `select
        (select count(*)::integer from ledger.customer_ledger_entries where store_id=$1) customers,
        (select count(*)::integer from ledger.supplier_ledger_entries where store_id=$1) suppliers,
        (select count(*)::integer from ledger.inventory_movements where store_id=$1) inventory,
        (select count(*)::integer from ledger.sales where store_id=$1) sales`,
      [ownerA.storeId],
    );
    const row = result.rows[0];
    if (!row) throw new Error('Expected domain counts.');
    return row;
  }

  beforeAll(async () => {
    const environment = readLocalPostgresTestEnvironment();
    if (!environment) throw new Error('Approved non-production local test environment required.');
    database = await createInventoryTestDatabase(migrationFilename);
    const migrator = await db().migration.connect();
    try {
      await verifyMigrationSession(migrator);
      await applyMigration(migrator, db().file);
    } finally {
      await migrator.query('reset role');
      migrator.release();
    }

    const databaseName = (
      await db().admin.query<{ name: string }>('select current_database() as name')
    ).rows[0]?.name;
    if (!databaseName || !/^dokana_s112_[0-9a-f]{32}$/.test(databaseName)) {
      throw new Error('S16.4 integration database is not isolated.');
    }
    const databaseUrl = (source: string): string => {
      const parsed = new URL(source);
      parsed.pathname = `/${databaseName}`;
      return parsed.toString();
    };
    runtimePool = createTestPool(databaseUrl(environment.runtimeUrl), 'dokana-s164-runtime', 16);
    authPool = createTestPool(databaseUrl(environment.authUrl), 'dokana-s164-auth', 2);

    const password = randomUUID();
    const passwordHash = await new PasswordService().hash(password);
    for (const identity of [ownerA, ownerB]) {
      await db().admin.query(
        `insert into ledger.stores(id,name,status) values($1,'S16.4 fixture','active')`,
        [identity.storeId],
      );
      await db().admin.query(
        `insert into platform.users(id,email,normalized_email,password_hash,full_name)
         values($1,$2,$2,$3,'S16.4 owner')`,
        [identity.userId, identity.email, passwordHash],
      );
      await db().admin.query(
        `insert into platform.store_memberships(id,store_id,user_id,role,status)
         values($1,$2,$3,'owner','active')`,
        [randomUUID(), identity.storeId, identity.userId],
      );
    }
    await db().admin.query(
      `insert into ledger.expense_categories(
         id,store_id,name,normalized_name,status,operation_id)
       values($1,$2,'S16.4 Category','s16.4 category','active',$3)`,
      [categoryId, ownerA.storeId, randomUUID()],
    );
    await db().admin.query(
      `insert into ledger.money_accounts(
         id,store_id,name,normalized_name,account_type,availability,status,archived_at,operation_id)
       values
         ($1,$5,'S16.4 Cash','s16.4 cash','cash','available','active',null,$7),
         ($2,$5,'S16.4 Bank','s16.4 bank','transfer','available','active',null,$8),
         ($3,$5,'S16.4 Archived','s16.4 archived','transfer','available','archived',clock_timestamp(),$9),
         ($4,$6,'S16.4 Foreign','s16.4 foreign','transfer','available','active',null,$10)`,
      [
        accountIds.cash,
        accountIds.bank,
        accountIds.archived,
        accountIds.foreign,
        ownerA.storeId,
        ownerB.storeId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ],
    );

    await upgradeInventoryTestDatabaseToCurrent(db(), [ownerA.storeId, ownerB.storeId]);
    const { AppModule } = await import('../src/app.module');
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DATABASE_POOL)
      .useValue(runtimePool)
      .overrideProvider(AUTH_DATABASE_POOL)
      .useValue(authPool)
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

    for (const identity of [ownerA, ownerB]) {
      const login = await request(server).post('/v1/auth/login').send({
        email: identity.email,
        password,
        storeId: identity.storeId,
        deviceId: identity.deviceId,
        deviceName: 'S16.4 isolated',
        devicePlatform: 'android',
      });
      expect(login.status).toBe(200);
      const token = (login.body as { accessToken?: unknown }).accessToken;
      if (typeof token !== 'string') throw new Error('S16.4 login token missing.');
      identity.token = token;
    }
  });

  afterAll(async () => {
    try {
      if (app) await app.close();
      else {
        await runtimePool?.end();
        await authPool?.end();
      }
      if (database) {
        const idle = await database.admin.query<{ count: number }>(
          `select count(*)::integer as count from pg_stat_activity
           where datname=current_database() and state like 'idle in transaction%'`,
        );
        expect(idle.rows[0]).toEqual({ count: 0 });
      }
    } finally {
      await database?.close();
    }
  });

  it('S4F2-01 preserves economically supported owner liability after reimbursed Expense cancellation', async () => {
    // Use the otherwise unfunded second Store so existing owner-A scenarios remain independent.
    const original = await recognize('OWNER_FUNDED', {
      amountMinor: '1000',
      identity: ownerB,
      category: null,
    });
    const reimbursementOperationId = randomUUID();
    const correctionOperationId = randomUUID();
    const snapshot = async () => {
      const store = [ownerB.storeId];
      const expenses = await db().admin.query(
        `select id, status, amount_minor::text, accounting_period_id, operation_id
         from ledger.expenses where store_id=$1 and id=$2`,
        [...store, original.response.expense.id],
      );
      const payments = await db().admin.query(
        `select id, expense_id, status, amount_minor::text, payment_source,
                money_movement_id, owner_ledger_entry_id, accounting_period_id, operation_id
         from ledger.expense_payments where store_id=$1 and expense_id=$2 order by id`,
        [...store, original.response.expense.id],
      );
      const ownerFacts = await db().admin.query(
        `select id, entry_type, owner_liability_delta_minor::text, equity_delta_minor::text,
                reference_type, reference_id, reversal_of_id, transaction_group_id,
                accounting_period_id, operation_id
         from ledger.owner_ledger_entries where store_id=$1 order by created_at,id`,
        store,
      );
      const moneyFacts = await db().admin.query<{ amount_delta_minor: string }>(
        `select id, account_id, movement_type, amount_delta_minor::text,
                reference_type, reference_id, reversal_of_id, transaction_group_id,
                accounting_period_id, operation_id
         from ledger.money_movements where store_id=$1 order by created_at,id`,
        store,
      );
      const position = await db().admin.query<{
        liability: string;
        equity: string;
      }>(
        `select store_owes_owner_minor::text as liability,
                owner_equity_movement_minor::text as equity
         from ledger.v_owner_position where store_id=$1`,
        store,
      );
      const outstanding = await db().admin.query(
        `select paid_minor::text, due_minor::text from ledger.v_expense_balances
         where store_id=$1 and expense_id=$2`,
        [...store, original.response.expense.id],
      );
      const operations = await db().admin.query<{ operation_id: string }>(
        `select operation_id, aggregate_type, aggregate_id, action, status, response_code, error_code
         from sync.processed_operations where store_id=$1 order by created_at,operation_id`,
        store,
      );
      const audit = await db().admin.query(
        `select event_id, action, entity_type, entity_id
         from audit.central_audit_logs where store_id=$1 order by id`,
        store,
      );
      const changes = await db().admin.query(
        `select store_sequence::text, entity_type, entity_id, action, operation_id
         from sync.store_change_events_v1 where store_id=$1 order by store_sequence`,
        store,
      );
      return {
        expenses: expenses.rows,
        payments: payments.rows,
        ownerFacts: ownerFacts.rows,
        moneyFacts: moneyFacts.rows,
        position: position.rows[0],
        outstanding: outstanding.rows,
        operations: operations.rows,
        audit: audit.rows,
        changes: changes.rows,
      };
    };
    const recognized = await snapshot();
    expect(recognized.position).toEqual({ liability: '1000', equity: '0' });
    expect(recognized.outstanding).toEqual([{ paid_minor: '1000', due_minor: '0' }]);
    expect(recognized.moneyFacts).toEqual([]);
    expect(recognized.ownerFacts).toHaveLength(1);
    expect(recognized.expenses).toHaveLength(1);
    expect(recognized.payments).toHaveLength(1);

    const reimbursement = await request(server)
      .post('/v1/owner-ledger/reimbursements')
      .set(auth(ownerB))
      .send({
        operationId: reimbursementOperationId,
        moneyAccountId: accountIds.foreign,
        amountMinor: '1000',
        occurredAt: '2026-10-19T10:00:00Z',
      })
      .expect(201);
    const reimbursed = await snapshot();
    expect(reimbursed.position).toEqual({ liability: '0', equity: '0' });
    expect(reimbursed.expenses).toEqual(recognized.expenses);
    expect(reimbursed.payments).toEqual(recognized.payments);
    expect(reimbursed.moneyFacts).toHaveLength(1);
    expect(reimbursed.moneyFacts[0]).toMatchObject({
      movement_type: 'owner_reimbursement',
      amount_delta_minor: '-1000',
    });

    const correction = await cancelExpense(original.operationId, correctionOperationId, ownerB);
    const corrected = await snapshot();
    // Preserve the complete synthetic fact evidence before the safety assertion fails.
    console.log(
      'S4F2-01 PostgreSQL evidence',
      JSON.stringify({
        database: db().databaseName,
        storeId: ownerB.storeId,
        originalOperationId: original.operationId,
        reimbursementOperationId,
        correctionOperationId,
        reimbursementHttpStatus: reimbursement.status,
        correctionHttpStatus: correction.status,
        correctionResponse: correction.body as unknown,
        recognized,
        reimbursed,
        corrected,
      }),
    );
    // This is the owner's explicit hard gate, not a choice of rejection/reattribution policy.
    expect(BigInt(corrected.position?.liability ?? '-1') >= 0n).toBe(true);
    expect(correction.status).toBe(409);
    expect(correction.body).toMatchObject({ code: 'OWNER_FUNDING_REIMBURSED' });
    expect(corrected.position).toEqual(reimbursed.position);
    expect(corrected.expenses).toEqual(reimbursed.expenses);
    expect(corrected.payments).toEqual(reimbursed.payments);
    expect(corrected.ownerFacts).toEqual(reimbursed.ownerFacts);
    expect(corrected.moneyFacts).toEqual(reimbursed.moneyFacts);
    expect(corrected.audit).toEqual(reimbursed.audit);
    expect(
      corrected.operations.find((row) => row.operation_id === correctionOperationId),
    ).toMatchObject({ status: 'rejected', error_code: 'OWNER_FUNDING_REIMBURSED' });
    const allocations = await db().admin.query(
      `select funding_entry_id,amount_minor::text from ledger.owner_reimbursement_allocations
       where store_id=$1`,
      [ownerB.storeId],
    );
    expect(allocations.rows).toEqual([
      {
        funding_entry_id: original.response.ownerLedgerEntry?.id,
        amount_minor: '1000',
      },
    ]);
    await request(server)
      .post(`/v1/owner-ledger/reimbursements/${reimbursementOperationId}/reversal`)
      .set(auth(ownerB))
      .send({ operationId: randomUUID(), occurredAt: correctionAt })
      .expect(201);
    const released = await snapshot();
    expect(released.position).toEqual({ liability: '1000', equity: '0' });
    expect(released.moneyFacts.reduce((sum, row) => sum + BigInt(row.amount_delta_minor), 0n)).toBe(
      0n,
    );
    await cancelExpense(original.operationId, randomUUID(), ownerB).expect(201);
    const final = await snapshot();
    expect(final.position).toEqual({ liability: '0', equity: '0' });
    expect(final.expenses[0]).toMatchObject({ status: 'cancelled', amount_minor: '1000' });
    const historical = await db().admin.query(
      `select funding_entry_id,amount_minor::text from ledger.owner_reimbursement_allocations
       where store_id=$1`,
      [ownerB.storeId],
    );
    expect(historical.rows).toEqual(allocations.rows);
  });

  async function attributionFixture() {
    const identity: Identity = {
      storeId: randomUUID(),
      userId: randomUUID(),
      deviceId: randomUUID(),
      email: `s4f2-${randomUUID()}@example.test`,
      token: '',
    };
    const accountId = randomUUID();
    const password = randomUUID();
    await db().admin.query(
      `insert into ledger.stores(id,name,status) values($1,'S4F2 fixture','active')`,
      [identity.storeId],
    );
    await db().admin.query(
      `insert into platform.users(id,email,normalized_email,password_hash,full_name)
       values($1,$2,$2,$3,'S4F2 owner')`,
      [identity.userId, identity.email, await new PasswordService().hash(password)],
    );
    await db().admin.query(
      `insert into platform.store_memberships(id,store_id,user_id,role,status)
       values($1,$2,$3,'owner','active')`,
      [randomUUID(), identity.storeId, identity.userId],
    );
    await db().admin.query(
      `insert into ledger.money_accounts(id,store_id,name,normalized_name,account_type,availability,status,operation_id)
       values($1,$2,'S4F2 cash','s4f2 cash','cash','available','active',$3)`,
      [accountId, identity.storeId, randomUUID()],
    );
    await provisionActiveTestEntitlements(db().admin, [identity.storeId]);
    const login = await request(server)
      .post('/v1/auth/login')
      .send({
        email: identity.email,
        password,
        storeId: identity.storeId,
        deviceId: identity.deviceId,
        deviceName: 'S4F2 isolated',
        devicePlatform: 'android',
      })
      .expect(200);
    identity.token = (login.body as { accessToken: string }).accessToken;
    const postOwner = (family: string, amountMinor: string, operationId = randomUUID()) =>
      request(server).post(`/v1/owner-ledger/${family}`).set(auth(identity)).send({
        operationId,
        moneyAccountId: accountId,
        amountMinor,
        occurredAt: correctionAt,
      });
    const reverseOwner = (family: string, target: string) =>
      request(server)
        .post(`/v1/owner-ledger/${family}/${target}/reversal`)
        .set(auth(identity))
        .send({ operationId: randomUUID(), occurredAt: correctionAt });
    const allocations = async () =>
      (
        await db().admin.query<{
          id: string;
          reimbursement: string;
          funding: string;
          amount: string;
          active: boolean;
        }>(
          `select a.id,a.reimbursement_entry_id as reimbursement,a.funding_entry_id as funding,
              a.amount_minor::text as amount,not exists (
                select 1 from ledger.owner_ledger_entries i
                where i.store_id=a.store_id and i.reversal_of_id=a.reimbursement_entry_id
              ) as active
       from ledger.owner_reimbursement_allocations a where a.store_id=$1 order by a.id`,
          [identity.storeId],
        )
      ).rows;
    const totals = async () =>
      required(
        (
          await db().admin.query<Record<string, string | number>>(
            `select
        (select coalesce(sum(amount_delta_minor),0)::text from ledger.money_movements where store_id=$1) as money,
        (select coalesce(sum(owner_liability_delta_minor),0)::text from ledger.owner_ledger_entries where store_id=$1) as liability,
        (select coalesce(sum(equity_delta_minor),0)::text from ledger.owner_ledger_entries where store_id=$1) as equity,
        (select count(*)::int from ledger.owner_ledger_entries where store_id=$1) as owner_facts,
        (select count(*)::int from ledger.money_movements where store_id=$1) as money_facts,
        (select count(*)::int from ledger.owner_reimbursement_allocations where store_id=$1) as allocations,
        (select count(*)::int from ledger.expenses where store_id=$1) as expenses,
        (select count(*)::int from ledger.expense_payments where store_id=$1) as payments,
        (select count(*)::int from audit.central_audit_logs where store_id=$1) as audit`,
            [identity.storeId],
          )
        ).rows[0],
      );
    const fund = (amountMinor = '1000', at = recognitionAt) =>
      recognize('OWNER_FUNDED', { identity, category: null, amountMinor, at });
    return { identity, accountId, postOwner, reverseOwner, allocations, totals, fund };
  }

  it('S4F2-01 blocks partially reimbursed origin without consuming unrelated funding or replacement', async () => {
    const f = await attributionFixture();
    const a = await f.fund();
    const b = await f.fund('1000', '2026-09-16T10:00:00Z');
    const reimbursement = await f.postOwner('reimbursements', '400').expect(201);
    expect(await f.allocations()).toEqual([
      expect.objectContaining({
        funding: a.response.ownerLedgerEntry?.id,
        amount: '400',
        active: true,
      }),
    ]);
    const before = await f.totals();
    expect(before).toMatchObject({ liability: '1600', equity: '0', money: '-400' });
    await cancelExpense(a.operationId, randomUUID(), f.identity)
      .expect(409)
      .expect(({ body }) => expect(body).toMatchObject({ code: 'OWNER_FUNDING_REIMBURSED' }));
    await request(server)
      .post(`/v1/expenses/${a.operationId}/edit`)
      .set(auth(f.identity))
      .send({
        operationId: randomUUID(),
        occurredAt: correctionAt,
        reason: 'Replace consumed funding',
        replacement: { ...a.requestBody, id: randomUUID(), operationId: undefined },
      })
      .expect(409);
    expect(await f.totals()).toEqual(before);
    // An unconsumed independent origin remains correctable despite active reimbursement.
    await cancelExpense(b.operationId, randomUUID(), f.identity).expect(201);
    expect(await f.totals()).toMatchObject({ liability: '600', money: '-400' });
    await f
      .reverseOwner('reimbursements', (reimbursement.body as { operationId: string }).operationId)
      .expect(201);
    await cancelExpense(a.operationId, randomUUID(), f.identity).expect(201);
    expect(await f.totals()).toMatchObject({ liability: '0', money: '0', equity: '0' });
  });

  it('S4F2-01 allocates FIFO with UUID ties, exact replay and fresh replacement capacity', async () => {
    const f = await attributionFixture();
    const a = await f.fund();
    const b = await f.fund();
    const ids = [
      required(a.response.ownerLedgerEntry).id,
      required(b.response.ownerLedgerEntry).id,
    ].sort();
    const operationId = randomUUID();
    const posted = await f.postOwner('reimbursements', '1400', operationId).expect(201);
    const rows = await f.allocations();
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ funding: ids[0], amount: '1000', active: true }),
        expect.objectContaining({ funding: ids[1], amount: '400', active: true }),
      ]),
    );
    expect(rows).toHaveLength(2);
    const before = await f.totals();
    const replay = await f.postOwner('reimbursements', '1400', operationId).expect(201);
    expect(replay.body).toEqual(posted.body);
    expect(await f.allocations()).toEqual(rows);
    expect(await f.totals()).toEqual(before);
    await f.postOwner('reimbursements', '1401', operationId).expect(409);
    // A subsequently entered, economically older claim is chosen only by NEW allocation.
    const c = await f.fund('1000', '2026-09-14T10:00:00Z');
    const replacementId = randomUUID();
    await request(server)
      .post(`/v1/owner-ledger/reimbursements/${operationId}/replacement`)
      .set(auth(f.identity))
      .send({
        operationId: replacementId,
        moneyAccountId: f.accountId,
        amountMinor: '600',
        occurredAt: correctionAt,
      })
      .expect(201);
    const replaced = await f.allocations();
    expect(replaced.filter((row) => !row.active)).toEqual(
      rows.map((row) => ({ ...row, active: false })),
    );
    expect(replaced.filter((row) => row.active)).toEqual([
      expect.objectContaining({
        funding: c.response.ownerLedgerEntry?.id,
        amount: '600',
      }),
    ]);
    expect(await f.totals()).toMatchObject({ liability: '2400', money: '-600', equity: '0' });
    await f.reverseOwner('reimbursements', replacementId).expect(201);
    expect((await f.allocations()).every((row) => !row.active)).toBe(true);
    expect(await f.totals()).toMatchObject({ liability: '3000', money: '0' });
    const count = (await f.allocations()).length;
    await f.reverseOwner('reimbursements', replacementId).expect(409);
    expect(await f.allocations()).toHaveLength(count);
  });

  it('S4F2-01 serializes reimbursements and preserves partial capacity across multiple reimbursements', async () => {
    const f = await attributionFixture();
    await f.fund();
    await f.postOwner('reimbursements', '300').expect(201);
    await f.postOwner('reimbursements', '400').expect(201);
    expect((await f.allocations()).reduce((sum, row) => sum + BigInt(row.amount), 0n)).toBe(700n);
    const before = await f.totals();
    await f.postOwner('reimbursements', '301').expect(409);
    expect(await f.totals()).toEqual(before);
    const results = await Promise.all([
      f.postOwner('reimbursements', '200'),
      f.postOwner('reimbursements', '200'),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    expect((await f.allocations()).reduce((sum, row) => sum + BigInt(row.amount), 0n)).toBe(900n);
    expect(await f.totals()).toMatchObject({
      liability: '100',
      money: '-900',
      equity: '0',
      allocations: 3,
    });
  });

  it('S4F2-01 protects a partial later owner-funded payment and releases its exact dependency', async () => {
    const f = await attributionFixture();
    const expense = await recognize('DUE', {
      identity: f.identity,
      category: null,
      amountMinor: '1000',
    });
    const paid = await pay(expense.response.expense.id, {
      identity: f.identity,
      source: 'owner_pocket',
      amountMinor: '600',
    });
    const reimbursed = await f.postOwner('reimbursements', '200').expect(201);
    const before = await f.totals();
    await cancelPayment(paid.operationId, randomUUID(), f.identity)
      .expect(409)
      .expect(({ body }) => expect(body).toMatchObject({ code: 'OWNER_FUNDING_REIMBURSED' }));
    expect(await f.totals()).toEqual(before);
    await f
      .reverseOwner('reimbursements', (reimbursed.body as { operationId: string }).operationId)
      .expect(201);
    await cancelPayment(paid.operationId, randomUUID(), f.identity).expect(201);
    expect(await f.totals()).toMatchObject({
      liability: '0',
      money: '0',
      equity: '0',
      expenses: 1,
    });
    const balance = await db().admin.query(
      `select paid_minor::text,due_minor::text from ledger.v_expense_balances where store_id=$1 and expense_id=$2`,
      [f.identity.storeId, expense.response.expense.id],
    );
    expect(balance.rows).toEqual([{ paid_minor: '0', due_minor: '1000' }]);
  });

  it('S4F2-01 includes replacement loans but excludes equity and reimbursement inverses as funding', async () => {
    const f = await attributionFixture();
    await f.postOwner('contributions', '5000').expect(201);
    await f.postOwner('personal-withdrawals', '100').expect(201);
    await f.postOwner('capital-withdrawals', '100').expect(201);
    await f.postOwner('reimbursements', '1').expect(409);
    expect(await f.allocations()).toEqual([]);
    const loan = await f.postOwner('loans', '1000').expect(201);
    const replacementId = randomUUID();
    await request(server)
      .post(
        `/v1/owner-ledger/loans/${(loan.body as { operationId: string }).operationId}/replacement`,
      )
      .set(auth(f.identity))
      .send({
        operationId: replacementId,
        moneyAccountId: f.accountId,
        amountMinor: '1200',
        occurredAt: correctionAt,
      })
      .expect(201);
    const reimbursed = await f.postOwner('reimbursements', '400').expect(201);
    const allocation = required((await f.allocations())[0]);
    const funding = await db().admin.query(
      `select entry_type,reversal_of_id,transaction_group_id from ledger.owner_ledger_entries where id=$1`,
      [allocation.funding],
    );
    expect(funding.rows).toEqual([
      { entry_type: 'correction', reversal_of_id: null, transaction_group_id: replacementId },
    ]);
    await f
      .reverseOwner('loans', replacementId)
      .expect(409)
      .expect(({ body }) => expect(body).toMatchObject({ code: 'OWNER_FUNDING_REIMBURSED' }));
    await f
      .reverseOwner('reimbursements', (reimbursed.body as { operationId: string }).operationId)
      .expect(201);
    await f.postOwner('reimbursements', '1201').expect(409);
    await f.reverseOwner('loans', replacementId).expect(201);
    expect(await f.totals()).toMatchObject({ liability: '0', money: '4800', equity: '4800' });
  });

  it('S4F2-01 preserves Supplier economics while protecting reimbursed Supplier funding', async () => {
    const f = await attributionFixture();
    const supplierId = randomUUID();
    await request(server)
      .post('/v1/suppliers')
      .set(auth(f.identity))
      .send({
        id: supplierId,
        operationId: randomUUID(),
        name: 'S4F2 Supplier',
        phone: '0591234567',
      })
      .expect(201);
    const invoice = await request(server)
      .post(`/v1/suppliers/${supplierId}/invoices`)
      .set(auth(f.identity))
      .send({
        operationId: randomUUID(),
        occurredAt: recognitionAt,
        totalMinor: '1000',
        items: [
          {
            description: 'S4F2 payable',
            unitName: 'piece',
            quantityMilli: '1000',
            unitCostMinor: '1000',
            lineTotalMinor: '1000',
          },
        ],
      })
      .expect(201);
    const invoiceId = (invoice.body as { invoice: { id: string } }).invoice.id;
    const paymentOperationId = randomUUID();
    const payment = await request(server)
      .post(`/v1/suppliers/${supplierId}/payments`)
      .set(auth(f.identity))
      .send({
        operationId: paymentOperationId,
        paymentSource: 'owner_pocket',
        moneyAccountId: null,
        amountMinor: '1000',
        occurredAt: correctionAt,
        allocations: [{ targetType: 'purchase_invoice', targetId: invoiceId, amountMinor: '1000' }],
      })
      .expect(201);
    const fundingId = (payment.body as { ownerLedgerEntry: { id: string } }).ownerLedgerEntry.id;
    const payable = async () =>
      (
        await db().admin.query<{ payable: string }>(
          `select coalesce(sum(payable_delta_minor),0)::text as payable from ledger.supplier_ledger_entries
       where store_id=$1 and supplier_id=$2`,
          [f.identity.storeId, supplierId],
        )
      ).rows[0];
    expect(await payable()).toEqual({ payable: '0' });
    expect(await f.totals()).toMatchObject({
      liability: '1000',
      money: '0',
      equity: '0',
      expenses: 0,
    });
    const r = await f.postOwner('reimbursements', '400').expect(201);
    expect(await f.allocations()).toEqual([
      expect.objectContaining({ funding: fundingId, amount: '400' }),
    ]);
    const before = await f.totals();
    const cancel = () =>
      request(server)
        .post(`/v1/suppliers/payments/${paymentOperationId}/cancel`)
        .set(auth(f.identity))
        .send({ operationId: randomUUID(), occurredAt: correctionAt });
    await cancel()
      .expect(409)
      .expect(({ body }) => expect(body).toMatchObject({ code: 'OWNER_FUNDING_REIMBURSED' }));
    expect(await f.totals()).toEqual(before);
    expect(await payable()).toEqual({ payable: '0' });
    await f
      .reverseOwner('reimbursements', (r.body as { operationId: string }).operationId)
      .expect(201);
    await cancel().expect(201);
    expect(await payable()).toEqual({ payable: '1000' });
    expect(await f.totals()).toMatchObject({
      liability: '0',
      money: '0',
      equity: '0',
      expenses: 0,
    });
  });

  it('S4F2-01 rolls back allocated reimbursement facts and retries the same operation safely', async () => {
    const f = await attributionFixture();
    await f.fund('600');
    await f.fund('400');
    if (!app) throw new Error('Application unavailable');
    const repository = app.get<{ applyOperation: (...args: unknown[]) => Promise<void> }>(
      OwnerLedgerPostingRepository,
    );
    const completion = jest
      .spyOn(repository, 'applyOperation')
      .mockRejectedValueOnce(new Error('S4F2 completion failure'));
    const before = await f.totals();
    const operationId = randomUUID();
    try {
      await f.postOwner('reimbursements', '1000', operationId).expect(500);
    } finally {
      completion.mockRestore();
    }
    expect(await f.totals()).toEqual(before);
    const claims = await db().admin.query(
      `select status from sync.processed_operations where store_id=$1 and operation_id=$2`,
      [f.identity.storeId, operationId],
    );
    expect(claims.rows).toEqual([]);
    await f.postOwner('reimbursements', '1000', operationId).expect(201);
    expect(await f.totals()).toMatchObject({ liability: '0', money: '-1000', allocations: 2 });
  });

  it('S4F2-01 enforces allocation RLS, composite lineage, positive amounts and append-only access', async () => {
    const f = await attributionFixture();
    const g = await attributionFixture();
    await f.fund();
    const foreign = await g.fund();
    await f.postOwner('reimbursements', '500').expect(201);
    const allocation = required((await f.allocations())[0]);
    const client = await db().runtime.connect();
    const context = async (storeId: string) => {
      await client.query('begin');
      await client.query(
        `select set_config('app.store_id',$1,true),set_config('app.user_id',$2,true),
        set_config('app.device_id',$3,true),set_config('app.request_id',$4,true)`,
        [storeId, f.identity.userId, f.identity.deviceId, randomUUID()],
      );
    };
    try {
      expect(
        (await client.query('select id from ledger.owner_reimbursement_allocations')).rows,
      ).toEqual([]);
      await context(g.identity.storeId);
      expect(
        (
          await client.query('select id from ledger.owner_reimbursement_allocations where id=$1', [
            allocation.id,
          ])
        ).rows,
      ).toEqual([]);
      await client.query('rollback');
      for (const mutation of [
        'update ledger.owner_reimbursement_allocations set amount_minor=1 where id=$1',
        'delete from ledger.owner_reimbursement_allocations where id=$1',
      ]) {
        await context(f.identity.storeId);
        await expect(client.query(mutation, [allocation.id])).rejects.toMatchObject({
          code: '42501',
        });
        await client.query('rollback');
      }
      for (const attempt of [
        {
          store: f.identity.storeId,
          funding: required(foreign.response.ownerLedgerEntry).id,
          amount: '1',
          code: '23503',
        },
        {
          store: g.identity.storeId,
          funding: required(foreign.response.ownerLedgerEntry).id,
          amount: '1',
          code: '42501',
        },
        { store: f.identity.storeId, funding: allocation.funding, amount: '0', code: '23514' },
        { store: f.identity.storeId, funding: allocation.funding, amount: '1', code: '23505' },
      ]) {
        await context(f.identity.storeId);
        await expect(
          client.query(
            `insert into ledger.owner_reimbursement_allocations
          (id,store_id,reimbursement_entry_id,funding_entry_id,amount_minor) values($1,$2,$3,$4,$5)`,
            [
              randomUUID(),
              attempt.store,
              allocation.reimbursement,
              attempt.funding,
              attempt.amount,
            ],
          ),
        ).rejects.toMatchObject({ code: attempt.code });
        await client.query('rollback');
      }
    } finally {
      await client.query('rollback');
      client.release();
    }
    expect(await f.allocations()).toEqual([allocation]);
  });

  it('S4F2-01 covers original loan and fully reimbursed later payment with deterministic allocation identity', async () => {
    const f = await attributionFixture();
    const loan = await f.postOwner('loans', '1000').expect(201);
    const loanId = (loan.body as { operationId: string }).operationId;
    const r = await f.postOwner('reimbursements', '1000').expect(201);
    const allocation = required((await f.allocations())[0]);
    expect(allocation.id).toBe(
      deriveMoneyFactId(
        f.identity.storeId,
        allocation.reimbursement,
        `owner-reimbursement-allocation:${allocation.funding}`,
      ),
    );
    await f
      .reverseOwner('loans', loanId)
      .expect(409)
      .expect(({ body }) => expect(body).toMatchObject({ code: 'OWNER_FUNDING_REIMBURSED' }));
    await f
      .reverseOwner('reimbursements', (r.body as { operationId: string }).operationId)
      .expect(201);
    await f.reverseOwner('loans', loanId).expect(201);
    expect(await f.totals()).toMatchObject({ money: '0', liability: '0', equity: '0' });
    const expense = await recognize('DUE', {
      identity: f.identity,
      category: null,
      amountMinor: '1000',
    });
    const paid = await pay(expense.response.expense.id, {
      identity: f.identity,
      source: 'owner_pocket',
      amountMinor: '1000',
    });
    await f.postOwner('reimbursements', '1000').expect(201);
    const before = await f.totals();
    await cancelPayment(paid.operationId, randomUUID(), f.identity)
      .expect(409)
      .expect(({ body }) => expect(body).toMatchObject({ code: 'OWNER_FUNDING_REIMBURSED' }));
    expect(await f.totals()).toEqual(before);
    expect(before).toMatchObject({ money: '-1000', liability: '0', equity: '0' });
  });

  it('S4F2-03 proves transfer legs, lineage, admission, one-leg rollback and zero P&L', async () => {
    const f = await attributionFixture();
    const bank = randomUUID();
    const alternate = randomUUID();
    for (const id of [bank, alternate]) {
      await db().admin.query(
        `insert into ledger.money_accounts
        (id,store_id,name,normalized_name,account_type,availability,status,operation_id)
        values($1,$2,$3,$3,'transfer','available','active',$4)`,
        [id, f.identity.storeId, `S4F2 ${id}`, randomUUID()],
      );
    }
    const transfer = (source = f.accountId, destination = bank, operationId = randomUUID()) =>
      request(server).post('/v1/money-transfers').set(auth(f.identity)).send({
        operationId,
        sourceAccountId: source,
        destinationAccountId: destination,
        amountMinor: '1000',
        occurredAt: correctionAt,
      });
    const facts = async () =>
      (
        await db().admin.query<{
          id: string;
          account_id: string;
          amount: string;
          reversal_of_id: string | null;
          transaction_group_id: string;
          transfer_group_id: string;
          counter_account_id: string;
        }>(
          `select id,account_id,amount_delta_minor::text as amount,reversal_of_id,
        transaction_group_id,transfer_group_id,counter_account_id
        from ledger.money_movements where store_id=$1 order by created_at,id`,
          [f.identity.storeId],
        )
      ).rows;
    const rejected = async (attempt: ReturnType<typeof transfer>, status: number) => {
      const before = await f.totals();
      await attempt.expect(status);
      expect(await f.totals()).toEqual(before);
    };
    await rejected(transfer(f.accountId, f.accountId), 409);
    await rejected(transfer(f.accountId, accountIds.foreign), 404);
    await rejected(transfer(accountIds.foreign, bank), 404);
    for (const id of [f.accountId, bank]) {
      await db().admin.query(
        `update ledger.money_accounts set status='archived',archived_at=now() where id=$1`,
        [id],
      );
      await rejected(transfer(), 409);
      await db().admin.query(
        `update ledger.money_accounts set status='active',archived_at=null where id=$1`,
        [id],
      );
    }
    if (!app) throw new Error('Application unavailable');
    const repository = app.get(MoneyMovementPostingRepository);
    const originalInsert = repository.insertMovementWithinTransaction.bind(repository);
    const fault = jest
      .spyOn(repository, 'insertMovementWithinTransaction')
      .mockImplementation(async (transaction, context, spec) => {
        if (spec.discriminator === 'transfer-destination')
          throw new Error('S4F2 destination failure');
        return originalInsert(transaction, context, spec);
      });
    try {
      await rejected(transfer(), 500);
    } finally {
      fault.mockRestore();
    }
    expect(await facts()).toEqual([]);
    const successfulBefore = await db().admin.query(
      `select count(*)::int as count from sync.processed_operations
      where store_id=$1 and status='applied' and action like '%transfer%'`,
      [f.identity.storeId],
    );
    expect(successfulBefore.rows).toEqual([{ count: 0 }]);
    const operationId = randomUUID();
    await transfer(f.accountId, bank, operationId).expect(201);
    const original = await facts();
    expect(original).toHaveLength(2);
    expect(original).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          account_id: f.accountId,
          amount: '-1000',
          counter_account_id: bank,
          reversal_of_id: null,
        }),
        expect.objectContaining({
          account_id: bank,
          amount: '1000',
          counter_account_id: f.accountId,
          reversal_of_id: null,
        }),
      ]),
    );
    expect(new Set(original.map((row) => row.transfer_group_id)).size).toBe(1);
    expect(original.every((row) => row.transaction_group_id === operationId)).toBe(true);
    const reversalId = randomUUID();
    await request(server)
      .post(`/v1/money-transfers/${operationId}/reversal`)
      .set(auth(f.identity))
      .send({ operationId: reversalId, occurredAt: correctionAt })
      .expect(201);
    const reversed = await facts();
    expect(reversed).toHaveLength(4);
    for (const row of original) {
      expect(reversed.filter((candidate) => candidate.reversal_of_id === row.id)).toEqual([
        expect.objectContaining({
          account_id: row.account_id,
          amount: (-BigInt(row.amount)).toString(),
          transaction_group_id: reversalId,
          counter_account_id: row.counter_account_id,
        }),
      ]);
    }
    const secondId = randomUUID();
    await transfer(f.accountId, bank, secondId).expect(201);
    const replacementId = randomUUID();
    await request(server)
      .post(`/v1/money-transfers/${secondId}/replacement`)
      .set(auth(f.identity))
      .send({
        operationId: replacementId,
        destinationAccountId: alternate,
        amountMinor: '700',
        occurredAt: correctionAt,
      })
      .expect(201);
    const all = await facts();
    expect(all).toHaveLength(10);
    for (const row of all.filter((row) => row.transaction_group_id === secondId)) {
      expect(all.filter((candidate) => candidate.reversal_of_id === row.id)).toEqual([
        expect.objectContaining({
          account_id: row.account_id,
          amount: (-BigInt(row.amount)).toString(),
          transaction_group_id: replacementId,
        }),
      ]);
    }
    const accountBalances = new Map(
      [f.accountId, bank, alternate].map((id) => [
        id,
        all
          .filter((row) => row.account_id === id)
          .reduce((sum, row) => sum + BigInt(row.amount), 0n),
      ]),
    );
    expect(accountBalances).toEqual(
      new Map([
        [f.accountId, -700n],
        [bank, 0n],
        [alternate, 700n],
      ]),
    );
    expect(await f.totals()).toMatchObject({
      money: '0',
      liability: '0',
      equity: '0',
      expenses: 0,
      owner_facts: 0,
    });
    const nonEffects = await db().admin.query(
      `select
      (select count(*)::int from ledger.customer_ledger_entries where store_id=$1) as customer,
      (select count(*)::int from ledger.supplier_ledger_entries where store_id=$1) as supplier,
      (select count(*)::int from ledger.sales where store_id=$1) as sales`,
      [f.identity.storeId],
    );
    expect(nonEffects.rows).toEqual([{ customer: 0, supplier: 0, sales: 0 }]);
    const profit = await request(server)
      .get('/v1/reports/profit')
      .set(auth(f.identity))
      .query({ fromDate: '2026-10-01', toDate: '2026-10-31' })
      .expect(200);
    expect(profit.body).toMatchObject({ netSalesMinor: '0', expensesMinor: '0', profitMinor: '0' });
  });

  it('S4F2-04 preserves P1 recognition and posts the approved cancellation counter-effect in P2', async () => {
    const f = await attributionFixture();
    const original = await recognize('DUE', {
      identity: f.identity,
      category: null,
      amountMinor: '1000',
      at: recognitionAt,
    });
    const readPeriod = async (month: '09' | '10') => {
      const query = {
        fromDate: `2026-${month}-01`,
        toDate: `2026-${month}-${month === '09' ? '30' : '31'}`,
      };
      const profit = await request(server)
        .get('/v1/reports/profit')
        .set(auth(f.identity))
        .query(query)
        .expect(200);
      const expenses = await request(server)
        .get('/v1/reports/expenses')
        .set(auth(f.identity))
        .query(query)
        .expect(200);
      const corrections = await request(server)
        .get('/v1/reports/returns-corrections')
        .set(auth(f.identity))
        .query({ ...query, sourceType: 'expense_correction' })
        .expect(200);
      return {
        profit: profit.body as Record<string, unknown>,
        expenses: expenses.body as {
          totals: { filtered: { recognizedMinor: string; cancelledMinor: string } };
          items: unknown[];
        },
        corrections: corrections.body as { items: Record<string, unknown>[] },
      };
    };
    const before = { p1: await readPeriod('09'), p2: await readPeriod('10') };
    expect(before.p1.profit).toMatchObject({ expensesMinor: '1000', profitMinor: '-1000' });
    expect(before.p2.profit).toMatchObject({ expensesMinor: '0', profitMinor: '0' });
    const operationId = randomUUID();
    const correction = await cancelExpense(original.operationId, operationId, f.identity).expect(
      201,
    );
    const response = correction.body as ExpenseRecognitionCorrectionResponse;
    const after = { p1: await readPeriod('09'), p2: await readPeriod('10') };
    const roots = await db().admin.query(
      `select id,status,amount_minor::text,expense_at,
      accounting_period_id,cancelled_at,operation_id from ledger.expenses where store_id=$1`,
      [f.identity.storeId],
    );
    const operations = await db().admin.query(
      `select operation_id,action,status,response_body
      from sync.processed_operations where store_id=$1 order by created_at`,
      [f.identity.storeId],
    );
    const periods = await db().admin.query(
      `select id,status from ledger.accounting_periods where store_id=$1`,
      [f.identity.storeId],
    );
    console.log(
      'S4F2-04 PostgreSQL/report evidence',
      JSON.stringify({
        storeId: f.identity.storeId,
        originalPeriod: original.response.accountingPeriodId,
        correctionPeriod: response.accountingPeriodId,
        correctionInstant: response.occurredAt,
        before,
        after,
        roots: roots.rows,
        operations: operations.rows,
        periods: periods.rows,
      }),
    );
    // Backend Owner Option B: recognition stays in P1; cancellation counters in P2.
    expect(after.p1.profit).toMatchObject({ expensesMinor: '1000', profitMinor: '-1000' });
    expect(after.p2.profit).toMatchObject({ expensesMinor: '-1000', profitMinor: '1000' });
    expect(after.p1.expenses.totals.filtered).toMatchObject({
      recognizedMinor: '1000',
      cancelledMinor: '0',
    });
    expect(after.p2.expenses.totals.filtered).toMatchObject({
      recognizedMinor: '-1000',
      cancelledMinor: '1000',
    });
    expect(after.p1.corrections.items).toEqual([]);
    expect(after.p2.corrections.items).toEqual([
      expect.objectContaining({
        id: operationId,
        reversalOfId: original.response.expense.id,
        postingDate: '2026-10-20',
        accountingPeriodId: response.accountingPeriodId,
        occurredAt: '2026-10-20T10:00:00.000Z',
      }),
    ]);
    expect(response.accountingPeriodId).not.toBe(original.response.accountingPeriodId);
    expect(roots.rows).toEqual([
      expect.objectContaining({
        id: original.response.expense.id,
        status: 'cancelled',
        amount_minor: '1000',
        accounting_period_id: original.response.accountingPeriodId,
      }),
    ]);
  });

  it('S4F2-04 preserves replacement periods, same-period netting, replay and typed event pagination', async () => {
    const f = await attributionFixture();
    const original = await recognize('DUE', {
      identity: f.identity,
      category: null,
      amountMinor: '1000',
      at: recognitionAt,
    });
    // Close only the original period in the disposable fixture. The correction
    // still passes through the ordinary runtime posting authority in open P2.
    await db().admin.query(
      `update ledger.accounting_periods set status='closed',closed_at=clock_timestamp()
       where store_id=$1 and id=$2`,
      [f.identity.storeId, original.response.accountingPeriodId],
    );
    const editId = randomUUID();
    const replacementId = randomUUID();
    const replacementAt = '2026-11-21T10:00:00Z';
    const payload = {
      operationId: editId,
      occurredAt: correctionAt,
      reason: 'Correct Expense in current period',
      replacement: {
        id: replacementId,
        categoryId: null,
        description: 'Replacement in P3',
        amountMinor: '600',
        occurredAt: replacementAt,
        mode: 'DUE',
        dueAt: '2026-12-15T10:00:00Z',
      },
    };
    const edit = () =>
      request(server)
        .post(`/v1/expenses/${original.operationId}/edit`)
        .set(auth(f.identity))
        .send(payload);
    const edited = await edit();
    expect({
      status: edited.status,
      ...(edited.status === 201 ? {} : { error: edited.body as unknown }),
    }).toEqual({ status: 201 });
    const correction = edited.body as ExpenseRecognitionCorrectionResponse;
    const replacement = correction.replacement;
    if (!replacement) throw new Error('Expected replacement recognition.');
    const read = async (
      route: string,
      fromDate: string,
      toDate: string,
      extra: Record<string, unknown> = {},
    ) =>
      request(server)
        .get(`/v1/reports/${route}`)
        .set(auth(f.identity))
        .query({ fromDate, toDate, ...extra })
        .expect(200);
    const periods = [
      ['2026-09-01', '2026-09-30', original.response.accountingPeriodId, '1000'],
      ['2026-10-01', '2026-10-31', correction.accountingPeriodId, '-1000'],
      ['2026-11-01', '2026-11-30', replacement.accountingPeriodId, '600'],
    ];
    for (const [from, to, periodId, amount] of periods) {
      if (!from || !to || !periodId || !amount) throw new Error('Expected posting period.');
      const profit = await read('profit', from, to, { accountingPeriodId: periodId });
      expect(profit.body).toMatchObject({
        expensesMinor: amount,
        profitMinor: (-BigInt(amount)).toString(),
      });
      for (const route of ['daily', 'monthly']) {
        const report = await read(route, from, to, { accountingPeriodId: periodId });
        expect(report.body).toMatchObject({ totals: { expensesRecognizedMinor: amount } });
      }
    }
    const activity = await read('returns-corrections', '2026-10-01', '2026-10-31', {
      sourceType: 'expense_correction',
      accountingPeriodId: correction.accountingPeriodId,
    });
    expect((activity.body as { items: unknown[] }).items).toEqual([
      expect.objectContaining({
        id: editId,
        reversalOfId: original.response.expense.id,
        replacementId,
        amountMinor: '-1000',
        postingDate: '2026-10-20',
      }),
    ]);
    const beforeReplay = await f.totals();
    expect((await edit().expect(201)).body).toEqual(edited.body);
    expect(await f.totals()).toEqual(beforeReplay);
    // Reuse the expense UUID in the independent correction-operation namespace.
    // Equal timestamps and IDs require the event type to keep pagination lossless.
    const cancel = () =>
      request(server).post(`/v1/expenses/${editId}/cancel`).set(auth(f.identity)).send({
        operationId: replacementId,
        occurredAt: replacementAt,
        reason: 'Cancel replacement',
      });
    const cancelled = await cancel().expect(201);
    const afterCancel = await f.totals();
    expect((await cancel().expect(201)).body).toEqual(cancelled.body);
    expect(await f.totals()).toEqual(afterCancel);
    expect(afterCancel).toMatchObject({
      money: '0',
      liability: '0',
      equity: '0',
      expenses: 2,
      payments: 0,
    });
    expect((await read('profit', '2026-11-01', '2026-11-30')).body).toMatchObject({
      expensesMinor: '0',
      profitMinor: '0',
    });
    interface EventPage {
      items: { id: string; eventType: string; amountMinor: string }[];
      totals: {
        page: { recognizedMinor: string };
        filtered: { rowCount: number; recognizedMinor: string; cancelledMinor: string };
      };
      pagination: { nextCursor: string | null };
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let pageSum = 0n;
    do {
      const page = (
        await read('expenses', '2026-09-01', '2026-11-30', {
          limit: 1,
          ...(cursor ? { cursor } : {}),
        })
      ).body as EventPage;
      expect(page.items).toHaveLength(1);
      expect(page.totals.filtered).toMatchObject({
        rowCount: 4,
        recognizedMinor: '0',
        cancelledMinor: '1600',
      });
      for (const event of page.items) seen.push(`${event.eventType}:${event.id}`);
      pageSum += BigInt(page.totals.page.recognizedMinor);
      cursor = page.pagination.nextCursor;
      expect(seen.length).toBeLessThanOrEqual(4);
    } while (cursor);
    expect(seen).toHaveLength(4);
    expect(new Set(seen).size).toBe(4);
    expect(seen).toEqual(
      expect.arrayContaining([`recognition:${replacementId}`, `reversal:${replacementId}`]),
    );
    expect(pageSum).toBe(0n);
    const roots = await db().admin.query(
      `select id,amount_minor::text,accounting_period_id,status from ledger.expenses where store_id=$1 order by expense_at`,
      [f.identity.storeId],
    );
    expect(roots.rows).toEqual([
      {
        id: original.response.expense.id,
        amount_minor: '1000',
        accounting_period_id: original.response.accountingPeriodId,
        status: 'cancelled',
      },
      {
        id: replacementId,
        amount_minor: '600',
        accounting_period_id: replacement.accountingPeriodId,
        status: 'cancelled',
      },
    ]);
  });

  it.each([
    ['A both existing', true, true, false],
    ['B correction missing', false, true, false],
    ['C replacement missing', true, false, false],
    ['E same month missing', false, false, true],
  ] as const)(
    'S4F2-F03 resolves %s without changing business identity',
    async (_label, existingCorrection, existingReplacement, sameMonth) => {
      const f = await attributionFixture();
      const original = await recognize('DUE', {
        identity: f.identity,
        category: null,
        amountMinor: '1000',
      });
      if (existingCorrection)
        await recognize('DUE', { identity: f.identity, category: null, at: correctionAt });
      if (existingReplacement)
        await recognize('DUE', {
          identity: f.identity,
          category: null,
          at: '2026-11-15T10:00:00Z',
        });
      const periods = async () =>
        (
          await db().admin.query<{
            id: string;
            period_month: number;
            operation_id: string;
            starts_at: Date;
            ends_at: Date;
            status: string;
          }>(
            `select id,period_month,operation_id,starts_at,ends_at,status from ledger.accounting_periods where store_id=$1 order by period_month`,
            [f.identity.storeId],
          )
        ).rows;
      const before = await periods();
      const operationId = randomUUID();
      const replacementId = randomUUID();
      const month = sameMonth ? 10 : 11;
      const replacementPeriodId = deriveAccountingPeriodId(f.identity.storeId, 2026, month);
      const internalId = deriveMoneyFactOperationId(
        f.identity.storeId,
        operationId,
        `accounting-period-provision:replacement:${replacementPeriodId}`,
      );
      const body = {
        operationId,
        occurredAt: correctionAt,
        reason: 'S4F2-F03 provisioning matrix',
        replacement: {
          id: replacementId,
          categoryId: null,
          description: 'Replacement',
          mode: 'DUE',
          amountMinor: '600',
          occurredAt: `2026-${month.toString()}-21T10:00:00Z`,
          dueAt: '2026-12-15T10:00:00Z',
        },
      };
      const post = (payload = body) =>
        request(server)
          .post(`/v1/expenses/${original.operationId}/edit`)
          .set(auth(f.identity))
          .send(payload);
      const result = await post().expect(201);
      expect(result.body).toMatchObject({
        operationId,
        targetOperationId: original.operationId,
        accountingPeriodId: deriveAccountingPeriodId(f.identity.storeId, 2026, 10),
        replacement: {
          operationId,
          expense: { id: replacementId },
          accountingPeriodId: replacementPeriodId,
        },
      });
      const after = await periods();
      expect(after).toHaveLength(sameMonth ? 2 : 3);
      for (const prior of before) expect(after.find((row) => row.id === prior.id)).toEqual(prior);
      for (const row of after) {
        expect(row.id).toBe(deriveAccountingPeriodId(f.identity.storeId, 2026, row.period_month));
        expect(row.status).toBe('open');
      }
      if (!existingCorrection)
        expect(after.find((row) => row.period_month === 10)?.operation_id).toBe(operationId);
      if (!sameMonth && !existingReplacement)
        expect(after.find((row) => row.period_month === 11)?.operation_id).toBe(internalId);
      if (sameMonth) expect(after.some((row) => row.operation_id === internalId)).toBe(false);
      const business = await db().admin.query(
        `select operation_id,action,status from sync.processed_operations where store_id=$1 and operation_id=any($2::uuid[]) order by operation_id`,
        [f.identity.storeId, [operationId, internalId]],
      );
      expect(business.rows).toEqual([
        { operation_id: operationId, action: 'expenses.edit', status: 'applied' },
      ]);
      const root = await db().admin.query(
        `select operation_id,amount_minor::text,accounting_period_id from ledger.expenses where store_id=$1 and id=$2`,
        [f.identity.storeId, replacementId],
      );
      expect(root.rows).toEqual([
        {
          operation_id: operationId,
          amount_minor: '600',
          accounting_period_id: replacementPeriodId,
        },
      ]);
      const effects = await f.totals();
      expect((await post().expect(201)).body).toEqual(result.body);
      expect(await periods()).toEqual(after);
      expect(await f.totals()).toEqual(effects);
      await post({ ...body, replacement: { ...body.replacement, amountMinor: '601' } })
        .expect(409)
        .expect(({ body: error }) =>
          expect(error).toMatchObject({ code: 'OPERATION_ID_CONFLICT' }),
        );
      expect(await periods()).toEqual(after);
    },
  );

  it('S4F2-F03 rolls back two new periods and retries with stable internal provenance', async () => {
    const f = await attributionFixture();
    const original = await recognize('DUE', { identity: f.identity, category: null });
    const operationId = randomUUID();
    const body = {
      operationId,
      occurredAt: correctionAt,
      reason: 'Provisioning rollback',
      replacement: {
        id: randomUUID(),
        categoryId: null,
        description: 'Retry',
        amountMinor: '400',
        mode: 'DUE',
        occurredAt: '2026-11-21T10:00:00Z',
        dueAt: '2026-12-15T10:00:00Z',
      },
    };
    const post = () =>
      request(server)
        .post(`/v1/expenses/${original.operationId}/edit`)
        .set(auth(f.identity))
        .send(body);
    const snapshot = async () => ({
      totals: await f.totals(),
      periods: (
        await db().admin.query(
          `select id,operation_id from ledger.accounting_periods where store_id=$1 order by id`,
          [f.identity.storeId],
        )
      ).rows,
      roots: (
        await db().admin.query(
          `select id,status,version::text from ledger.expenses where store_id=$1 order by id`,
          [f.identity.storeId],
        )
      ).rows,
    });
    const before = await snapshot();
    if (!app) throw new Error('App required.');
    const fault = jest
      .spyOn(app.get(ExpenseRecognitionRepository), 'insertRecognitionWithinTransaction')
      .mockRejectedValueOnce(new Error('S4F2-F03 after both periods provisioned'));
    try {
      await post().expect(500);
    } finally {
      fault.mockRestore();
    }
    expect(await snapshot()).toEqual(before);
    expect(
      (
        await db().admin.query(
          `select count(*)::int as n from sync.processed_operations where store_id=$1 and operation_id=$2`,
          [f.identity.storeId, operationId],
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
    const result = await post().expect(201);
    const periodId = deriveAccountingPeriodId(f.identity.storeId, 2026, 11);
    const internalId = deriveMoneyFactOperationId(
      f.identity.storeId,
      operationId,
      `accounting-period-provision:replacement:${periodId}`,
    );
    expect((await snapshot()).periods).toEqual(
      expect.arrayContaining([{ id: periodId, operation_id: internalId }]),
    );
    const after = await snapshot();
    expect((await post().expect(201)).body).toEqual(result.body);
    expect(await snapshot()).toEqual(after);
  });

  it('S4F2-F03 serializes concurrent distinct corrections creating the same missing periods', async () => {
    const f = await attributionFixture();
    const originals = [
      await recognize('DUE', { identity: f.identity, category: null, amountMinor: '1000' }),
      await recognize('DUE', { identity: f.identity, category: null, amountMinor: '1000' }),
    ];
    const commands = originals.map((original) => ({
      original,
      body: {
        operationId: randomUUID(),
        occurredAt: correctionAt,
        reason: 'Concurrent period creation',
        replacement: {
          id: randomUUID(),
          categoryId: null,
          description: 'Concurrent replacement',
          amountMinor: '600',
          mode: 'DUE',
          occurredAt: '2026-11-21T10:00:00Z',
          dueAt: '2026-12-15T10:00:00Z',
        },
      },
    }));
    const responses = await Promise.all(
      commands.map(({ original, body }) =>
        request(server)
          .post(`/v1/expenses/${original.operationId}/edit`)
          .set(auth(f.identity))
          .send(body),
      ),
    );
    expect(
      responses.map((r) => ({ status: r.status, code: (r.body as { code?: string }).code })),
    ).toEqual([
      { status: 201, code: undefined },
      { status: 201, code: undefined },
    ]);
    const periods = (
      await db().admin.query<{ id: string; period_month: number; operation_id: string }>(
        `select id,period_month,operation_id from ledger.accounting_periods where store_id=$1 order by period_month`,
        [f.identity.storeId],
      )
    ).rows;
    expect(periods).toHaveLength(3);
    const novemberId = deriveAccountingPeriodId(f.identity.storeId, 2026, 11);
    for (const period of periods)
      expect(period.id).toBe(
        deriveAccountingPeriodId(f.identity.storeId, 2026, period.period_month),
      );
    expect(commands.map(({ body }) => body.operationId)).toContain(periods[1]?.operation_id);
    expect(
      commands.map(({ body }) =>
        deriveMoneyFactOperationId(
          f.identity.storeId,
          body.operationId,
          `accounting-period-provision:replacement:${novemberId}`,
        ),
      ),
    ).toContain(periods[2]?.operation_id);
    const roots = await db().admin.query(
      `select status,count(*)::int as n,sum(amount_minor)::text as amount from ledger.expenses where store_id=$1 group by status order by status`,
      [f.identity.storeId],
    );
    expect(roots.rows).toEqual([
      { status: 'cancelled', n: 2, amount: '2000' },
      { status: 'posted', n: 2, amount: '1200' },
    ]);
    expect(await f.totals()).toMatchObject({
      money: '0',
      liability: '0',
      equity: '0',
      expenses: 4,
      payments: 0,
    });
  });

  it('S4F2-06 reconciles bigint Money and separate Owner projections with archived-account scope', async () => {
    const f = await attributionFixture();
    const large = 9007199254741001n;
    await f.postOwner('loans', large.toString()).expect(201);
    await f.postOwner('contributions', (large + 2n).toString()).expect(201);
    await f.postOwner('reimbursements', '3').expect(201);
    await f.postOwner('personal-withdrawals', '2').expect(201);
    const archivedId = randomUUID();
    await db().admin.query(
      `insert into ledger.money_accounts(id,store_id,name,normalized_name,account_type,availability,status,operation_id)
      values($1,$2,'S4F2 archived funds','s4f2 archived funds','transfer','available','active',$3)`,
      [archivedId, f.identity.storeId, randomUUID()],
    );
    await request(server)
      .post('/v1/owner-ledger/contributions')
      .set(auth(f.identity))
      .send({
        operationId: randomUUID(),
        moneyAccountId: archivedId,
        amountMinor: '700',
        occurredAt: correctionAt,
      })
      .expect(201);
    // Lifecycle is fixture setup; all financial facts above use normal runtime posting.
    await db().admin.query(
      `update ledger.money_accounts set status='archived',archived_at=clock_timestamp() where store_id=$1 and id=$2`,
      [f.identity.storeId, archivedId],
    );
    const cash = (2n * large - 3n).toString();
    const allMoney = (2n * large + 697n).toString();
    const liability = (large - 3n).toString();
    const equity = (large + 700n).toString();
    const raw = await db().admin.query<{ id: string; raw: string; projected: string }>(
      `select a.id,coalesce(sum(m.amount_delta_minor),0)::text as raw,b.balance_minor::text as projected
       from ledger.money_accounts a join ledger.v_money_account_balances b on b.store_id=a.store_id and b.account_id=a.id
       left join ledger.money_movements m on m.store_id=a.store_id and m.account_id=a.id
       where a.store_id=$1 group by a.id,b.balance_minor`,
      [f.identity.storeId],
    );
    expect(raw.rows).toHaveLength(2);
    expect(raw.rows).toEqual(
      expect.arrayContaining([
        { id: f.accountId, raw: cash, projected: cash },
        { id: archivedId, raw: '700', projected: '700' },
      ]),
    );
    expect(await f.totals()).toMatchObject({ money: allMoney, liability, equity, expenses: 0 });
    const ownerView = await db().admin.query(
      `select store_owes_owner_minor::text as liability,owner_equity_movement_minor::text as equity from ledger.v_owner_position where store_id=$1`,
      [f.identity.storeId],
    );
    expect(ownerView.rows).toEqual([{ liability, equity }]);
    const owner = await request(server)
      .get('/v1/owner-ledger/position')
      .set(auth(f.identity))
      .expect(200);
    expect(owner.body).toEqual({
      storeOwesOwnerMinor: liability,
      ownerEquityMovementMinor: equity,
    });
    const liquidity = await request(server)
      .get('/v1/reports/liquidity')
      .set(auth(f.identity))
      .expect(200);
    expect(liquidity.body).toMatchObject({
      items: [{ id: f.accountId, balanceMinor: cash }],
      totals: { filtered: { rowCount: 1, balanceMinor: cash } },
    });
    const dashboard = await request(server).get('/v1/dashboard').set(auth(f.identity)).expect(200);
    expect(dashboard.body).toMatchObject({
      money: { accounts: [{ id: f.accountId, balanceMinor: cash }], totalMinor: cash },
    });
    const movements = await request(server)
      .get('/v1/reports/money-movements')
      .set(auth(f.identity))
      .query({ fromDate: '2026-10-01', toDate: '2026-10-31' })
      .expect(200);
    expect(movements.body).toMatchObject({ totals: { filtered: { netMinor: allMoney } } });
  });

  it('S4F2-02 reconciles mixed settlement once, rejects overpayment and preserves immediate modes', async () => {
    const f = await attributionFixture();
    const original = await recognize('DUE', {
      identity: f.identity,
      category: null,
      amountMinor: '1000',
    });
    let settled = 0n;
    for (const [source, amount] of [
      ['money_account', '300'],
      ['owner_pocket', '200'],
      ['money_account', '500'],
    ] as const) {
      const payment = await pay(original.response.expense.id, {
        identity: f.identity,
        accountId: f.accountId,
        source,
        amountMinor: amount,
      });
      expect(payment.response.settlement).toEqual({
        recognizedAmountMinor: '1000',
        settledBeforeMinor: settled.toString(),
        settledAfterMinor: (settled + BigInt(amount)).toString(),
        outstandingBeforeMinor: (1000n - settled).toString(),
        outstandingAfterMinor: (1000n - settled - BigInt(amount)).toString(),
      });
      settled += BigInt(amount);
      const facts = await db().admin.query(
        `select e.amount_minor::text as recognized,b.paid_minor::text as paid,b.due_minor::text as due
        from ledger.expenses e join ledger.v_expense_balances b on b.store_id=e.store_id and b.expense_id=e.id where e.store_id=$1 and e.id=$2`,
        [f.identity.storeId, original.response.expense.id],
      );
      expect(facts.rows).toEqual([
        { recognized: '1000', paid: settled.toString(), due: (1000n - settled).toString() },
      ]);
      const profit = await request(server)
        .get('/v1/reports/profit')
        .set(auth(f.identity))
        .query({ fromDate: '2026-09-01', toDate: '2026-10-31' })
        .expect(200);
      expect(profit.body).toMatchObject({ expensesMinor: '1000', profitMinor: '-1000' });
    }
    const before = await f.totals();
    expect(before).toMatchObject({
      expenses: 1,
      payments: 3,
      money: '-800',
      liability: '200',
      equity: '0',
    });
    for (const source of ['money_account', 'owner_pocket']) {
      await request(server)
        .post(`/v1/expenses/${original.response.expense.id}/payments`)
        .set(auth(f.identity))
        .send({
          operationId: randomUUID(),
          paymentSource: source,
          ...(source === 'money_account' ? { moneyAccountId: f.accountId } : {}),
          amountMinor: '1',
          occurredAt: correctionAt,
        })
        .expect(409)
        .expect(({ body }) => expect(body).toMatchObject({ code: 'EXPENSE_ALREADY_SETTLED' }));
    }
    expect(await f.totals()).toEqual(before);
    const money = await recognize('MONEY_PAID', {
      identity: f.identity,
      category: null,
      accountId: f.accountId,
      amountMinor: '400',
    });
    const owner = await recognize('OWNER_FUNDED', {
      identity: f.identity,
      category: null,
      amountMinor: '600',
    });
    expect(money.response).toMatchObject({
      expense: { amountMinor: '400', paidTotalMinor: '400', outstandingMinor: '0' },
      ownerLedgerEntry: null,
    });
    expect(owner.response).toMatchObject({
      expense: { amountMinor: '600', paidTotalMinor: '600', outstandingMinor: '0' },
      moneyMovement: null,
    });
    expect(await f.totals()).toMatchObject({
      expenses: 3,
      payments: 5,
      money: '-1200',
      liability: '800',
      equity: '0',
    });
    const totals = await db().admin.query(
      `select sum(e.amount_minor)::text as recognized,sum(b.paid_minor)::text as paid,sum(b.due_minor)::text as due
      from ledger.expenses e join ledger.v_expense_balances b on b.store_id=e.store_id and b.expense_id=e.id where e.store_id=$1`,
      [f.identity.storeId],
    );
    expect(totals.rows).toEqual([{ recognized: '2000', paid: '2000', due: '0' }]);
  });

  it('S4F2-05 proves signed and zero opening Money, immutable corrections and zero P&L', async () => {
    const f = await attributionFixture();
    const negativeAccount = randomUUID();
    const zeroAccount = randomUUID();
    for (const id of [negativeAccount, zeroAccount])
      await db().admin.query(
        `insert into ledger.money_accounts(id,store_id,name,normalized_name,account_type,availability,status,operation_id)
       values($1::uuid,$2,$1::uuid::text,$1::uuid::text,'transfer','available','active',$3)`,
        [id, f.identity.storeId, randomUUID()],
      );
    const opening = (operationId: string, account: string, amount: string) =>
      request(server).post('/v1/owner-ledger/opening-balances').set(auth(f.identity)).send({
        operationId,
        moneyAccountId: account,
        amountMinor: amount,
        occurredAt: correctionAt,
      });
    const positiveId = randomUUID();
    const negativeId = randomUUID();
    const zeroId = randomUUID();
    const positive = await opening(positiveId, f.accountId, '1000').expect(201);
    const negative = await opening(negativeId, negativeAccount, '-500').expect(201);
    const zero = await opening(zeroId, zeroAccount, '0').expect(201);
    expect(zero.body).toMatchObject({ movements: [], ownerEntries: [] });
    const beforeReplay = await f.totals();
    expect(beforeReplay).toMatchObject({
      money: '500',
      money_facts: 2,
      owner_facts: 0,
      liability: '0',
      equity: '0',
      expenses: 0,
      payments: 0,
    });
    expect((await opening(zeroId, zeroAccount, '0').expect(201)).body).toEqual(zero.body);
    expect(await f.totals()).toEqual(beforeReplay);
    const reversal = await f.reverseOwner('opening-balances', positiveId).expect(201);
    expect(reversal.body).toMatchObject({
      ownerEntries: [],
      movements: [
        {
          reversalOfId: required((positive.body as OwnerLedgerMutationResponse).movements[0]).id,
          amountDeltaMinor: '-1000',
        },
      ],
    });
    const replacement = await request(server)
      .post(`/v1/owner-ledger/opening-balances/${negativeId}/replacement`)
      .set(auth(f.identity))
      .send({ operationId: randomUUID(), amountMinor: '-700', occurredAt: correctionAt })
      .expect(201);
    const replacementBody = replacement.body as AccountingCorrectionMutationResponse;
    expect(replacementBody.ownerEntries).toEqual([]);
    expect(replacementBody.movements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reversalOfId: required((negative.body as OwnerLedgerMutationResponse).movements[0]).id,
          amountDeltaMinor: '500',
        }),
        expect.objectContaining({ reversalOfId: null, amountDeltaMinor: '-700' }),
      ]),
    );
    const corrected = await f.totals();
    expect(corrected).toMatchObject({
      money: '-700',
      money_facts: 5,
      owner_facts: 0,
      liability: '0',
      equity: '0',
      expenses: 0,
    });
    for (const id of [f.accountId, negativeAccount])
      await opening(randomUUID(), id, '1')
        .expect(409)
        .expect(({ body }) =>
          expect(body).toMatchObject({ code: 'OPENING_BALANCE_ALREADY_EXISTS' }),
        );
    expect(await f.totals()).toEqual(corrected);
    const originals = await db().admin.query(
      `select account_id,amount_delta_minor::text,reversal_of_id from ledger.money_movements
      where store_id=$1 and movement_type='opening_balance' order by amount_delta_minor`,
      [f.identity.storeId],
    );
    expect(originals.rows).toEqual([
      { account_id: negativeAccount, amount_delta_minor: '-500', reversal_of_id: null },
      { account_id: f.accountId, amount_delta_minor: '1000', reversal_of_id: null },
    ]);
    const profit = await request(server)
      .get('/v1/reports/profit')
      .set(auth(f.identity))
      .query({ fromDate: '2026-10-01', toDate: '2026-10-31' })
      .expect(200);
    expect(profit.body).toMatchObject({ netSalesMinor: '0', expensesMinor: '0', profitMinor: '0' });
  });

  it('S4F2-07 reconciles one combined fixture across recognition, settlement, liquidity and profit reads', async () => {
    const f = await attributionFixture();
    const bankId = randomUUID();
    await db().admin.query(
      `insert into ledger.money_accounts(id,store_id,name,normalized_name,account_type,availability,status,operation_id)
      values($1,$2,'Combined bank','combined bank','transfer','available','active',$3)`,
      [bankId, f.identity.storeId, randomUUID()],
    );
    const read = (route: string, query: Record<string, string> = {}) =>
      request(server).get(`/v1/${route}`).set(auth(f.identity)).query(query).expect(200);
    const current = await read('dashboard');
    const today = (current.body as { businessDate: string }).businessDate;
    const todayAt = `${today}T12:00:00Z`;
    await f.postOwner('opening-balances', '5000').expect(201);
    await f.postOwner('contributions', '300').expect(201);
    await request(server)
      .post('/v1/money-transfers')
      .set(auth(f.identity))
      .send({
        operationId: randomUUID(),
        sourceAccountId: f.accountId,
        destinationAccountId: bankId,
        amountMinor: '700',
        occurredAt: correctionAt,
      })
      .expect(201);
    const due = await recognize('DUE', {
      identity: f.identity,
      category: null,
      amountMinor: '1000',
    });
    await pay(due.response.expense.id, {
      identity: f.identity,
      accountId: f.accountId,
      amountMinor: '300',
    });
    await pay(due.response.expense.id, {
      identity: f.identity,
      source: 'owner_pocket',
      amountMinor: '200',
    });
    await pay(due.response.expense.id, {
      identity: f.identity,
      accountId: f.accountId,
      amountMinor: '500',
    });
    await recognize('MONEY_PAID', {
      identity: f.identity,
      category: null,
      accountId: f.accountId,
      amountMinor: '100',
      at: todayAt,
    });
    await recognize('OWNER_FUNDED', {
      identity: f.identity,
      category: null,
      amountMinor: '50',
      at: todayAt,
    });
    const cancelled = await recognize('DUE', {
      identity: f.identity,
      category: null,
      amountMinor: '25',
      at: todayAt,
    });
    await request(server)
      .post(`/v1/expenses/${cancelled.operationId}/cancel`)
      .set(auth(f.identity))
      .send({ operationId: randomUUID(), occurredAt: todayAt, reason: 'Same-day correction' })
      .expect(201);
    const raw = await f.totals();
    expect(raw).toMatchObject({ money: '4400', liability: '250', equity: '300' });
    const balances = await db().admin.query(
      `select account_id,balance_minor::text from ledger.v_money_account_balances where store_id=$1`,
      [f.identity.storeId],
    );
    expect(balances.rows).toEqual(
      expect.arrayContaining([
        { account_id: f.accountId, balance_minor: '3700' },
        { account_id: bankId, balance_minor: '700' },
      ]),
    );
    const all = { fromDate: '2026-09-01', toDate: today };
    const september = { fromDate: '2026-09-01', toDate: '2026-09-30' };
    const october = { fromDate: '2026-10-01', toDate: '2026-10-31' };
    const dashboard = await read('dashboard');
    expect(dashboard.body).toMatchObject({
      today: { expensesRecognizedMinor: '150' },
      money: { totalMinor: '4400' },
    });
    const liquidity = await read('reports/liquidity');
    expect(liquidity.body).toMatchObject({
      totals: { filtered: { rowCount: 2, balanceMinor: '4400' } },
    });
    expect((await read('owner-ledger/position')).body).toEqual({
      storeOwesOwnerMinor: '250',
      ownerEquityMovementMinor: '300',
    });
    expect((await read('reports/profit', all)).body).toMatchObject({
      netSalesMinor: '0',
      expensesMinor: '1150',
      profitMinor: '-1150',
    });
    expect((await read('reports/profit', october)).body).toMatchObject({
      expensesMinor: '0',
      profitMinor: '0',
    });
    expect((await read('reports/expenses', september)).body).toMatchObject({
      totals: { filtered: { recognizedMinor: '1000', paidMinor: '1000', outstandingMinor: '0' } },
    });
    expect((await read('reports/money-movements', all)).body).toMatchObject({
      totals: { filtered: { inflowMinor: '6000', outflowMinor: '1600', netMinor: '4400' } },
    });
    for (const route of ['daily', 'monthly']) {
      expect((await read(`reports/${route}`, september)).body).toMatchObject({
        totals: { expensesRecognizedMinor: '1000', expensePaymentsMinor: '0' },
      });
      expect((await read(`reports/${route}`, october)).body).toMatchObject({
        totals: { expensesRecognizedMinor: '0', expensePaymentsMinor: '1000' },
      });
      expect(
        (await read(`reports/${route}`, { fromDate: today, toDate: today })).body,
      ).toMatchObject({ totals: { expensesRecognizedMinor: '150', expensePaymentsMinor: '150' } });
    }
    const todayMoney = await read('reports/money-movements', { fromDate: today, toDate: today });
    expect(todayMoney.body).toMatchObject({
      totals: { filtered: { outflowMinor: '100', netMinor: '-100' } },
    });
    const settled = await db().admin.query(
      `select sum(paid_minor)::text as paid,sum(due_minor)::text as due from ledger.v_expense_balances where store_id=$1`,
      [f.identity.storeId],
    );
    expect(settled.rows).toEqual([{ paid: '1150', due: '0' }]);
  });

  it('cancels a DUE Expense immutably and exposes correction lineage', async () => {
    const original = await recognize('DUE');
    const before = await domainCounts();
    const correctionOperationId = randomUUID();
    const result = await cancelExpense(original.operationId, correctionOperationId).expect(201);
    const correction = result.body as ExpenseRecognitionCorrectionResponse;
    expect(correction).toMatchObject({
      aggregate: 'expense',
      intent: 'cancel',
      reason: 'Incorrect Expense',
      target: { expenseId: original.response.expense.id, status: 'cancelled' },
      reversal: { originalAmountMinor: '500', amountDeltaMinor: '-500' },
      replacement: null,
    });
    expect(correction.reversal.moneyMovement).toBeNull();
    expect(correction.reversal.ownerLedgerEntry).toBeNull();
    expect(await settlement(original.response.expense.id)).toBeNull();
    const detail = await request(server)
      .get(`/v1/expenses/${original.response.expense.id}`)
      .set(auth())
      .expect(200);
    expect(detail.body).toMatchObject({
      id: original.response.expense.id,
      status: 'cancelled',
      paidMinor: '0',
      outstandingMinor: '0',
      currentActiveId: null,
      correction: { type: 'cancel', reason: 'Incorrect Expense' },
    });
    expect(await domainCounts()).toEqual(before);

    const correctionReplay = await cancelExpense(
      original.operationId,
      correctionOperationId,
    ).expect(201);
    expect(correctionReplay.body).toEqual(result.body);
    await request(server)
      .post(`/v1/expenses/${original.operationId}/cancel`)
      .set(auth())
      .send({
        operationId: correctionOperationId,
        occurredAt: correctionAt,
        reason: 'Changed correction identity',
      })
      .expect(409)
      .expect(({ body }) => expect(body).toMatchObject({ code: 'OPERATION_ID_CONFLICT' }));

    const originalReplay = await request(server)
      .post('/v1/expenses')
      .set(auth())
      .send(original.requestBody)
      .expect(201);
    expect(originalReplay.body).toEqual(original.response);
  });

  it('cancels MONEY_PAID bigint recognition through the exact archived account', async () => {
    const amount = '9007199254740993';
    const original = await recognize('MONEY_PAID', { amountMinor: amount });
    const replacementTarget = await recognize('DUE');
    expect(await balance(accountIds.cash)).toBe(`-${amount}`);
    await db().admin.query(
      `update ledger.money_accounts set status='archived',archived_at=clock_timestamp()
       where store_id=$1 and id=$2`,
      [ownerA.storeId, accountIds.cash],
    );
    try {
      await editExpense(
        replacementTarget.operationId,
        dueReplacement('100', { mode: 'MONEY_PAID', accountId: accountIds.cash }),
      )
        .expect(409)
        .expect(({ body }) => expect(body).toMatchObject({ code: 'MONEY_ACCOUNT_UNAVAILABLE' }));
      const result = await cancelExpense(original.operationId).expect(201);
      const correction = result.body as ExpenseRecognitionCorrectionResponse;
      expect(correction.reversal.moneyMovement).toMatchObject({
        accountId: accountIds.cash,
        amountDeltaMinor: amount,
        reversalOfId: original.response.moneyMovement?.id,
      });
      expect(await balance(accountIds.cash)).toBe('0');
      const internal = await cancelPayment(
        original.response.payment?.operationId ?? randomUUID(),
      ).expect(404);
      expect(internal.body).toMatchObject({ code: 'EXPENSE_CORRECTION_TARGET_NOT_FOUND' });
      const replacementTargetRow = await db().admin.query<{ status: string }>(
        `select status from ledger.expenses where store_id=$1 and id=$2`,
        [ownerA.storeId, replacementTarget.response.expense.id],
      );
      expect(replacementTargetRow.rows[0]).toEqual({ status: 'posted' });
    } finally {
      await db().admin.query(
        `update ledger.money_accounts set status='active',archived_at=null
         where store_id=$1 and id=$2`,
        [ownerA.storeId, accountIds.cash],
      );
    }
  });

  it('cancels OWNER_FUNDED recognition with exact Owner reversal and no Money effect', async () => {
    const original = await recognize('OWNER_FUNDED', { amountMinor: '700' });
    const moneyBefore = await balance(accountIds.cash);
    expect(await ownerLiability()).toBe('700');
    const result = await cancelExpense(original.operationId).expect(201);
    const correction = result.body as ExpenseRecognitionCorrectionResponse;
    expect(correction.reversal.moneyMovement).toBeNull();
    expect(correction.reversal.ownerLedgerEntry).toMatchObject({
      ownerLiabilityDeltaMinor: '-700',
      reversalOfId: original.response.ownerLedgerEntry?.id,
    });
    expect(await ownerLiability()).toBe('0');
    expect(await balance(accountIds.cash)).toBe(moneyBefore);
  });

  it('replaces recognition across modes and rejects active Payment dependency and archived Category', async () => {
    const due = await recognize('DUE');
    const replacementOperation = randomUUID();
    const edited = await editExpense(
      due.operationId,
      dueReplacement('450', { mode: 'MONEY_PAID' }),
      replacementOperation,
    ).expect(201);
    const correction = edited.body as ExpenseRecognitionCorrectionResponse;
    expect(correction.replacement).toMatchObject({
      operationId: replacementOperation,
      mode: 'MONEY_PAID',
      expense: { amountMinor: '450' },
      moneyMovement: { amountDeltaMinor: '-450', accountId: accountIds.bank },
    });
    const oldDetail = await request(server)
      .get(`/v1/expenses/${due.response.expense.id}`)
      .set(auth())
      .expect(200);
    expect(oldDetail.body).toMatchObject({
      status: 'cancelled',
      currentActiveId: correction.replacement?.expense.id,
      correction: { type: 'replace', replacementId: correction.replacement?.expense.id },
    });

    const dependent = await recognize('DUE');
    const payment = await pay(dependent.response.expense.id, { amountMinor: '100' });
    await cancelExpense(dependent.operationId)
      .expect(409)
      .expect(({ body }) =>
        expect(body).toMatchObject({ code: 'EXPENSE_CORRECTION_ACTIVE_PAYMENT_DEPENDENCY' }),
      );
    await cancelPayment(payment.operationId).expect(201);
    await cancelExpense(dependent.operationId).expect(201);

    const archived = await recognize('DUE');
    await db().admin.query(
      `update ledger.expense_categories set status='archived' where store_id=$1 and id=$2`,
      [ownerA.storeId, categoryId],
    );
    try {
      await editExpense(archived.operationId, dueReplacement('500', { category: categoryId }))
        .expect(409)
        .expect(({ body }) => expect(body).toMatchObject({ code: 'EXPENSE_CATEGORY_UNAVAILABLE' }));
      await cancelExpense(archived.operationId).expect(201);
    } finally {
      await db().admin.query(
        `update ledger.expense_categories set status='active' where store_id=$1 and id=$2`,
        [ownerA.storeId, categoryId],
      );
    }
  });

  it('Stage 3B B02 executes all approved recognition-mode transitions through one linear active leaf', async () => {
    const cashBefore = await balance(accountIds.cash);
    const bankBefore = await balance(accountIds.bank);
    const ownerBefore = await ownerLiability();

    const due = await recognize('DUE', { amountMinor: '220' });
    const dueToOwnerOperation = randomUUID();
    const dueToOwner = await editExpense(
      due.operationId,
      dueReplacement('220', { mode: 'OWNER_FUNDED' }),
      dueToOwnerOperation,
    ).expect(201);
    expect((dueToOwner.body as ExpenseRecognitionCorrectionResponse).replacement).toMatchObject({
      mode: 'OWNER_FUNDED',
      ownerLedgerEntry: { ownerLiabilityDeltaMinor: '220' },
      moneyMovement: null,
    });

    const money = await recognize('MONEY_PAID', {
      amountMinor: '500',
      accountId: accountIds.cash,
    });
    const moneyToDueOperation = randomUUID();
    const moneyToDue = await editExpense(
      money.operationId,
      dueReplacement('400', { mode: 'DUE' }),
      moneyToDueOperation,
    ).expect(201);
    expect(moneyToDue.body).toMatchObject({
      reversal: { moneyMovement: { accountId: accountIds.cash, amountDeltaMinor: '500' } },
      replacement: { mode: 'DUE', expense: { amountMinor: '400' }, moneyMovement: null },
    });

    const dueToMoneyOperation = randomUUID();
    const dueToMoney = await editExpense(
      moneyToDueOperation,
      dueReplacement('300', { mode: 'MONEY_PAID', accountId: accountIds.bank }),
      dueToMoneyOperation,
    ).expect(201);
    const finalMoneyReplacement = dueToMoney.body as ExpenseRecognitionCorrectionResponse;
    expect(finalMoneyReplacement).toMatchObject({
      reversal: { moneyMovement: null, ownerLedgerEntry: null },
      replacement: {
        mode: 'MONEY_PAID',
        expense: { amountMinor: '300' },
        moneyMovement: { accountId: accountIds.bank, amountDeltaMinor: '-300' },
      },
    });
    await cancelExpense(money.operationId).expect(409);
    await cancelExpense(moneyToDueOperation).expect(409);
    const originalMoneyDetail = await request(server)
      .get(`/v1/expenses/${money.response.expense.id}`)
      .set(auth())
      .expect(200);
    expect(originalMoneyDetail.body).toMatchObject({
      status: 'cancelled',
      currentActiveId: finalMoneyReplacement.replacement?.expense.id,
    });

    const owner = await recognize('OWNER_FUNDED', { amountMinor: '444' });
    const ownerToMoney = await editExpense(
      owner.operationId,
      dueReplacement('333', { mode: 'MONEY_PAID', accountId: accountIds.cash }),
    ).expect(201);
    expect(ownerToMoney.body).toMatchObject({
      reversal: { ownerLedgerEntry: { ownerLiabilityDeltaMinor: '-444' } },
      replacement: {
        mode: 'MONEY_PAID',
        moneyMovement: { accountId: accountIds.cash, amountDeltaMinor: '-333' },
      },
    });

    expect(await balance(accountIds.cash)).toBe((BigInt(cashBefore) - 333n).toString());
    expect(await balance(accountIds.bank)).toBe((BigInt(bankBefore) - 300n).toString());
    expect(await ownerLiability()).toBe((BigInt(ownerBefore) + 220n).toString());
  });

  it('Stage 3B B02 preserves one recognition through full settlement and payment-correction lifecycles', async () => {
    const expense = await recognize('DUE', { amountMinor: '500' });
    const expenseCountBefore = await db().admin.query<{ count: number }>(
      `select count(*)::integer as count from ledger.expenses where store_id=$1`,
      [ownerA.storeId],
    );
    const first = await pay(expense.response.expense.id, { amountMinor: '200' });
    const second = await pay(expense.response.expense.id, {
      amountMinor: '300',
      accountId: accountIds.bank,
    });
    expect(await settlement(expense.response.expense.id)).toEqual({ paid: '500', due: '0' });

    const cancelledSecond = await cancelPayment(second.operationId).expect(201);
    expect(cancelledSecond.body).toMatchObject({
      reversal: { expenseRecognitionDeltaMinor: '0' },
    });
    expect(await settlement(expense.response.expense.id)).toEqual({ paid: '200', due: '300' });

    const replacement = await pay(expense.response.expense.id, {
      amountMinor: '250',
      accountId: accountIds.bank,
    });
    expect(replacement.response.settlement).toEqual({
      recognizedAmountMinor: '500',
      settledBeforeMinor: '200',
      settledAfterMinor: '450',
      outstandingBeforeMinor: '300',
      outstandingAfterMinor: '50',
    });
    expect(await settlement(expense.response.expense.id)).toEqual({ paid: '450', due: '50' });

    const recognition = await db().admin.query<{
      amount: string;
      paidTotal: string;
      count: number;
      activePayments: number;
      historicalPayments: number;
    }>(
      `select e.amount_minor::text as amount, e.paid_total_minor::text as "paidTotal",
         (select count(*)::integer from ledger.expenses x where x.store_id=e.store_id) as count,
         (select count(*)::integer from ledger.expense_payments p
          where p.store_id=e.store_id and p.expense_id=e.id and p.status='posted') as "activePayments",
         (select count(*)::integer from ledger.expense_payments p
          where p.store_id=e.store_id and p.expense_id=e.id) as "historicalPayments"
       from ledger.expenses e where e.store_id=$1 and e.id=$2`,
      [ownerA.storeId, expense.response.expense.id],
    );
    expect(recognition.rows[0]).toEqual({
      amount: '500',
      paidTotal: '0',
      count: expenseCountBefore.rows[0]?.count,
      activePayments: 2,
      historicalPayments: 3,
    });

    const correctionSequence = await recognize('DUE', { amountMinor: '500' });
    const paymentA = await pay(correctionSequence.response.expense.id, { amountMinor: '200' });
    const paymentB = await pay(correctionSequence.response.expense.id, { amountMinor: '100' });
    await cancelPayment(paymentA.operationId).expect(201);
    expect(await settlement(correctionSequence.response.expense.id)).toEqual({
      paid: '100',
      due: '400',
    });
    const replaced = await editPayment(
      paymentB.operationId,
      correctionSequence.response.expense.id,
      { amountMinor: '250' },
    ).expect(201);
    expect((replaced.body as ExpensePaymentCorrectionResponse).reversal).toMatchObject({
      expenseRecognitionDeltaMinor: '0',
    });
    expect(await settlement(correctionSequence.response.expense.id)).toEqual({
      paid: '250',
      due: '250',
    });
    expect(first.response.settlement.recognizedAmountMinor).toBe('500');
  });

  it('cancels an earlier Money Payment while a later Payment remains active', async () => {
    const expense = await recognize('DUE');
    const first = await pay(expense.response.expense.id, { amountMinor: '200' });
    await pay(expense.response.expense.id, { amountMinor: '300', accountId: accountIds.bank });
    const result = await cancelPayment(first.operationId).expect(201);
    const correction = result.body as ExpensePaymentCorrectionResponse;
    expect(correction.reversal).toMatchObject({
      expenseRecognitionDeltaMinor: '0',
      moneyMovement: {
        amountDeltaMinor: '200',
        reversalOfId: first.response.moneyMovement?.id,
      },
    });
    expect(await settlement(expense.response.expense.id)).toEqual({ paid: '300', due: '200' });
    const history = await request(server)
      .get(`/v1/expenses/${expense.response.expense.id}/payments`)
      .set(auth())
      .expect(200);
    expect(history.body).toMatchObject({ settledMinor: '300', outstandingMinor: '200' });
    expect(
      (history.body as { items: { status: string }[] }).items.map((item) => item.status).sort(),
    ).toEqual(['cancelled', 'posted']);
  });

  it('cancels Owner Payment and replaces Money and Owner funding atomically', async () => {
    const expense = await recognize('DUE', { amountMinor: '600' });
    const ownerPayment = await pay(expense.response.expense.id, {
      source: 'owner_pocket',
      amountMinor: '200',
    });
    const ownerCancel = await cancelPayment(ownerPayment.operationId).expect(201);
    expect((ownerCancel.body as ExpensePaymentCorrectionResponse).reversal).toMatchObject({
      moneyMovement: null,
      ownerLedgerEntry: { ownerLiabilityDeltaMinor: '-200' },
    });

    const moneyPayment = await pay(expense.response.expense.id, { amountMinor: '200' });
    const moneyToOwner = await editPayment(moneyPayment.operationId, expense.response.expense.id, {
      amountMinor: '150',
      source: 'owner_pocket',
    }).expect(201);
    expect((moneyToOwner.body as ExpensePaymentCorrectionResponse).replacement).toMatchObject({
      payment: { paymentSource: 'owner_pocket', amountMinor: '150' },
      moneyMovement: null,
      ownerLedgerEntry: { ownerLiabilityDeltaMinor: '150' },
    });
    expect(await settlement(expense.response.expense.id)).toEqual({ paid: '150', due: '450' });

    const ownerOperation = (moneyToOwner.body as ExpensePaymentCorrectionResponse).operationId;
    const ownerToMoney = await editPayment(ownerOperation, expense.response.expense.id, {
      amountMinor: '100',
      source: 'money_account',
      accountId: accountIds.bank,
    }).expect(201);
    expect((ownerToMoney.body as ExpensePaymentCorrectionResponse).replacement).toMatchObject({
      payment: { paymentSource: 'money_account', amountMinor: '100' },
      moneyMovement: { accountId: accountIds.bank, amountDeltaMinor: '-100' },
    });
  });

  it('rolls back an over-replacement and exact-replays correction and original operations', async () => {
    const expense = await recognize('DUE');
    const first = await pay(expense.response.expense.id, { amountMinor: '200' });
    await pay(expense.response.expense.id, { amountMinor: '300' });
    const correctionOperation = randomUUID();
    const failed = await editPayment(first.operationId, expense.response.expense.id, {
      operationId: correctionOperation,
      amountMinor: '250',
    }).expect(409);
    expect(failed.body).toMatchObject({ code: 'EXPENSE_PAYMENT_EXCEEDS_OUTSTANDING' });
    expect(await settlement(expense.response.expense.id)).toEqual({ paid: '500', due: '0' });
    const paymentRow = await db().admin.query<{ status: string }>(
      `select status from ledger.expense_payments where store_id=$1 and id=$2`,
      [ownerA.storeId, first.response.payment.id],
    );
    expect(paymentRow.rows[0]).toEqual({ status: 'posted' });
    const repeated = await editPayment(first.operationId, expense.response.expense.id, {
      operationId: correctionOperation,
      amountMinor: '250',
    }).expect(409);
    const failedBody = failed.body as { code: string; message: string };
    expect(repeated.body).toMatchObject({
      code: failedBody.code,
      message: failedBody.message,
      statusCode: 409,
    });

    const originalReplay = await request(server)
      .post(`/v1/expenses/${expense.response.expense.id}/payments`)
      .set(auth())
      .send({
        operationId: first.operationId,
        paymentSource: 'money_account',
        moneyAccountId: accountIds.cash,
        amountMinor: '200',
        occurredAt: correctionAt,
        notes: 'S16.4 payment fixture',
      })
      .expect(201);
    expect(originalReplay.body).toEqual(first.response);
  });

  it('uses current correction period, fails closed cross-Store/read_only, and preserves history', async () => {
    const historical = await recognize('DUE');
    await db().admin.query(
      `update ledger.accounting_periods set status='closed',closed_at=clock_timestamp()
       where store_id=$1 and id=$2`,
      [ownerA.storeId, historical.response.accountingPeriodId],
    );
    try {
      const correction = await cancelExpense(historical.operationId).expect(201);
      expect((correction.body as ExpenseRecognitionCorrectionResponse).accountingPeriodId).not.toBe(
        historical.response.accountingPeriodId,
      );
      const row = await db().admin.query<{ periodId: string }>(
        `select accounting_period_id as "periodId" from ledger.expenses where id=$1`,
        [historical.response.expense.id],
      );
      expect(row.rows[0]?.periodId).toBe(historical.response.accountingPeriodId);
    } finally {
      await db().admin.query(
        `update ledger.accounting_periods set status='open',closed_at=null
         where store_id=$1 and id=$2`,
        [ownerA.storeId, historical.response.accountingPeriodId],
      );
    }

    const closedCorrectionPeriod = await recognize('DUE');
    const correctionPeriod = await db().admin.query<{ id: string }>(
      `select id from ledger.accounting_periods
       where store_id=$1 and period_year=2026 and period_month=10`,
      [ownerA.storeId],
    );
    const correctionPeriodId = correctionPeriod.rows[0]?.id;
    if (!correctionPeriodId) throw new Error('Expected current correction period.');
    await db().admin.query(
      `update ledger.accounting_periods set status='closed',closed_at=clock_timestamp()
       where store_id=$1 and id=$2`,
      [ownerA.storeId, correctionPeriodId],
    );
    try {
      await cancelExpense(closedCorrectionPeriod.operationId)
        .expect(409)
        .expect(({ body }) =>
          expect(body).toMatchObject({ code: 'ACCOUNTING_PERIOD_NOT_POSTING_ELIGIBLE' }),
        );
      const row = await db().admin.query<{ status: string }>(
        `select status from ledger.expenses where store_id=$1 and id=$2`,
        [ownerA.storeId, closedCorrectionPeriod.response.expense.id],
      );
      expect(row.rows[0]).toEqual({ status: 'posted' });
    } finally {
      await db().admin.query(
        `update ledger.accounting_periods set status='open',closed_at=null
         where store_id=$1 and id=$2`,
        [ownerA.storeId, correctionPeriodId],
      );
    }

    const foreign = await recognize('DUE', { identity: ownerB, category: null });
    await cancelExpense(foreign.operationId)
      .expect(404)
      .expect(({ body }) =>
        expect(body).toMatchObject({ code: 'EXPENSE_CORRECTION_TARGET_NOT_FOUND' }),
      );

    const readOnly = await recognize('DUE');
    await db().admin.query(`update ledger.stores set status='read_only' where id=$1`, [
      ownerA.storeId,
    ]);
    try {
      await cancelExpense(readOnly.operationId).expect(403);
    } finally {
      await db().admin.query(`update ledger.stores set status='active' where id=$1`, [
        ownerA.storeId,
      ]);
    }
  });

  it('serializes correction races and correction versus new Payment without branching', async () => {
    const expense = await recognize('DUE');
    const race = await Promise.all([
      cancelExpense(expense.operationId),
      request(server)
        .post(`/v1/expenses/${expense.response.expense.id}/payments`)
        .set(auth())
        .send({
          operationId: randomUUID(),
          paymentSource: 'money_account',
          moneyAccountId: accountIds.cash,
          amountMinor: '100',
          occurredAt: correctionAt,
          notes: 'Race Payment',
        }),
    ]);
    expect(race.map((result) => result.status).sort()).toEqual([201, 409]);

    const expenseReplacementRace = await recognize('DUE');
    const replacementAndPayment = await Promise.all([
      editExpense(expenseReplacementRace.operationId, dueReplacement('400')),
      request(server)
        .post(`/v1/expenses/${expenseReplacementRace.response.expense.id}/payments`)
        .set(auth())
        .send({
          operationId: randomUUID(),
          paymentSource: 'money_account',
          moneyAccountId: accountIds.cash,
          amountMinor: '100',
          occurredAt: correctionAt,
          notes: 'Replacement race Payment',
        }),
    ]);
    expect(replacementAndPayment.map((result) => result.status).sort()).toEqual([201, 409]);

    const paymentExpense = await recognize('DUE');
    const payment = await pay(paymentExpense.response.expense.id, { amountMinor: '100' });
    const competing = await Promise.all([
      cancelPayment(payment.operationId),
      editPayment(payment.operationId, paymentExpense.response.expense.id, {
        amountMinor: '90',
      }),
    ]);
    expect(competing.map((result) => result.status).sort()).toEqual([201, 409]);

    const replacementRace = await recognize('DUE');
    const replacements = await Promise.all([
      editExpense(replacementRace.operationId, dueReplacement('400')),
      editExpense(replacementRace.operationId, dueReplacement('300')),
    ]);
    expect(replacements.map((result) => result.status).sort()).toEqual([201, 409]);

    const cancelPaymentRaceExpense = await recognize('DUE', { amountMinor: '300' });
    const cancelPaymentRaceTarget = await pay(cancelPaymentRaceExpense.response.expense.id, {
      amountMinor: '100',
    });
    const cancelAndPay = await Promise.all([
      cancelPayment(cancelPaymentRaceTarget.operationId),
      request(server)
        .post(`/v1/expenses/${cancelPaymentRaceExpense.response.expense.id}/payments`)
        .set(auth())
        .send({
          operationId: randomUUID(),
          paymentSource: 'money_account',
          moneyAccountId: accountIds.bank,
          amountMinor: '300',
          occurredAt: correctionAt,
          notes: 'Payment correction race',
        }),
    ]);
    expect(cancelAndPay[0].status).toBe(201);
    expect([201, 409]).toContain(cancelAndPay[1].status);
    const cancelRaceSettlement = await settlement(cancelPaymentRaceExpense.response.expense.id);
    expect(['0', '300']).toContain(cancelRaceSettlement?.paid);
    expect(BigInt(cancelRaceSettlement?.paid ?? '-1')).toBeLessThanOrEqual(300n);

    const replacePaymentRaceExpense = await recognize('DUE', { amountMinor: '300' });
    const replacePaymentRaceTarget = await pay(replacePaymentRaceExpense.response.expense.id, {
      amountMinor: '100',
    });
    const replaceAndPay = await Promise.all([
      editPayment(
        replacePaymentRaceTarget.operationId,
        replacePaymentRaceExpense.response.expense.id,
        { amountMinor: '250' },
      ),
      request(server)
        .post(`/v1/expenses/${replacePaymentRaceExpense.response.expense.id}/payments`)
        .set(auth())
        .send({
          operationId: randomUUID(),
          paymentSource: 'money_account',
          moneyAccountId: accountIds.cash,
          amountMinor: '200',
          occurredAt: correctionAt,
          notes: 'Payment replacement race',
        }),
    ]);
    expect(replaceAndPay.map((result) => result.status).sort()).toEqual([201, 409]);
    const replacementRaceSettlement = await settlement(
      replacePaymentRaceExpense.response.expense.id,
    );
    expect(BigInt(replacementRaceSettlement?.paid ?? '-1')).toBeLessThanOrEqual(300n);
  });

  it('serializes shared Money Account and Owner Ledger correction resources', async () => {
    const moneyBefore = await balance(accountIds.bank);
    const moneyA = await recognize('MONEY_PAID', {
      amountMinor: '101',
      accountId: accountIds.bank,
    });
    const moneyB = await recognize('MONEY_PAID', {
      amountMinor: '202',
      accountId: accountIds.bank,
    });
    const moneyCorrections = await Promise.all([
      cancelExpense(moneyA.operationId),
      cancelExpense(moneyB.operationId),
    ]);
    expect(moneyCorrections.map((result) => result.status)).toEqual([201, 201]);
    expect(await balance(accountIds.bank)).toBe(moneyBefore);

    const ownerBefore = await ownerLiability();
    const ownerAExpense = await recognize('OWNER_FUNDED', { amountMinor: '303' });
    const ownerBExpense = await recognize('OWNER_FUNDED', { amountMinor: '404' });
    const ownerCorrections = await Promise.all([
      cancelExpense(ownerAExpense.operationId),
      cancelExpense(ownerBExpense.operationId),
    ]);
    expect(ownerCorrections.map((result) => result.status)).toEqual([201, 201]);
    expect(await ownerLiability()).toBe(ownerBefore);
    expect(await domainCounts()).toEqual({ customers: 0, suppliers: 0, inventory: 0, sales: 0 });
  });

  it('commits one concurrent same correction and rolls back an unexpected completion failure', async () => {
    const same = await recognize('DUE');
    const operationId = randomUUID();
    const concurrent = await Promise.all([
      cancelExpense(same.operationId, operationId),
      cancelExpense(same.operationId, operationId),
    ]);
    expect(concurrent.map((result) => result.status)).toEqual([201, 201]);
    expect(concurrent[0].body).toEqual(concurrent[1].body);

    if (!app) throw new Error('S16.4 application is unavailable for fault injection.');
    const rollback = await recognize('MONEY_PAID');
    const repository = app.get<{ completeApplied: (...args: unknown[]) => Promise<void> }>(
      ExpenseCorrectionRepository,
    );
    const completion = jest
      .spyOn(repository, 'completeApplied')
      .mockRejectedValueOnce(new Error('S16.4 completion fault'));
    const before = await balance(accountIds.cash);
    try {
      await cancelExpense(rollback.operationId).expect(500);
    } finally {
      completion.mockRestore();
    }
    const row = await db().admin.query<{ status: string; claims: number; reversals: number }>(
      `select e.status,
        (select count(*)::integer from sync.processed_operations o
         where o.store_id=e.store_id and o.action like 'expenses.%'
           and o.response_body ->> 'targetOperationId'=$3) claims,
        (select count(*)::integer from ledger.money_movements r
         where r.store_id=e.store_id and r.reversal_of_id=$4) reversals
       from ledger.expenses e where e.store_id=$1 and e.id=$2`,
      [
        ownerA.storeId,
        rollback.response.expense.id,
        rollback.operationId,
        rollback.response.moneyMovement?.id,
      ],
    );
    expect(row.rows[0]).toEqual({ status: 'posted', claims: 0, reversals: 0 });
    expect(await balance(accountIds.cash)).toBe(before);
  });
});
