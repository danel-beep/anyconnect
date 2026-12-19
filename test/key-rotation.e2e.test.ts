import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findUserByEmail, getDefaultWorkspace } from '../src/core/identity.js';
import { TotpService } from '../src/core/totp.js';
import { hmac, MacKeys, SecretBox } from '../src/lib/crypto.js';
import {
  DATA_KEY_COLUMNS,
  formatKeyStatus,
  KeyRotation,
  SECRET_BOX_COLUMNS,
  targetOf,
} from '../src/ops/key-rotation.js';
import { KnownDevices } from '../src/web/known-devices.js';
import { ADMIN, resetDatabase, startTestHub, TEST_KEY, type TestHub } from './helpers.js';

/**
 * Rotating ENCRYPTION_KEY with the hub running (docs/OPERATIONS.md, «Смена ключей шифрования»):
 * old values keep opening with the previous key, a pass re-encrypts them (and goes on after being
 * cut short), the old key can then be removed, and going back to the old key works the same way.
 * Keys that make lasting hashes and tags (trigger events, known browsers, messenger lookups) must
 * not change on the way.
 */
const KEY_A = TEST_KEY;
const KEY_B = Buffer.alloc(32, 11).toString('base64');
const idOf = (key: string) => new SecretBox(key).primaryKeyId;

interface Snapshot {
  accounts: number;
  aiKey: string;
  totpSecret: string;
  hashes: { trigger: string; device: string; messenger: number };
}

