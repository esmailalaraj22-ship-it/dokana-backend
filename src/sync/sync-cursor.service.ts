import { createHmac, timingSafeEqual } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { isUuid } from '../common/logging/request-id';
import { AppConfigService } from '../config/app-config.service';
import { sqliteSchemaVersion } from './bootstrap-datasets';

// sc4 also binds the consumer SQLite schema; the transport/feed remain v2.
const cursorPrefix = 'sc4';
const maximumCursorLength = 512;
const maximumSequence = 9_223_372_036_854_775_807n;

export interface SyncCursorPosition {
  storeId: string;
  recoveryGenerationId: string;
  sqliteSchemaVersion: number;
  sequence: bigint;
}

export class InvalidSyncCursorError extends Error {
  constructor() {
    super('The synchronization cursor is invalid.');
    this.name = 'InvalidSyncCursorError';
  }
}

export class LegacySyncCursorError extends Error {
  constructor() {
    super('The synchronization cursor predates the replayable stream.');
    this.name = 'LegacySyncCursorError';
  }
}

function parseSequence(value: string): bigint {
  if (!/^(0|[1-9][0-9]{0,18})$/.test(value)) throw new InvalidSyncCursorError();
  const sequence = BigInt(value);
  if (sequence > maximumSequence) throw new InvalidSyncCursorError();
  return sequence;
}

@Injectable()
export class SyncCursorService {
  private readonly activeKeyId: string;
  private readonly keys: ReadonlyMap<string, Buffer>;

  constructor(config: AppConfigService) {
    const tokenConfig = config.authenticationTokens;
    this.activeKeyId = tokenConfig.activeKeyId;
    this.keys = new Map([
      [tokenConfig.activeKeyId, Buffer.from(tokenConfig.activeSecret, 'base64url')],
      ...Object.entries(tokenConfig.previousSecrets).map(
        ([keyId, secret]) => [keyId, Buffer.from(secret, 'base64url')] as const,
      ),
    ]);
  }

  issue(storeId: string, recoveryGenerationId: string, sequenceValue: string | bigint): string {
    const normalizedStoreId = storeId.toLowerCase();
    const normalizedGenerationId = recoveryGenerationId.toLowerCase();
    if (!isUuid(normalizedStoreId) || !isUuid(normalizedGenerationId)) {
      throw new InvalidSyncCursorError();
    }
    const sequence = parseSequence(sequenceValue.toString());
    const encodedKeyId = Buffer.from(this.activeKeyId, 'utf8').toString('base64url');
    const unsigned = `${cursorPrefix}.${encodedKeyId}.${normalizedStoreId}.${normalizedGenerationId}.${sqliteSchemaVersion.toString()}.${sequence.toString()}`;
    const key = this.keys.get(this.activeKeyId);
    if (!key) throw new Error('The active synchronization cursor key is unavailable.');
    return `${unsigned}.${this.signature(unsigned, key)}`;
  }

  decode(value: string): SyncCursorPosition {
    if (/^(0|[1-9][0-9]*)$/.test(value)) throw new LegacySyncCursorError();
    if (value.length < 64 || value.length > maximumCursorLength) {
      throw new InvalidSyncCursorError();
    }
    const parts = value.split('.');
    if (parts[0] === 'sc1' || parts[0] === 'sc2' || parts[0] === 'sc3')
      throw new LegacySyncCursorError();
    if (parts.length !== 7 || parts[0] !== cursorPrefix) throw new InvalidSyncCursorError();
    const [, encodedKeyId, storeId, recoveryGenerationId, schemaValue, sequenceValue, signature] =
      parts;
    if (
      !encodedKeyId ||
      !storeId ||
      !recoveryGenerationId ||
      !sequenceValue ||
      !signature ||
      !schemaValue ||
      !/^[1-9][0-9]{0,8}$/.test(schemaValue) ||
      !isUuid(storeId) ||
      !isUuid(recoveryGenerationId)
    ) {
      throw new InvalidSyncCursorError();
    }

    let keyId: string;
    try {
      keyId = Buffer.from(encodedKeyId, 'base64url').toString('utf8');
    } catch {
      throw new InvalidSyncCursorError();
    }
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) throw new InvalidSyncCursorError();
    const key = this.keys.get(keyId);
    if (!key) throw new LegacySyncCursorError();

    const unsigned = `${cursorPrefix}.${encodedKeyId}.${storeId}.${recoveryGenerationId}.${schemaValue}.${sequenceValue}`;
    if (!/^[A-Za-z0-9_-]{43}$/.test(signature)) throw new InvalidSyncCursorError();
    const expected = Buffer.from(this.signature(unsigned, key), 'ascii');
    const actual = Buffer.from(signature, 'ascii');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new InvalidSyncCursorError();
    }

    return {
      storeId: storeId.toLowerCase(),
      recoveryGenerationId: recoveryGenerationId.toLowerCase(),
      sqliteSchemaVersion: Number(schemaValue),
      sequence: parseSequence(sequenceValue),
    };
  }

  private signature(unsigned: string, key: Buffer): string {
    return createHmac('sha256', key).update(unsigned, 'utf8').digest('base64url');
  }
}
