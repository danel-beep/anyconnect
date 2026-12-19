import type pg from 'pg';
import { credentialsContext, dataKeyContext, oauthTokensContext } from '../core/account-keys.js';
import { stateContext as connectStateContext } from '../core/connect.js';
import { dataKeyRowContext } from '../core/data-keys.js';
import { loginStateContext } from '../core/external-login.js';
import { keyContext as fileKeyContext } from '../core/files.js';
import { secretContext as oauthAppSecretContext } from '../core/oauth-apps.js';
import { aad as totpContext } from '../core/totp.js';
import type { SecretBox } from '../lib/crypto.js';
import {
  connectionContext as telegramConnectionContext,
  linkContext as telegramLinkContext,
} from '../messaging/telegram-automation.js';
import { pendingArgsContext, pendingResultContext } from '../security/pending-calls.js';
import { approvalPurposeContext } from '../security/standing-approvals.js';
import { context as aiKeyContext } from '../triggers/ai-keys.js';
import { specContext as triggerSpecContext } from '../triggers/store.js';

/**
 * Re-encrypting stored secrets with the current ENCRYPTION_KEY after a rotation
 * (docs/OPERATIONS.md, «Смена ключей шифрования»).
 *
 * Every SecretBox value (`v1.<key id>.…`) names the key it was made with, and the hub reads it with
 * that key as long as the key is in ENCRYPTION_KEY or ENCRYPTION_KEYS_PREVIOUS. A pass rewrites the
 * values made with other keys under the current one, so the previous key can then be removed.
 * Values under a per-account or per-file data key (`d1.`) are not touched: only their wrapped data
 * key is, and the data itself never changes.
 *
 * The pass walks each column in the order of its row key, a batch at a time, and records how far
 * it got (`key_rotations`): a pass cut short by a crash, a deploy or its deadline goes on from
 * there, and a value is only replaced if nobody changed it meanwhile.
 */
export interface EncryptedColumn {
  table: string;
  column: string;
  /** Unique key of the row (the primary key) that the pass walks in order. */
  key: string;
  /** Other columns the AAD is made of. */
  with?: string[];
  /** The AAD the value was encrypted with: the same function the owning module uses. */
  context(row: Record<string, string>): string;
}

const byKey = (context: (id: string) => string) => (row: Record<string, string>) => context(row.key!);

/** Every column holding SecretBox values. A new one goes here (test/key-rotation.test.ts checks). */
export const SECRET_BOX_COLUMNS: EncryptedColumn[] = [
  { table: 'accounts', column: 'data_key_encrypted', key: 'id', context: byKey(dataKeyContext) },
  // Only accounts made before per-account data keys; the next write moves them to their own key.
  { table: 'accounts', column: 'credentials_encrypted', key: 'id', context: byKey(credentialsContext) },
  {
    table: 'account_oauth',
    column: 'tokens_encrypted',
    key: 'account_id',
    context: byKey(oauthTokensContext),
  },
  { table: 'data_keys', column: 'key_encrypted', key: 'purpose', context: byKey(dataKeyRowContext) },
  { table: 'hub_files', column: 'data_key_encrypted', key: 'id', context: byKey(fileKeyContext) },
  { table: 'user_totp', column: 'secret_encrypted', key: 'user_id', context: byKey(totpContext) },
  {
    table: 'oauth_apps',
    column: 'client_secret_encrypted',
    key: 'id',
    context: byKey(oauthAppSecretContext),
  },
  { table: 'ai_keys', column: 'key_encrypted', key: 'id', context: byKey(aiKeyContext) },
  { table: 'triggers', column: 'spec_encrypted', key: 'id', context: byKey(triggerSpecContext) },
  {
    table: 'standing_approvals',
    column: 'purpose_encrypted',
    key: 'id',
    context: byKey(approvalPurposeContext),
  },
  { table: 'pending_calls', column: 'args_encrypted', key: 'id', context: byKey(pendingArgsContext) },
  { table: 'pending_calls', column: 'result_encrypted', key: 'id', context: byKey(pendingResultContext) },
  {
    table: 'telegram_links',
    column: 'code_encrypted',
    key: 'id',
    context: byKey(telegramLinkContext),
  },
  {
    table: 'telegram_links',
    column: 'telegram_encrypted',
    key: 'id',
    context: byKey(telegramLinkContext),
  },
  {
    table: 'telegram_connections',
    column: 'info_encrypted',
    key: 'id',
    with: ['telegram_user_key'],
    context: (row) => telegramConnectionContext(row.telegram_user_key!),
  },
  // Short-lived (minutes): rewritten anyway, so removing the old key never breaks a sign-in in flight.
  {
    table: 'login_states',
    column: 'secrets_encrypted',
    key: 'state_hash',
    context: byKey(loginStateContext),
  },
  {
    table: 'oauth_connect_states',
    column: 'code_verifier_encrypted',
    key: 'state_hash',
    context: byKey(connectStateContext),
  },
];

