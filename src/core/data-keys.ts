import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { dataKeys } from '../db/schema.js';
import type { SecretBox } from '../lib/crypto.js';

/** AAD of a hub data key in `data_keys.key_encrypted`. */
export const dataKeyRowContext = (purpose: string) => `data-key:${purpose}`;

/**
 * Purposes that used a key derived from ENCRYPTION_KEY before they moved here. Their stored key
 * starts as that derived value, so the hashes and tags already made with it keep matching; from then
 * on a master-key rotation no longer changes it. {@link DataKeys.warm} stores them at startup, while
 * the derived value is still the one in use (before any rotation).
 */
export const SEEDED_FROM_MASTER_KEY = ['trigger-keys', 'known-device'] as const;

/**
 * Long-lived hub keys (one per purpose), stored wrapped by the SecretBox.
 *
 * Keys derived directly from ENCRYPTION_KEY would change on rotation and silently break
 * everything made with them (blind indexes, lookup hashes, dedupe keys, device tags). A wrapped
 * data key survives rotation: the SecretBox can still unwrap it with a previous key, and
 * re-wrapping it with the new key (here on load, or by `KeyRotation`) does not change it.
 */
export class DataKeys {
  private readonly cache = new Map<string, Promise<Buffer>>();

  constructor(
    private readonly db: Db,
    private readonly secrets: SecretBox,
  ) {}

  get(purpose: string): Promise<Buffer> {
    let key = this.cache.get(purpose);
    if (!key) {
      key = this.load(purpose);
      key.catch(() => this.cache.delete(purpose));
      this.cache.set(purpose, key);
    }
    return key;
  }

  /** Stores the keys seeded from the master key (startup), so the seed is the pre-rotation value. */
  async warm(): Promise<void> {
    for (const purpose of SEEDED_FROM_MASTER_KEY) await this.get(purpose);
  }

  private async load(purpose: string): Promise<Buffer> {
    const context = dataKeyRowContext(purpose);
    const seeded = (SEEDED_FROM_MASTER_KEY as readonly string[]).includes(purpose);
    const initial = (seeded ? this.secrets.deriveKey(purpose) : randomBytes(32)).toString('base64');
    // Concurrent first starts: exactly one insert wins, everyone reads the winner.
    await this.db
      .insert(dataKeys)
      .values({ purpose, keyEncrypted: this.secrets.encrypt(initial, context) })
      .onConflictDoNothing();
    const [row] = await this.db.select().from(dataKeys).where(eq(dataKeys.purpose, purpose)).limit(1);
    if (!row) throw new Error(`data key "${purpose}" is missing`);
    const key = Buffer.from(this.secrets.decrypt(row.keyEncrypted, context), 'base64');
    if (this.secrets.needsRotation(row.keyEncrypted)) {
      // Only if nobody re-wrapped it meanwhile (another instance, the rotation job).
      await this.db
        .update(dataKeys)
        .set({ keyEncrypted: this.secrets.encrypt(key.toString('base64'), context) })
        .where(and(eq(dataKeys.purpose, purpose), eq(dataKeys.keyEncrypted, row.keyEncrypted)));
    }
    return key;
  }
}
