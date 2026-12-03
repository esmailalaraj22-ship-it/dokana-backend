// Shared reference importer extracted from the S19.4 integration proof.
// This is a test/reference consumer, not a production Flutter implementation.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bootstrapChecksum, canonicalBootstrapJson } from '../src/sync/bootstrap-canonical-json';
import type {
  BootstrapJsonValue,
  BootstrapManifest,
  BootstrapPage,
  BootstrapRecord,
} from '../src/sync/bootstrap.types';
import type { ChangePullResponse } from '../src/sync/change-pull.types';

const sqliteReferenceRoot = resolve(process.cwd(), 'database/reference/backend_database_reference');
const sqliteBaseSchema = readFileSync(
  join(sqliteReferenceRoot, 'sqlite_shop_ledger_schema_v1_1.sql'),
  'utf8',
);
const sqliteSettingsPatch = readFileSync(
  join(sqliteReferenceRoot, 'sqlite_v1_2_settings_patch.sql'),
  'utf8',
);
const sqliteSyncParityPatch = readFileSync(
  join(sqliteReferenceRoot, 'sqlite_v1_3_sync_parity_patch.sql'),
  'utf8',
);
const sqliteHistoricalReplicationPatch = readFileSync(
  join(sqliteReferenceRoot, 'sqlite_v1_4_historical_replication_patch.sql'),
  'utf8',
);

const sqliteCorrectionHistoryPatch = readFileSync(
  join(sqliteReferenceRoot, 'sqlite_v1_5_expense_correction_history_patch.sql'),
  'utf8',
);

const sqliteInventoryReplicationPatch = readFileSync(
  join(sqliteReferenceRoot, 'sqlite_v1_6_inventory_replication_patch.sql'),
  'utf8',
);

export function referenceText(value: unknown): string {
  if (value !== null && typeof value === 'object') throw new Error('REFERENCE_SCALAR_REQUIRED');
  return String(value);
}

type SqliteValue = null | number | bigint | string;

interface SqliteColumn {
  name: string;
  type: string;
}

export function bootstrapPageKey(datasetId: string, pageNumber: number): string {
  return `${datasetId}:${pageNumber.toString()}`;
}

function bootstrapDatasetChecksum(pageChecksums: readonly string[]): string {
  const hash = createHash('sha256');
  for (const checksum of pageChecksums) hash.update(checksum).update('\n');
  return hash.digest('hex');
}

export function assertBootstrapCompatibility(
  manifest: BootstrapManifest,
  supportedSchema = 10600,
): void {
  const compatibility = manifest as {
    bootstrapVersion: number;
    protocolVersion: number;
    changeFeedVersion: number;
    sqliteSchemaVersion: number;
  };
  if (
    compatibility.sqliteSchemaVersion !== supportedSchema ||
    compatibility.bootstrapVersion !== 2 ||
    compatibility.protocolVersion !== 2 ||
    compatibility.changeFeedVersion !== 2
  ) {
    throw new Error('BOOTSTRAP_SCHEMA_UNSUPPORTED');
  }
}

export function verifyBootstrapDownload(
  manifest: BootstrapManifest,
  pages: ReadonlyMap<string, BootstrapPage>,
): void {
  assertBootstrapCompatibility(manifest);
  const { manifestChecksum, ...manifestCore } = manifest;
  if (bootstrapChecksum(manifestCore as unknown as BootstrapJsonValue) !== manifestChecksum) {
    throw new Error('BOOTSTRAP_MANIFEST_CHECKSUM_MISMATCH');
  }

  for (const dataset of manifest.datasets) {
    const pageChecksums: string[] = [];
    let recordCount = 0;
    for (let pageNumber = 1; pageNumber <= dataset.pageCount; pageNumber += 1) {
      const page = pages.get(bootstrapPageKey(dataset.id, pageNumber));
      if (!page) throw new Error('BOOTSTRAP_PAGE_MISSING');
      const { checksum, ...pageCore } = page;
      if (
        bootstrapChecksum(pageCore) !== checksum ||
        page.sessionId !== manifest.sessionId ||
        page.snapshotId !== manifest.snapshotId ||
        page.datasetId !== dataset.id ||
        page.pageNumber !== pageNumber ||
        page.recordCount !== page.records.length
      ) {
        throw new Error('BOOTSTRAP_PAGE_CHECKSUM_MISMATCH');
      }
      pageChecksums.push(checksum);
      recordCount += page.recordCount;
    }
    if (
      recordCount !== dataset.recordCount ||
      bootstrapDatasetChecksum(pageChecksums) !== dataset.checksum
    ) {
      throw new Error('BOOTSTRAP_DATASET_CHECKSUM_MISMATCH');
    }
  }
}