/**
 * `*_encrypted` columns that hold no SecretBox values: encrypted with the data key of an account or
 * a file (`d1.` envelopes, or binary). A rotation re-wraps that data key and leaves them as they are.
 */
export const DATA_KEY_COLUMNS = [
  'hub_files.name_encrypted',
  'messenger_state.value_encrypted',
  'messenger_chats.info_encrypted',
  'messenger_messages.body_encrypted',
  'messenger_outbox.payload_encrypted',
  'trigger_events.body_encrypted',
];

export const targetOf = (c: EncryptedColumn) => `${c.table}.${c.column}`;

export interface ColumnPass {
  target: string;
  rotated: number;
  unreadable: number;
  /** False when the pass stopped early (deadline, shutdown) and goes on next time. */
  finished: boolean;
}

export interface PassResult {
  keyId: string;
  columns: ColumnPass[];
  rotated: number;
  unreadable: number;
  finished: boolean;
}

export interface KeyStatus {
  /** The current key (ENCRYPTION_KEY). */
  keyId: string;
  /** Keys still accepted for reading (ENCRYPTION_KEYS_PREVIOUS). */
  previousKeyIds: string[];
  /** SecretBox values by the key they are under, per column (only columns that have any). */
  columns: { target: string; byKey: Record<string, number> }[];
  /** Values under each previous key: a key may be removed once its count is 0. */
  previous: Record<string, number>;
  /** Values under a key the hub does not have: unreadable until it is added back. */
  unknown: Record<string, number>;
  /** Progress of the background pass for the current key. */
  pass: { target: string; finished: boolean; rotated: number; unreadable: number }[];
}

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;

export class KeyRotation {
  private readonly batchSize: number;
  readonly columns: EncryptedColumn[];

  constructor(
    private readonly deps: {
      pool: pg.Pool;
      secrets: SecretBox;
      columns?: EncryptedColumn[];
      batchSize?: number;
    },
  ) {
    this.columns = deps.columns ?? SECRET_BOX_COLUMNS;
    this.batchSize = deps.batchSize ?? 200;
  }

  /**
   * Re-encrypts what is not under the current key yet. Columns already done for this key are
   * skipped (a cheap check, so the recurring job costs nothing once a rotation is over) unless
   * `restart` is set: then every column is walked again from the start, which also catches values
   * an instance still on the old key wrote while the pass ran (`keys:rotate`).
   */
  async run(options: { signal?: AbortSignal; restart?: boolean } = {}): Promise<PassResult> {
    const keyId = this.deps.secrets.primaryKeyId;
    const columns: ColumnPass[] = [];
    for (const column of this.columns) {
      if (options.signal?.aborted) break;
      columns.push(await this.pass(column, keyId, options));
    }
    const finished = columns.length === this.columns.length && columns.every((c) => c.finished);
    return {
      keyId,
      columns,
      rotated: columns.reduce((n, c) => n + c.rotated, 0),
      unreadable: columns.reduce((n, c) => n + c.unreadable, 0),
      finished,
    };
  }

