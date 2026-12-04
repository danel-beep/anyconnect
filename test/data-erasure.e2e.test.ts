import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetDatabase, startTestHub, type TestHub } from './helpers.js';
import { seedScale } from './perf/scale-data.js';

/**
 * Deleting really erases (privacy policy, "Retention and deletion"; /trust, "How to delete your
 * data"). After a person, a service account, a team or an AI app is deleted, no row anywhere in the
 * database may still name it: the sweep reads every text, array and JSON column of every table, so a
 * new table that keeps someone's data after deletion fails here without anyone remembering to add it.
 *
 * What stays on purpose is listed in `KEPT` with the reason; the policy has to say the same.
 */
const KEPT: Record<string, string> = {
  // An account removed from a trigger or a profile is left as a dead reference rather than dropped:
  // an empty list means "every account", so dropping the last one would widen what they reach.
  'triggers.account_ids': 'stale account reference: the trigger watches nothing until edited',
  'personas.account_ids': 'stale account reference: the profile no longer reaches that account',
};

/** Person 1 is deleted; person 2 stays (seeded by `seedScale`, ids `u00001`, `w00001`, `a00001_1`…). */
const PERSON_1 = [
  'u00001',
  'w00001',
  'a00001_',
  'user1@example.com',
  'g00001_',
  'c00001_',
  'ch1_',
  'm1_',
  'ob1_',
];
const PERSON_2 = ['u00002', 'w00002', 'a00002_'];

