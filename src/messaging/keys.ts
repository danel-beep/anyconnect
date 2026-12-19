import { createHmac, hkdfSync } from 'node:crypto';
import type { DataKeys } from '../core/data-keys.js';

interface SubKeys {
  lookup: Buffer;
  index: Buffer;
  webhook: Buffer;
}

/**
 * Sub-keys of the messenger data key, one per use, so a leak of one says nothing about others.
 * Call {@link MessengerKeys.init} once at startup (it reads the wrapped key from the database).
 */
export class MessengerKeys {
  private keys: SubKeys | undefined;
  private loading: Promise<void> | undefined;

  constructor(private readonly dataKeys: DataKeys) {}

  init(): Promise<void> {
    this.loading ??= this.dataKeys.get('messenger/v1').then((root) => {
      const sub = (info: string) => Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), info, 32));
      this.keys = { lookup: sub('lookup'), index: sub('search-index'), webhook: sub('webhook') };
    });
    this.loading.catch(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  private get k(): SubKeys {
    if (!this.keys) throw new Error('MessengerKeys.init() was not awaited');
    return this.keys;
  }

  /** Keyed hash for equality lookups (chat and message ids) without storing them in clear. */
  lookupKey(accountId: string, scope: string, value: string): string {
    return createHmac('sha256', this.k.lookup)
      .update(`${accountId}\u0000${scope}\u0000${value}`, 'utf8')
      .digest('base64url')
      .slice(0, 22);
  }

  /**
   * Keyed hash of an id the hub sees before it knows the account, e.g. which Telegram user added
   * the hub's own bot. Separate from every account's lookups (account ids never equal `hub`).
   */
  hubLookupKey(scope: string, value: string): string {
    return this.lookupKey('hub', scope, value);
  }

  /**
   * 32-bit blind index token. Short on purpose: collisions only cost a false candidate that is
   * dropped after decryption, and they make frequency analysis of the index less useful.
   */
  indexToken(accountId: string, token: string): number {
    return createHmac('sha256', this.k.index)
      .update(`${accountId}\u0000${token}`, 'utf8')
      .digest()
      .readInt32BE(0);
  }

  webhookSecret(accountId: string): string {
    return createHmac('sha256', this.k.webhook).update(accountId, 'utf8').digest('base64url').slice(0, 43);
  }
}