  private async pass(
    column: EncryptedColumn,
    keyId: string,
    options: { signal?: AbortSignal; restart?: boolean },
  ): Promise<ColumnPass> {
    const { pool, secrets } = this.deps;
    const target = targetOf(column);
    const { rows: saved } = await pool.query<{
      key_id: string;
      cursor: string | null;
      finished_at: Date | null;
    }>('select key_id, cursor, finished_at from key_rotations where target = $1', [target]);
    let progress = saved[0];
    if (progress && progress.key_id === keyId && progress.finished_at && !options.restart) {
      return { target, rotated: 0, unreadable: 0, finished: true };
    }
    if (!progress || progress.key_id !== keyId || options.restart) {
      // A new key (or a rollback to an older one): the pass starts over for it.
      await pool.query(
        `insert into key_rotations (target, key_id) values ($1, $2)
         on conflict (target) do update set key_id = $2, cursor = null, rotated = 0, unreadable = 0,
           started_at = now(), updated_at = now(), finished_at = null`,
        [target, keyId],
      );
      progress = { key_id: keyId, cursor: null, finished_at: null };
    }

    const table = ident(column.table);
    const value = ident(column.column);
    const key = ident(column.key);
    const extra = (column.with ?? []).map((c) => `, ${ident(c)}::text as ${ident(c)}`).join('');
    let cursor = progress.cursor;
    let rotated = 0;
    let unreadable = 0;
    for (;;) {
      if (options.signal?.aborted) return { target, rotated, unreadable, finished: false };
      const { rows } = await pool.query<Record<string, string>>(
        `select ${key}::text as key, ${value} as value${extra} from ${table}
         where ${value} like 'v1.%' and split_part(${value}, '.', 2) <> $1
           and ($2::text is null or ${key}::text > $2)
         order by ${key}::text limit $3`,
        [keyId, cursor, this.batchSize],
      );
      let batchRotated = 0;
      let batchUnreadable = 0;
      for (const row of rows) {
        const context = column.context(row);
        let fresh: string;
        try {
          fresh = secrets.encrypt(secrets.decrypt(row.value!, context), context);
        } catch {
          // A key the hub does not have, or a damaged value: left as it is, counted for keys:status.
          batchUnreadable += 1;
          continue;
        }
        // Only if nobody wrote a new value meanwhile (that one is under the current key already).
        const updated = await pool.query(
          `update ${table} set ${value} = $1 where ${key}::text = $2 and ${value} = $3`,
          [fresh, row.key, row.value],
        );
        batchRotated += updated.rowCount ?? 0;
      }
      cursor = rows.length ? rows[rows.length - 1]!.key! : cursor;
      const done = rows.length < this.batchSize;
      rotated += batchRotated;
      unreadable += batchUnreadable;
      await pool.query(
        `update key_rotations set cursor = $2, rotated = rotated + $3, unreadable = unreadable + $4,
           updated_at = now(), finished_at = case when $5 then now() else null end
         where target = $1 and key_id = $6`,
        [target, cursor, batchRotated, batchUnreadable, done, keyId],
      );
      if (done) return { target, rotated, unreadable, finished: true };
    }
  }

  /**
   * Counts every SecretBox value by its key (reads each encrypted column through: for the admin,
   * not for a recurring job) and says which keys are still needed.
   */
  async status(): Promise<KeyStatus> {
    const { pool, secrets } = this.deps;
    const keyId = secrets.primaryKeyId;
    const previousKeyIds = secrets.keyIds.filter((id) => id !== keyId);
    const columns: KeyStatus['columns'] = [];
    const previous: Record<string, number> = Object.fromEntries(previousKeyIds.map((id) => [id, 0]));
    const unknown: Record<string, number> = {};
    for (const column of this.columns) {
      const value = ident(column.column);
      const { rows } = await pool.query<{ key_id: string; n: number }>(
        `select split_part(${value}, '.', 2) as key_id, count(*)::int as n from ${ident(column.table)}
         where ${value} like 'v1.%' group by 1 order by 1`,
      );
      if (!rows.length) continue;
      columns.push({ target: targetOf(column), byKey: Object.fromEntries(rows.map((r) => [r.key_id, r.n])) });
      for (const { key_id: id, n } of rows) {
        if (id === keyId) continue;
        if (id in previous) previous[id]! += n;
        else unknown[id] = (unknown[id] ?? 0) + n;
      }
    }
    const { rows: progress } = await pool.query<{
      target: string;
      key_id: string;
      finished_at: Date | null;
      rotated: number;
      unreadable: number;
    }>('select target, key_id, finished_at, rotated, unreadable from key_rotations order by target');
    const pass = progress
      .filter((p) => p.key_id === keyId)
      .map((p) => ({
        target: p.target,
        finished: p.finished_at !== null,
        rotated: p.rotated,
        unreadable: p.unreadable,
      }));
    return { keyId, previousKeyIds, columns, previous, unknown, pass };
  }
}

export function formatKeyStatus(status: KeyStatus): string {
  const lines = [`Current key (ENCRYPTION_KEY): ${status.keyId}`];
  if (!status.previousKeyIds.length) lines.push('Previous keys (ENCRYPTION_KEYS_PREVIOUS): none');
  for (const id of status.previousKeyIds) {
    const n = status.previous[id] ?? 0;
    lines.push(
      n
        ? `Previous key ${id}: ${n} value(s) still under it. Keep it; run keys:rotate.`
        : `Previous key ${id}: no stored value needs it any more. It can be removed (mind backups, see docs).`,
    );
  }
  for (const [id, n] of Object.entries(status.unknown)) {
    lines.push(`UNKNOWN key ${id}: ${n} value(s) cannot be read. Add that key to ENCRYPTION_KEYS_PREVIOUS.`);
  }
  for (const column of status.columns) {
    const parts = Object.entries(column.byKey).map(
      ([id, n]) => `${id === status.keyId ? 'current' : id} ${n}`,
    );
    lines.push(`  ${column.target}: ${parts.join(', ')}`);
  }
  const done = status.pass.filter((p) => p.finished).length;
  lines.push(
    `Background pass for the current key: ${done} of ${status.pass.length} column(s) finished` +
      (status.pass.some((p) => p.unreadable) ? ', some values could not be read' : '') +
      '.',
  );
  return lines.join('\n');
}