export function createCurrentSqliteDatabase(
  databasePath: string,
  version: 10300 | 10400 | 10500 | 10600 = 10600,
): DatabaseSync {
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(sqliteBaseSchema);
    database.exec(sqliteSettingsPatch);
    database.exec(sqliteSyncParityPatch);
    if (version >= 10400) database.exec(sqliteHistoricalReplicationPatch);
    if (version >= 10500) database.exec(sqliteCorrectionHistoryPatch);
    if (version === 10600) database.exec(sqliteInventoryReplicationPatch);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function toSqliteValue(value: BootstrapJsonValue, columnType: string): SqliteValue {
  if (value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return canonicalBootstrapJson(value);
  if (columnType.toUpperCase() !== 'INTEGER') return value;
  if (/^-?\d+$/.test(value)) return BigInt(value);
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new Error('BOOTSTRAP_INTEGER_NOT_REPRESENTABLE');
  return BigInt(timestamp);
}

export function insertBootstrapRecord(
  database: DatabaseSync,
  datasetId: string,
  record: BootstrapRecord,
  historicalReplication = false,
): void {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(datasetId)) {
    throw new Error('BOOTSTRAP_DATASET_IDENTIFIER_INVALID');
  }
  const columns = database
    .prepare(`select name, type from pragma_table_info(?) order by cid`)
    .all(datasetId) as unknown as SqliteColumn[];
  if (columns.length === 0) throw new Error('BOOTSTRAP_SQLITE_DATASET_MISSING');
  const columnByName = new Map(columns.map((column) => [column.name, column]));
  if (datasetId === 'inventory_movements' || datasetId === 'stock_balances') {
    if (Object.keys(record).some((name) => !columnByName.has(name)))
      throw new Error('INVENTORY_REPRESENTATION_FIELD_LOSS');
    if (datasetId === 'inventory_movements') {
      const quantity = BigInt(referenceText(record.selected_quantity_milli));
      const numerator = BigInt(referenceText(record.factor_num));
      const denominator = BigInt(referenceText(record.factor_den));
      const delta = BigInt(referenceText(record.quantity_delta_milli));
      if (denominator <= 0n || quantity * numerator !== (delta < 0n ? -delta : delta) * denominator)
        throw new Error('INVENTORY_REPRESENTATION_QUANTITY_INVALID');
    }
  }
  const selected = Object.keys(record).filter((name) => columnByName.has(name));
  if (selected.length === 0) throw new Error('BOOTSTRAP_SQLITE_RECORD_NOT_REPRESENTABLE');
  const quotedColumns = selected.map((name) => `"${name}"`).join(', ');
  const placeholders = selected.map(() => '?').join(', ');
  const values = selected.map((name) =>
    toSqliteValue(record[name] ?? null, columnByName.get(name)?.type ?? ''),
  );
  try {
    const target =
      historicalReplication &&
      (datasetId === 'inventory_movements' || datasetId === 'stock_balances')
        ? `replicated_${datasetId}_v106`
        : historicalReplication && datasetId === 'money_movements'
          ? 'bootstrap_money_history_v104'
          : datasetId;
    database
      .prepare(`insert into "${target}" (${quotedColumns}) values (${placeholders})`)
      .run(...values);
  } catch (cause) {
    throw new Error(
      `BOOTSTRAP_SQLITE_IMPORT_FAILED:${datasetId}:${referenceText(record.id ?? record.store_id)}`,
      { cause },
    );
  }
}

export function activateBootstrapInSqlite(
  databasePath: string,
  manifest: BootstrapManifest,
  pages: ReadonlyMap<string, BootstrapPage>,
): void {
  // A legacy consumer cannot load this contract into a 10300 replica.
  assertBootstrapCompatibility(manifest);
  const database = createCurrentSqliteDatabase(databasePath);
  try {
    database.exec('begin immediate');
    // Staging is one atomic transaction. Forward and reversal references need
    // not follow UUID/dataset order; all FKs remain enabled and are validated
    // below and at COMMIT before the database/cursor can become active.
    database.exec('pragma defer_foreign_keys = on');
    database
      .prepare(
        `insert into local_dataset_state(
           singleton_id, store_id, device_id, dataset_id, bootstrap_generation_id,
           snapshot_id, protocol_version, change_feed_version, dataset_status, started_at,
           checksum_manifest_json
         ) values (1, ?, ?, ?, ?, ?, ?, ?, 'staging', ?, ?)`,
      )
      .run(
        manifest.storeId,
        manifest.deviceId,
        manifest.datasetId,
        manifest.bootstrapGenerationId,
        manifest.snapshotId,
        manifest.protocolVersion,
        manifest.changeFeedVersion,
        BigInt(Date.parse(manifest.serverTime)),
        canonicalBootstrapJson(manifest as unknown as BootstrapJsonValue),
      );

    verifyBootstrapDownload(manifest, pages);
    for (const dataset of manifest.datasets) {
      for (let pageNumber = 1; pageNumber <= dataset.pageCount; pageNumber += 1) {
        const page = pages.get(bootstrapPageKey(dataset.id, pageNumber));
        if (!page) throw new Error('BOOTSTRAP_PAGE_MISSING');
        for (const record of page.records) {
          if ('store_id' in record && record.store_id !== manifest.storeId) {
            throw new Error('BOOTSTRAP_STORE_MISMATCH');
          }
          insertBootstrapRecord(database, dataset.id, record, true);
        }
      }
    }

    if (database.prepare('pragma foreign_key_check').all().length !== 0) {
      throw new Error('BOOTSTRAP_SQLITE_FOREIGN_KEY_FAILURE');
    }
    const quickCheck = database.prepare('pragma quick_check').get() as
      { quick_check?: string } | undefined;
    if (quickCheck?.quick_check !== 'ok') throw new Error('BOOTSTRAP_SQLITE_INTEGRITY_FAILURE');

    const checksums = Object.fromEntries(
      manifest.datasets.map((dataset) => [dataset.id, dataset.checksum]),
    );
    const activatedAt = BigInt(Date.parse(manifest.serverTime));
    database
      .prepare(
        `update local_dataset_state
         set dataset_status = 'validated', validated_at = ?, checksum_manifest_json = ?
         where singleton_id = 1`,
      )
      .run(activatedAt, canonicalBootstrapJson(checksums));
    database
      .prepare(
        `insert into sync_state(
           store_id, device_id, protocol_version, change_feed_version,
           last_safe_cursor, active_dataset_id, bootstrap_generation_id,
           cursor_application_status, last_success_at, pending_count
         ) values (?, ?, ?, ?, ?, ?, ?, 'ready', ?, 0)`,
      )
      .run(
        manifest.storeId,
        manifest.deviceId,
        manifest.protocolVersion,
        manifest.changeFeedVersion,
        manifest.baseCursor,
        manifest.datasetId,
        manifest.bootstrapGenerationId,
        activatedAt,
      );
    database
      .prepare(
        `update local_dataset_state
         set dataset_status = 'active', activated_at = ?, safe_base_cursor = ?
         where singleton_id = 1 and dataset_status = 'validated'`,
      )
      .run(activatedAt, manifest.baseCursor);
    database.exec('commit');
    database.exec('pragma wal_checkpoint(truncate)');
  } catch (error) {
    try {
      database.exec('rollback');
    } catch {
      // The transaction may already have completed.
    }
    throw error;
  } finally {
    database.close();
  }
}

// Focused reference consumer for the Group B/C transfer fixture. Not a mobile
// implementation or a general sync engine. Download outside the transaction;
// a complete bounded catch-up batch becomes visible together with its receipts
// and cursor. Limit=1 gives each receipt its actual server-issued cursor.
export function applyTransferPullBatch(
  database: DatabaseSync,
  manifest: BootstrapManifest,
  responses: readonly ChangePullResponse[],
  fault?: 'during_apply' | 'before_cursor',
): void {
  assertBootstrapCompatibility(manifest);
  if (database.prepare('pragma user_version').get()?.user_version !== 10600)
    throw new Error('BOOTSTRAP_SCHEMA_UNSUPPORTED');
  if (responses.length === 0 || responses.at(-1)?.hasMore !== false) {
    throw new Error('REFERENCE_CATCHUP_INCOMPLETE');
  }
  const tables: Record<string, string> = {
    accounting_period: 'accounting_periods',
    document_sequence: 'document_sequences',
    money_transfer: 'money_transfers',
    money_movement: 'money_movements',
    expense: 'expenses',
    expense_payment: 'expense_payments',
    expense_correction_history: 'expense_correction_history',
    inventory_movement: 'inventory_movements',
    stock_balance: 'stock_balances',
    manual_inventory_entry: 'manual_inventory_entries',
    product: 'products',
    product_unit: 'product_units',
  };
  database.exec('begin immediate; pragma defer_foreign_keys=on');
  try {
    // Metadata may follow the cancelled root in the entity feed. Stage it inside
    // the same private transaction before applying that root; commit still waits
    // for every supported event, receipt, final FK validation and the safe cursor.
    for (const change of responses.flatMap((page) => page.changes)) {
      if (change.entityType !== 'expense_correction_history') continue;
      const record = change.representation as BootstrapRecord;
      if (record.store_id !== manifest.storeId) throw new Error('REFERENCE_ENTITY_SCOPE');
      if (
        !database
          .prepare('select id from expense_correction_history where store_id=? and id=?')
          .get(manifest.storeId, referenceText(record.id))
      ) {
        insertBootstrapRecord(database, 'expense_correction_history', record);
      }
    }
    let previous: bigint | undefined;
    let applied = 0;
    for (const page of responses) {
      const compatibility = page as {
        changeFeedVersion: number;
        changes: { changeContractVersion: number; representationVersion: number }[];
      };
      if (
        compatibility.changeFeedVersion !== 2 ||
        compatibility.changes.some(
          (c) => c.changeContractVersion !== 2 || c.representationVersion !== 2,
        )
      )
        throw new Error('REFERENCE_CONTRACT_UNSUPPORTED');
      if (page.changes.length > 1) throw new Error('REFERENCE_SINGLE_EVENT_PAGE_REQUIRED');
      for (const change of page.changes) {
        const sequence = BigInt(change.sequence);
        if (previous !== undefined && sequence !== previous + 1n)
          throw new Error('REFERENCE_EVENT_GAP');
        previous = sequence;
        const table = tables[change.entityType];
        const record = change.representation as BootstrapRecord;
        if (!table || record.store_id !== manifest.storeId)
          throw new Error('REFERENCE_ENTITY_SCOPE');
        const hash = bootstrapChecksum(record);
        const receipt = database
          .prepare(
            'select payload_hash,application_status from sync_inbox_receipts where store_id=? and server_event_id=?',
          )
          .get(manifest.storeId, change.eventId);
        if (receipt) {
          if (receipt.payload_hash !== hash || receipt.application_status !== 'applied')
            throw new Error('REFERENCE_RECEIPT_MISMATCH');
          continue;
        }
        database
          .prepare(
            `insert into sync_inbox_receipts
          (id,store_id,contract_state,protocol_version,change_feed_version,cursor,
           server_event_id,entity_type,entity_id,server_version,bootstrap_generation_id,
           payload_hash,application_status,received_at,applied_at)
          values(?,?,'v2',2,2,?,?,?,?,?,?,?,'staged',?,?)`,
          )
          .run(
            change.eventId,
            manifest.storeId,
            page.nextCursor,
            change.eventId,
            change.entityType,
            change.entityKey,
            BigInt(change.entityVersion),
            manifest.bootstrapGenerationId,
            hash,
            BigInt(Date.parse(change.capturedAt)),
            BigInt(Date.parse(change.capturedAt)),
          );
        const columns = database
          .prepare('select name,type,pk from pragma_table_info(?) order by cid')
          .all(table) as unknown as (SqliteColumn & { pk: number })[];
        const selected = columns.filter((column) => column.name in record);
        const primary = columns.filter((column) => column.pk !== 0);
        const values = selected.map((column) =>
          toSqliteValue(record[column.name] ?? null, column.type),
        );
        const where = primary.map((column) => `"${column.name}"=?`).join(' and ');
        const keys = primary.map((column) =>
          toSqliteValue(record[column.name] ?? null, column.type),
        );
        const read = database.prepare(`select * from "${table}" where ${where}`);
        read.setReadBigInts(true);
        const existing = read.get(...keys);
        if (!existing)
          insertBootstrapRecord(
            database,
            table,
            record,
            table === 'inventory_movements' || table === 'stock_balances',
          );
        else if (
          selected.some(
            (column, index) =>
              referenceText(existing[column.name]) !== referenceText(values[index]),
          )
        ) {
          if (
            table === 'money_movements' ||
            table === 'expense_correction_history' ||
            table === 'inventory_movements'
          )
            throw new Error('REFERENCE_IMMUTABLE_FACT_MISMATCH');
          if (table === 'stock_balances') {
            if (BigInt(referenceText(record.version)) <= BigInt(referenceText(existing.version)))
              throw new Error('REFERENCE_PROJECTION_VERSION_CONFLICT');
            insertBootstrapRecord(database, table, record, true);
          } else if (
            table === 'expenses' &&
            existing.status === 'posted' &&
            record.status === 'cancelled'
          ) {
            const allowed = new Set(['status', 'cancelled_at', 'updated_at', 'version']);
            if (
              selected.some(
                (column, index) =>
                  !allowed.has(column.name) &&
                  referenceText(existing[column.name]) !== referenceText(values[index]),
              )
            ) {
              throw new Error('REFERENCE_EXPENSE_FACT_MISMATCH');
            }
            database
              .prepare(
                `insert into replicated_expense_cancellations_v105
              (store_id,id,cancelled_at,updated_at,version) values(?,?,?,?,?)`,
              )
              .run(
                manifest.storeId,
                referenceText(record.id),
                toSqliteValue(record.cancelled_at ?? null, 'INTEGER'),
                toSqliteValue(record.updated_at ?? null, 'INTEGER'),
                toSqliteValue(record.version ?? null, 'INTEGER'),
              );
          } else
            database
              .prepare(
                `update "${table}" set ${selected.map((column) => `"${column.name}"=?`).join(',')} where ${where}`,
              )
              .run(...values, ...keys);
        }
        database
          .prepare(
            "update sync_inbox_receipts set application_status='applied' where store_id=? and server_event_id=?",
          )
          .run(manifest.storeId, change.eventId);
        applied++;
        if (fault === 'during_apply' && applied === 2) throw new Error('REFERENCE_SIMULATED_CRASH');
      }
    }
    if (database.prepare('pragma foreign_key_check').all().length)
      throw new Error('REFERENCE_FOREIGN_KEY_FAILURE');
    if (fault === 'before_cursor') throw new Error('REFERENCE_SIMULATED_CRASH');
    database
      .prepare(
        "update sync_state set last_safe_cursor=?,cursor_application_status='ready' where store_id=? and device_id=?",
      )
      .run(
        responses.at(-1)?.nextCursor ?? manifest.baseCursor,
        manifest.storeId,
        manifest.deviceId,
      );
    database.exec('commit');
  } catch (error) {
    database.exec('rollback');
    throw error;
  }
}
