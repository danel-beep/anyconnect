import { describe, expect, it } from 'vitest';
import {
  DataKey,
  generateKey,
  hashPassword,
  hashToken,
  MacKeys,
  parseKey,
  SecretBox,
  sha256Base64Url,
  verifyPassword,
} from '../src/lib/crypto.js';

/**
 * Known answers: envelopes made by an earlier release with a fixed key. If any of them stops
 * opening, a change to key derivation (a label, the KDF, the envelope layout) would make every
 * credential stored in production unreadable.
 */
const KAT_KEY = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
const KAT = {
  keyId: 'R3PRLiNx',
  secret: 'v1.R3PRLiNx.P4Aar_Xkfy0ZSuiG.j5uQEJFVZzBATR9gPW_ZmYPECdasaRA2nlRj5Q',
  csrfKey: '02ff523961d70134161b7fbef9e956e9ec41c6b2b2c556375d8b3ad2c1860308',
  passphraseKey: 'c0c601090b061398d8e0a87a27ce34b1627639581f4002ed0ea7c73f3b1f18e0',
  data: 'd1.tW7NW1VIbCDIRMCL.YmBksynwHTtU1L39tkccqIAui4f9pz3QNy3o',
  bytes: 'AR2+Y8cqT6uJyC+rzHUqAN8pYFMBgG3p0s5uraYV7P1TfCC2+ZtcGw==',
};
const katDataKey = (box: SecretBox) => DataKey.unwrap(box, box.wrapKey(Buffer.alloc(32, 7), 'dek'), 'dek');

describe('known answers (stored data stays readable)', () => {
  const box = new SecretBox(KAT_KEY);

  it('opens envelopes made by earlier releases', () => {
    expect(box.primaryKeyId).toBe(KAT.keyId);
    expect(box.decrypt(KAT.secret, 'account:kat')).toBe('known answer');
    expect(katDataKey(box).decrypt(KAT.data, 'record:kat')).toBe('data answer');
    expect(katDataKey(box).decryptBytes(Buffer.from(KAT.bytes, 'base64'), 'file:kat').toString()).toBe(
      'file answer',
    );
  });

  it('derives the same sub-keys and passphrase keys as before', () => {
    expect(box.deriveKey('csrf').toString('hex')).toBe(KAT.csrfKey);
    expect(parseKey('a passphrase that is definitely longer than 32 chars').toString('hex')).toBe(
      KAT.passphraseKey,
    );
  });

  it('verifies passwords hashed by earlier releases', async () => {
    const stored = 'scrypt$32768$8$1$V9vEzWy2WrGvDfu5s8Up1w$mAjoQxiPirTcSZnPGKtJAh82c_ktmxFmHbvnWS0kf3M';
    expect(await verifyPassword('known answer', stored)).toBe(true);
    expect(await verifyPassword('known answer!', stored)).toBe(false);
  });

  it('hashes tokens and PKCE verifiers the same way', () => {
    expect(hashToken('mp_token')).toBe('49733ada6757d7b5a0fae7ceaee98fb092312a16e6045f684decc9eafb1be509');
    expect(sha256Base64Url('verifier')).toBe('iMnq5o6zALKXGivsnlom_0F5_WYda32GHkxlV7mq7hQ');
  });
});