/** Every `table.column` (text, array or JSON) where a row still mentions one of `needles`. */
async function mentions(pool: pg.Pool, needles: string[]): Promise<string[]> {
  const { rows: columns } = await pool.query<{ table: string; column: string }>(
    `select c.table_name as table, c.column_name as column
       from information_schema.columns c
       join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
      where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
        and c.data_type in ('text', 'character varying', 'jsonb', 'json', 'ARRAY')
      order by 1, 2`,
  );
  const patterns = needles.map((n) => `%${n.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
  const found: string[] = [];
  for (const { table, column } of columns) {
    const { rows } = await pool.query(
      `select 1 from "${table}" where "${column}"::text like any($1::text[]) limit 1`,
      [patterns],
    );
    if (rows.length) found.push(`${table}.${column}`);
  }
  return found;
}

const unexpected = (found: string[]) => found.filter((where) => !(where in KEPT));

describe('deleting erases everything that belongs to it', () => {
  let hub: TestHub;
  let pool: pg.Pool;

  const sql = (text: string, params: unknown[] = []) => pool.query(text, params);

  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub({ seed: false });
    pool = hub.services.database.pool;
    await seedScale(pool, {
      users: 2,
      accountsPerUser: 3,
      days: 10,
      toolCallsPerUser: 20,
      messengerShare: 1,
      chatsPerMessenger: 10,
      messagesPerMessenger: 10,
      triggersPerUser: 2,
      triggerEventsPerTrigger: 3,
      pendingCallsPerUser: 2,
      grantsPerUser: 2,
      tokensPerGrant: 2,
    });
    // What the scale seed leaves out: sign-in, vault, keys, rules, messenger state, quick-connect
    // links, attribution, and a team person 2 owns where person 1 has an account and a trigger.
    for (const n of [1, 2]) {
      const u = `u0000${n}`;
      const w = `w0000${n}`;
      const a = `a0000${n}_1`;
      await sql(`update workspaces set kind = 'personal' where id = $1`, [w]);
      await sql(
        `insert into user_identities (provider, subject, user_id, email) values ('google', $1, $2, $3)`,
        [`sub-${u}`, u, `user${n}@example.com`],
      );
      await sql(`insert into user_totp (user_id, secret_encrypted) values ($1, 'x')`, [u]);
      await sql(`insert into user_recovery_codes (code_hash, user_id) values ($1, $2)`, [`rc-${u}`, u]);
      await sql(
        `insert into webauthn_credentials (id, user_id, credential_id, public_key, device_type, name)
         values ($1, $2, $3, 'x', 'multiDevice', 'Laptop')`,
        [`wa-${u}`, u, `cred-${u}`],
      );
      await sql(`insert into user_vaults (user_id, public_key) values ($1, 'x')`, [u]);
      await sql(`insert into vault_wraps (user_id, kind, ref, wrapped) values ($1, 'device', $2, 'x')`, [
        u,
        `dev-${u}`,
      ]);
      await sql(
        `insert into pending_logins (token_hash, user_id, expires_at) values ($1, $2, now() + interval '5 minutes')`,
        [`pl-${u}`, u],
      );
      await sql(
        `insert into notification_channels (id, user_id, kind, label) values ($1, $2, 'telegram', 'me')`,
        [`nc-${u}`, u],
      );
      await sql(
        `insert into user_attribution (user_id, source, medium, matched) values ($1, 'google', 'organic', true)`,
        [u],
      );
      await sql(
        `insert into api_tokens (id, workspace_id, user_id, name, token_hash, token_prefix, ai_client_id)
         values ($1, $2, $3, 'laptop', $4, 'mp_', $5)`,
        [`tok-${u}`, w, u, `th-${u}`, `c0000${n}_1`],
      );
      await sql(
        `insert into ai_keys (id, workspace_id, provider, label, model, key_encrypted, key_hint)
         values ($1, $2, 'openai', 'Mine', 'gpt-5-mini', 'x', '1234')`,
        [`ak-${u}`, w],
      );
      await sql(
        `insert into personas (id, workspace_id, slug, name, account_ids) values ($1, $2, $3, 'Work', $4)`,
        [`ps-${u}`, w, `work-${n}`, [a]],
      );
      await sql(
        `insert into access_rules (id, workspace_id, ai_client_id, account_id, access)
         values ($1, $2, $3, $4, 'read')`,
        [`ar-${u}`, w, `c0000${n}_1`, a],
      );
      await sql(
        `insert into standing_approvals (id, workspace_id, user_id, holder, connector_id, account_id, actions, scope,
                                         granted_by, max_uses, expires_at)
         values ($1, $2, $3, 'oauth:x', 'telegram', $4, '{send}', 'chat', $3, 5, now() + interval '1 day')`,
        [`sa-${u}`, w, u, a],
      );
      await sql(
        `insert into messenger_state (account_id, key, value_encrypted) values ($1, 'session', 'x')`,
        [a],
      );
      await sql(
        `insert into telegram_links (id, code_hash, code_encrypted, workspace_id, user_id, account_id, expires_at)
         values ($1, $2, 'x', $3, $4, $5, now() + interval '1 hour')`,
        [`tl-${u}`, `tlh-${u}`, w, u, a],
      );
    }
    await sql(
      `insert into workspaces (id, name, slug, kind, billing_user_id) values ('wteam', 'Team', 'team', 'team', 'u00002')`,
    );
    await sql(
      `insert into workspace_members (workspace_id, user_id, role) values ('wteam', 'u00002', 'owner'), ('wteam', 'u00001', 'member')`,
    );
    await sql(
      `insert into accounts (id, workspace_id, owner_user_id, connector_id, name, label)
       values ('ateam_own', 'wteam', 'u00001', 'demo', 'mine', 'Mine'), ('ateam_shared', 'wteam', null, 'demo', 'shared', 'Shared')`,
    );
    await sql(
      `insert into triggers (id, workspace_id, user_id, name, source, account_ids, action_kind, spec_encrypted)
       values ('tteam_1', 'wteam', 'u00001', 'Watch', 'message', '{ateam_shared}', 'notify', 'x')`,
    );
  });

  afterAll(async () => {
    await hub?.close();
  });

  it('a person: their profile, workspaces, accounts, keys, chats and history', async () => {
    // The sweep sees both people before anything is deleted.
    expect((await mentions(pool, PERSON_1)).length).toBeGreaterThan(30);

    await hub.services.users.delete('u00001');

    expect(unexpected(await mentions(pool, PERSON_1))).toEqual([]);
    // Their own account in the team went with them; the team and person 2 are untouched.
    expect(unexpected(await mentions(pool, ['ateam_own', 'tteam_1']))).toEqual([]);
    expect((await sql(`select 1 from accounts where id = 'ateam_shared'`)).rowCount).toBe(1);
    expect((await mentions(pool, PERSON_2)).length).toBeGreaterThan(30);
  });

  it('a service account: its keys, chats, sending queue, session, trigger runs and rules', async () => {
    const messenger = 'a00002_1';
    await hub.services.accounts.delete('w00002', messenger);

    expect(unexpected(await mentions(pool, [messenger, 'ch2_', 'm2_', 'ob2_']))).toEqual([]);
    // The rest of person 2 is still there.
    expect((await sql(`select 1 from accounts where id = 'a00002_2'`)).rowCount).toBe(1);
  });

  it('an AI app: only once disconnected, and then with its rules', async () => {
    const s = hub.services;
    await expect(s.aiApps.forget('w00002', 'c00002_1')).rejects.toMatchObject({ code: 'app_connected' });
    await s.aiApps.disconnect('w00002', 'c00002_1');
    await s.aiApps.forget('w00002', 'c00002_1');

    expect(unexpected(await mentions(pool, ['c00002_1']))).toEqual([]);
    // Its sign-ins and tokens stop working at once (their hashes go with the grant within 30 days,
    // `maintenance`).
    expect(
      (await sql(`select 1 from oauth_tokens where grant_id = 'g00002_1' and revoked_at is null`)).rowCount,
    ).toBe(0);
    expect(
      (await sql(`select 1 from oauth_grants where id = 'g00002_1' and revoked_at is null`)).rowCount,
    ).toBe(0);
    expect(
      (await sql(`select revoked_at from api_tokens where id = 'tok-u00002'`)).rows[0].revoked_at,
    ).not.toBeNull();
  });

  it('a team: its accounts, members, triggers and everything kept for it', async () => {
    await hub.services.teams.deleteTeam('u00002', 'wteam');

    expect(unexpected(await mentions(pool, ['wteam', 'ateam_shared']))).toEqual([]);
    expect((await sql(`select 1 from users where id = 'u00002'`)).rowCount).toBe(1);
  });

  it('the last person: nothing of anyone is left', async () => {
    await hub.services.users.delete('u00002');

    expect(unexpected(await mentions(pool, [...PERSON_1, ...PERSON_2, 'user2@example.com']))).toEqual([]);
  });
});