describe('ENCRYPTION_KEY rotation', () => {
  let hub: TestHub | undefined;
  let workspaceId: string;
  let userId: string;
  let aiKeyId: string;
  let before: Snapshot;

  const start = async (env: Record<string, string>) => {
    await hub?.close();
    hub = await startTestHub({ keepData: true, env });
    return hub;
  };

  /** What the data says, read through the hub's own code. */
  const snapshot = async (h: TestHub): Promise<Snapshot> => {
    const s = h.services;
    const readable = await s.accounts.checkReadable();
    expect(readable.unreadable).toEqual([]);
    const totpService = new TotpService(s.db, s.secrets, 'test');
    const pending = await totpService.pendingEnrollment({ id: userId, email: ADMIN.email });
    await s.messaging.init();
    return {
      accounts: readable.readable,
      aiKey: (await s.triggers.keys.open(aiKeyId))!.key,
      totpSecret: pending!.secret,
      hashes: {
        trigger: await s.triggers.store.hash('gmail:main|msg-1'),
        device: await s.knownDevices.remember(undefined, userId),
        messenger: s.messaging.keys.indexToken('acc_x', 'hello'),
      },
    };
  };

  beforeAll(async () => {
    await resetDatabase();
    const first = await startTestHub({ env: { ENCRYPTION_KEY: KEY_A } });
    hub = first;
    const s = first.services;
    const user = (await findUserByEmail(s.db, ADMIN.email))!;
    userId = user.id;
    workspaceId = (await getDefaultWorkspace(s.db, user.id))!.id;
    aiKeyId = (
      await s.triggers.keys.create(workspaceId, {
        provider: 'anthropic',
        key: 'sk-test-rotation-0123456789',
        dailyRuns: 10,
      })
    ).id;
    await new TotpService(s.db, s.secrets, 'test').beginEnrollment({ id: userId, email: ADMIN.email });
    before = await snapshot(first);
    expect(before.accounts).toBeGreaterThan(0);
  }, 60_000);

  it('keeps the hashes and tags made before these keys were stored', async () => {
    // They used keys derived from ENCRYPTION_KEY: the stored keys start from those values.
    const derived = new SecretBox(KEY_A);
    expect(before.hashes.trigger).toBe(hmac(derived.deriveKey('trigger-keys'), 'gmail:main|msg-1'));
    expect(before.hashes.device).toBe(
      await new KnownDevices(async () => derived.deriveKey('known-device')).remember(undefined, userId),
    );
  });

  afterAll(async () => {
    // Leave the database under the key the other tests in this worker use (data_keys outlives them).
    const back = await start({ ENCRYPTION_KEY: KEY_A, ENCRYPTION_KEYS_PREVIOUS: KEY_B });
    await back.services.keyRotation.run({ restart: true });
    await hub?.close();
  });

  it('knows every encrypted column', async () => {
    const { rows } = await hub!.services.database.pool.query<{ target: string }>(
      `select table_name || '.' || column_name as target from information_schema.columns
        where table_schema = 'public' and data_type = 'text' and column_name like '%\\_encrypted'`,
    );
    const known = new Set([...SECRET_BOX_COLUMNS.map(targetOf), ...DATA_KEY_COLUMNS]);
    // A new encrypted column goes into SECRET_BOX_COLUMNS (with its AAD) or DATA_KEY_COLUMNS.
    expect(rows.map((r) => r.target).filter((t) => !known.has(t))).toEqual([]);
    expect([...known].filter((t) => !rows.some((r) => r.target === t))).toEqual([]);
    for (const column of SECRET_BOX_COLUMNS) {
      for (const name of [column.key, ...(column.with ?? [])]) {
        const found = await hub!.services.database.pool.query(
          'select 1 from information_schema.columns where table_name = $1 and column_name = $2',
          [column.table, name],
        );
        expect(found.rowCount, `${column.table}.${name}`).toBe(1);
      }
    }
  });

  it('reads old values with the previous key, re-encrypts them after a crash, then drops it', async () => {
    const h = await start({ ENCRYPTION_KEY: KEY_B, ENCRYPTION_KEYS_PREVIOUS: KEY_A });
    // Everything opens before any re-encryption: the deploy itself breaks nothing.
    expect(await snapshot(h)).toEqual(before);
    let status = await h.services.keyRotation.status();
    expect(status.keyId).toBe(idOf(KEY_B));
    expect(status.previous[idOf(KEY_A)]).toBeGreaterThan(0);
    expect(formatKeyStatus(status)).toContain('Keep it; run keys:rotate');

    // A pass cut short (deadline, crash) after its first batch…
    const stop = new AbortController();
    const pool = h.services.database.pool;
    const cut = new KeyRotation({
      pool: {
        query: async (...args: Parameters<typeof pool.query>) => {
          const result = await (pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
          // Stops right after the first batch that re-encrypted something.
          const params = args[1] as unknown[] | undefined;
          if (String(args[0]).startsWith('update key_rotations') && Number(params?.[2]) > 0) stop.abort();
          return result;
        },
      } as unknown as typeof pool,
      secrets: h.services.secrets,
      batchSize: 1,
    });
    const partial = await cut.run({ signal: stop.signal });
    expect(partial.finished).toBe(false);
    expect(partial.rotated).toBe(1);
    expect((await h.services.keyRotation.status()).previous[idOf(KEY_A)]).toBeGreaterThan(0);
    // …goes on where it stopped in another process.
    const rest = await new KeyRotation({ pool, secrets: h.services.secrets, batchSize: 2 }).run();
    expect(rest.finished).toBe(true);
    expect(rest.unreadable).toBe(0);
    status = await h.services.keyRotation.status();
    expect(status.previous[idOf(KEY_A)]).toBe(0);
    expect(status.pass.every((p) => p.finished)).toBe(true);
    expect(formatKeyStatus(status)).toContain('It can be removed');
    // Done for this key: the recurring job now only reads its progress.
    expect((await h.services.keyRotation.run()).rotated).toBe(0);

    // The old key is gone: everything still opens, and no lasting hash or tag changed.
    const without = await start({ ENCRYPTION_KEY: KEY_B });
    expect(await snapshot(without)).toEqual(before);
    expect(Object.keys((await without.services.keyRotation.status()).unknown)).toEqual([]);
  });

  it('rolls back to the old key the same way', async () => {
    const h = await start({ ENCRYPTION_KEY: KEY_A, ENCRYPTION_KEYS_PREVIOUS: KEY_B });
    expect(await snapshot(h)).toEqual(before);
    const pass = await h.services.keyRotation.run();
    expect(pass.finished).toBe(true);
    expect(pass.rotated).toBeGreaterThan(0);
    const status = await h.services.keyRotation.status();
    expect(status.previous[idOf(KEY_B)]).toBe(0);
    const back = await start({ ENCRYPTION_KEY: KEY_A });
    expect(await snapshot(back)).toEqual(before);
  });

  it('reports values no configured key opens, without stopping', async () => {
    const h = await start({ ENCRYPTION_KEY: KEY_A });
    const stranger = new SecretBox(Buffer.alloc(32, 99).toString('base64'));
    await h.services.database.pool.query('update ai_keys set key_encrypted = $1 where id = $2', [
      stranger.encrypt('x', `aikey:${aiKeyId}`),
      aiKeyId,
    ]);
    const status = await h.services.keyRotation.status();
    expect(status.unknown).toEqual({ [stranger.primaryKeyId]: 1 });
    expect(formatKeyStatus(status)).toContain('UNKNOWN key');
    const pass = await h.services.keyRotation.run({ restart: true });
    expect(pass.finished).toBe(true);
    expect(pass.unreadable).toBe(1);
  });

  it('does not overwrite a value written while the pass ran', async () => {
    const h = await start({ ENCRYPTION_KEY: KEY_B, ENCRYPTION_KEYS_PREVIOUS: KEY_A });
    const pool = h.services.database.pool;
    const written = h.services.secrets.encrypt('sk-new', `aikey:${aiKeyId}`);
    // The app saves a new value right after the pass read the old one.
    const racing = new KeyRotation({
      pool: {
        query: async (...args: Parameters<typeof pool.query>) => {
          const sql = String(args[0]);
          if (sql.startsWith('update "ai_keys"'))
            await pool.query('update ai_keys set key_encrypted = $1 where id = $2', [written, aiKeyId]);
          return (pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
        },
      } as unknown as typeof pool,
      secrets: h.services.secrets,
      columns: SECRET_BOX_COLUMNS.filter((c) => c.table === 'ai_keys'),
    });
    // (Make the stored value readable again first: the previous test broke it on purpose.)
    await pool.query('update ai_keys set key_encrypted = $1 where id = $2', [
      new SecretBox(KEY_A).encrypt('sk-old', `aikey:${aiKeyId}`),
      aiKeyId,
    ]);
    await racing.run({ restart: true });
    expect((await h.services.triggers.keys.open(aiKeyId))!.key).toBe('sk-new');
  });
});

describe('signatures across a rotation', () => {
  const a = new SecretBox(KEY_A);
  const rotated = new SecretBox(KEY_B, [KEY_A]);
  const after = new SecretBox(KEY_B);

  it('accept what the previous key signed until it is removed', () => {
    const mac = a.macKeys('confirm-state').sign('pc_1|ws|usr');
    expect(rotated.macKeys('confirm-state').verify('pc_1|ws|usr', mac)).toBe(true);
    expect(rotated.macKeys('confirm-state').verify('pc_2|ws|usr', mac)).toBe(false);
    expect(after.macKeys('confirm-state').verify('pc_1|ws|usr', mac)).toBe(false);
    // New signatures use the current key.
    expect(rotated.macKeys('confirm-state').sign('x')).toBe(after.macKeys('confirm-state').sign('x'));
  });

  it('accept the Telegram webhook secret set with either key', () => {
    const hook = rotated.macKeys('telegram-webhook');
    expect(hook.secret).toBe(after.macKeys('telegram-webhook').secret);
    expect(hook.acceptsSecret(a.macKeys('telegram-webhook').secret)).toBe(true);
    expect(hook.acceptsSecret(hook.secret)).toBe(true);
    expect(hook.acceptsSecret('nope')).toBe(false);
    expect(after.macKeys('telegram-webhook').acceptsSecret(a.macKeys('telegram-webhook').secret)).toBe(false);
  });

  it('need at least one key', () => {
    expect(() => new MacKeys([])).toThrow();
  });
});