describe('SecretBox', () => {
  const key = generateKey();

  it('round-trips JSON and never stores plaintext', () => {
    const box = new SecretBox(key);
    const envelope = box.encryptJson({ token: 'super-secret' }, 'account:1');
    expect(envelope).toMatch(/^v1\.[\w-]{8}\.[\w-]+\.[\w-]+$/);
    expect(envelope).not.toContain('super-secret');
    expect(box.decryptJson(envelope, 'account:1')).toEqual({ token: 'super-secret' });
  });

  it('binds ciphertexts to their context', () => {
    const box = new SecretBox(key);
    const envelope = box.encrypt('x', 'account:1');
    expect(() => box.decrypt(envelope, 'account:2')).toThrow();
  });

  it('detects tampering', () => {
    const box = new SecretBox(key);
    const parts = box.encrypt('hello', 'ctx').split('.');
    const body = Buffer.from(parts[3]!, 'base64url');
    body[0]! ^= 1;
    parts[3] = body.toString('base64url');
    expect(() => box.decrypt(parts.join('.'), 'ctx')).toThrow();
  });

  it('supports key rotation through previous keys', () => {
    const oldBox = new SecretBox(key);
    const envelope = oldBox.encrypt('rotate me', 'ctx');
    const newKey = generateKey();
    const rotated = new SecretBox(newKey, [key]);
    expect(rotated.decrypt(envelope, 'ctx')).toBe('rotate me');
    expect(rotated.needsRotation(envelope)).toBe(true);
    expect(rotated.needsRotation(rotated.encrypt('fresh', 'ctx'))).toBe(false);
    expect(() => new SecretBox(newKey).decrypt(envelope, 'ctx')).toThrow(/unknown key/);
  });

  it('accepts base64, hex and long passphrases but rejects short keys', () => {
    expect(parseKey(Buffer.alloc(32, 1).toString('base64'))).toHaveLength(32);
    expect(parseKey('ab'.repeat(32))).toHaveLength(32);
    expect(parseKey('a passphrase that is definitely longer than 32 chars')).toHaveLength(32);
    expect(() => parseKey('short')).toThrow();
  });

  it('reads one key the same in hex, base64 and base64url, around spaces', () => {
    const bytes = Buffer.from(KAT_KEY, 'hex');
    expect(parseKey(KAT_KEY.toUpperCase())).toEqual(bytes);
    expect(parseKey(` ${bytes.toString('base64')}\n`)).toEqual(bytes);
    expect(parseKey(bytes.toString('base64url'))).toEqual(bytes);
    // 64 hex digits inside a longer string are a passphrase, not a hex key.
    expect(parseKey(` ${KAT_KEY}\n`)).toEqual(bytes);
    for (const passphrase of [`${KAT_KEY}00`, `x${KAT_KEY}`]) {
      const key = parseKey(passphrase);
      expect(key).toHaveLength(32);
      expect(key).not.toEqual(bytes);
    }
    // A passphrase needs 32 characters.
    expect(parseKey('p'.repeat(32))).toHaveLength(32);
    expect(() => parseKey('p'.repeat(31))).toThrow(/32 bytes/);
  });

  it('says when it runs on the development key', () => {
    expect(new SecretBox(undefined).usingDevelopmentKey).toBe(true);
    expect(new SecretBox(key).usingDevelopmentKey).toBe(false);
    expect(new SecretBox(undefined).primaryKeyId).not.toBe(new SecretBox(key).primaryKeyId);
  });

  it('refuses envelopes of another version, shape or a cut body', () => {
    const box = new SecretBox(key);
    const [, id, iv, body] = box.encrypt('', 'ctx').split('.') as [string, string, string, string];
    // An empty secret is exactly a tag long, and still opens.
    expect(box.decrypt(['v1', id, iv, body].join('.'), 'ctx')).toBe('');
    expect(() => box.decrypt(['v2', id, iv, body].join('.'), 'ctx')).toThrow(/Unsupported secret envelope/);
    expect(() => box.decrypt(['v1', id, iv].join('.'), 'ctx')).toThrow(/Unsupported secret envelope/);
    expect(() => box.decrypt(['v1', id, iv, body, 'x'].join('.'), 'ctx')).toThrow(/Unsupported/);
    const short = Buffer.from(body, 'base64url').subarray(1).toString('base64url');
    expect(() => box.decrypt(['v1', id, iv, short].join('.'), 'ctx')).toThrow(/Corrupted secret envelope/);
  });

  it('refuses a wrapped data key of the wrong size', () => {
    const box = new SecretBox(key);
    expect(() => box.unwrapKey(box.wrapKey(Buffer.alloc(16), 'dek'), 'dek')).toThrow(/Corrupted data key/);
    expect(box.unwrapKey(box.wrapKey(Buffer.alloc(32, 2), 'dek'), 'dek')).toEqual(Buffer.alloc(32, 2));
  });

  it('keeps one entry per key when a previous key repeats the primary', () => {
    const box = new SecretBox(key, [key, key]);
    expect(box.keyIds).toEqual([box.primaryKeyId]);
    expect(box.knowsKey(box.primaryKeyId)).toBe(true);
    expect(box.knowsKey('nope')).toBe(false);
  });

  it('derives distinct purpose keys', () => {
    const box = new SecretBox(key);
    expect(box.deriveKey('csrf').equals(box.deriveKey('signing'))).toBe(false);
  });
});

describe('DataKey (envelope encryption)', () => {
  const key = generateKey();

  it('encrypts with a per-record key that is stored only wrapped by the master key', () => {
    const box = new SecretBox(key);
    const dek = DataKey.generate();
    const wrapped = dek.wrap(box, 'account:1:dek');
    expect(wrapped).toMatch(/^v1\./);
    const envelope = dek.encryptJson({ token: 'super-secret' }, 'account:1:credentials');
    expect(envelope).toMatch(/^d1\.[\w-]+\.[\w-]+$/);
    expect(DataKey.isEnvelope(envelope)).toBe(true);
    expect(envelope).not.toContain('super-secret');
    const reopened = DataKey.unwrap(box, wrapped, 'account:1:dek');
    expect(reopened.decryptJson(envelope, 'account:1:credentials')).toEqual({ token: 'super-secret' });
  });

  it('binds wrapped keys and ciphertexts to their record', () => {
    const box = new SecretBox(key);
    const dek = DataKey.generate();
    const wrapped = dek.wrap(box, 'account:1:dek');
    expect(() => DataKey.unwrap(box, wrapped, 'account:2:dek')).toThrow();
    const envelope = dek.encrypt('x', 'account:1:credentials');
    expect(() => dek.decrypt(envelope, 'account:2:credentials')).toThrow();
    expect(() => DataKey.generate().decrypt(envelope, 'account:1:credentials')).toThrow();
  });

  it('survives master key rotation by re-wrapping only the data key', () => {
    const oldBox = new SecretBox(key);
    const dek = DataKey.generate();
    const wrapped = dek.wrap(oldBox, 'ctx');
    const envelope = dek.encrypt('payload', 'data');
    const rotated = new SecretBox(generateKey(), [key]);
    expect(rotated.needsRewrap(wrapped)).toBe(true);
    const rewrapped = DataKey.unwrap(rotated, wrapped, 'ctx').wrap(rotated, 'ctx');
    expect(rotated.needsRewrap(rewrapped)).toBe(false);
    expect(DataKey.unwrap(rotated, rewrapped, 'ctx').decrypt(envelope, 'data')).toBe('payload');
  });
});

describe('DataKey envelopes', () => {
  const box = new SecretBox(generateKey());

  it('refuses text envelopes of another version, shape or a cut body', () => {
    const dek = katDataKey(box);
    const [, iv, body] = dek.encrypt('', 'ctx').split('.') as [string, string, string];
    expect(dek.decrypt(['d1', iv, body].join('.'), 'ctx')).toBe('');
    expect(() => dek.decrypt(['d2', iv, body].join('.'), 'ctx')).toThrow(/Unsupported data envelope/);
    expect(() => dek.decrypt(['d1', iv].join('.'), 'ctx')).toThrow(/Unsupported data envelope/);
    expect(() => dek.decrypt(['d1', iv, body, 'x'].join('.'), 'ctx')).toThrow(/Unsupported data envelope/);
    const short = Buffer.from(body, 'base64url').subarray(1).toString('base64url');
    expect(() => dek.decrypt(['d1', iv, short].join('.'), 'ctx')).toThrow(/Corrupted data envelope/);
    expect(DataKey.isEnvelope('v1.x.y.z')).toBe(false);
  });

  it('encrypts files as bytes, bound to their context', () => {
    const dek = DataKey.generate();
    const data = Buffer.from([0, 1, 2, 255]);
    const sealed = dek.encryptBytes(data, 'file:1');
    expect(sealed[0]).toBe(1);
    expect(sealed).toHaveLength(1 + 12 + data.length + 16);
    expect(dek.decryptBytes(sealed, 'file:1')).toEqual(data);
    // A view into a bigger buffer (as the database driver hands it over) opens too.
    const padded = Buffer.concat([Buffer.alloc(5), sealed]);
    expect(dek.decryptBytes(padded.subarray(5), 'file:1')).toEqual(data);
    expect(() => dek.decryptBytes(sealed, 'file:2')).toThrow();
    expect(() => DataKey.generate().decryptBytes(sealed, 'file:1')).toThrow();
    // An empty file is exactly the minimum size, and still opens.
    expect(dek.decryptBytes(dek.encryptBytes(Buffer.alloc(0), 'f'), 'f')).toEqual(Buffer.alloc(0));
    const wrongVersion = Buffer.from(sealed);
    wrongVersion[0] = 2;
    expect(() => dek.decryptBytes(wrongVersion, 'file:1')).toThrow(/Unsupported binary envelope/);
    expect(() => dek.decryptBytes(sealed.subarray(0, 28), 'file:1')).toThrow(/Unsupported binary envelope/);
  });
});

describe('MacKeys', () => {
  it('needs a key, signs with the first and accepts any', () => {
    expect(() => new MacKeys([])).toThrow(/at least one key/);
    const [a, b] = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)];
    const both = new MacKeys([a, b]);
    const old = new MacKeys([b]);
    expect(both.verify('data', old.sign('data'))).toBe(true);
    expect(both.verify('data', both.sign('data'))).toBe(true);
    expect(old.verify('data', both.sign('data'))).toBe(false);
    expect(both.verify('other', both.sign('data'))).toBe(false);
    expect(both.acceptsSecret(old.secret)).toBe(true);
    expect(old.acceptsSecret(both.secret)).toBe(false);
  });
});

describe('passwords', () => {
  it('hashes with scrypt and verifies', async () => {
    const hash = await hashPassword('correct horse');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('correct horse', hash)).toBe(true);
    expect(await verifyPassword('wrong', hash)).toBe(false);
    expect(await verifyPassword('x', 'garbage')).toBe(false);
    // Another scheme or a cut hash is a refusal, never a crash.
    expect(await verifyPassword('correct horse', hash.replace(/^scrypt/, 'bcrypt'))).toBe(false);
    expect(await verifyPassword('correct horse', hash.split('$').slice(0, 5).join('$'))).toBe(false);
    // Passwords are compared after Unicode normalization (NFKC): "ﬁ" and "fi" are one password.
    expect(await verifyPassword('ﬁle', await hashPassword('file'))).toBe(true);
  });
});
