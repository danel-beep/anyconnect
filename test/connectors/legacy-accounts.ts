/**
 * Accounts and saved calls as earlier versions of the hub stored them, one or more per older
 * schema version of every service whose stored shape changed (`connectors/migrations.ts`).
 * `schema-versions.test.ts` checks each is carried over (or asks for a new sign-in, with a reason)
 * and fails when a service gets a new version without an old account here.
 *
 * When you add a migration step: copy the shapes the previous release saved (its config and
 * credentials schemas, `git show <commit>:src/connectors/builtin/<service>.ts`), not the new ones.
 */

export interface LegacyAccount {
  connector: string;
  /** The schema version it was saved at; null: saved before versioning (read as 1). */
  version: number | null;
  /** When and where this shape was current, for whoever reads a failure. */
  savedBy: string;
  config: Record<string, unknown>;
  credentials: Record<string, unknown>;
  /** `works`: carried over and valid now; `reconnect`: the user is asked to sign in again (matching reason). */
  expect: 'works' | { reconnect: RegExp };
  /** Arguments of calls saved with it (triggers, held-back calls): `upgraded` is what they become. */
  calls?: Array<{ action: string; input: Record<string, unknown>; upgraded?: Record<string, unknown> }>;
}

const BOT_TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0';

export const LEGACY_ACCOUNTS: LegacyAccount[] = [
  {
    connector: 'zendesk',
    version: null,
    savedBy: 'Nov 5–26 2026 (PR #33 to #146): agent email + API token',
    config: { subdomain: 'acme', email: 'agent@acme.com' },
    credentials: { apiToken: 'a'.repeat(40) },
    expect: { reconnect: /no longer accepts API tokens.*OAuth client/ },
  },
  {
    connector: 'zendesk',
    version: null,
    savedBy: 'deploy overlap: the previous release (already on OAuth clients) saved it without a version',
    config: { subdomain: 'acme' },
    credentials: { clientId: 'manyplug', clientSecret: 's'.repeat(32) },
    expect: 'works',
  },
  {
    connector: 'telegram',
    version: null,
    savedBy: 'Nov 5–6 2026 (PR #61 to #89): personal account with mode "user"',
    config: { mode: 'user', botApiUrl: 'https://api.telegram.org' },
    credentials: {},
    expect: 'works',
  },
  {
    connector: 'telegram',
    version: null,
    savedBy: 'Nov 5–6 2026 (before PR #89): a bot left behind by migration 0024 (saved while it ran)',
    config: { mode: 'bot', botApiUrl: 'https://api.telegram.org' },
    credentials: { botToken: BOT_TOKEN },
    expect: { reconnect: /Telegram bot.*Telegram Bot/ },
  },
  {
    connector: 'telegram',
    version: null,
    savedBy: 'Nov 5 2026 (before PR #61): a bot with no mode (bot was the default)',
    config: {},
    credentials: { botToken: BOT_TOKEN },
    expect: { reconnect: /Telegram bot/ },
  },
  {
    connector: 'telegram_bot',
    version: null,
    savedBy: 'Nov 6 2026 (PR #89 to #74): own bot, before the hub bot option',
    config: { botApiUrl: 'https://api.telegram.org' },
    credentials: { botToken: BOT_TOKEN },
    expect: 'works',
  },
  {
    connector: 'pipedrive',
    version: null,
    savedBy: 'Nov 5–26 2026 (PR #33 to #146): API v1, one email and phone per person',
    config: {},
    credentials: { apiToken: 'f'.repeat(40) },
    expect: 'works',
    calls: [
      {
        action: 'create_person',
        input: { name: 'Ann Lee', email: 'ann@acme.com', phone: '+44 20 7946 0000', org_id: 7 },
        upgraded: {
          name: 'Ann Lee',
          org_id: 7,
          emails: [{ value: 'ann@acme.com' }],
          phones: [{ value: '+44 20 7946 0000' }],
        },
      },
      {
        action: 'create_person',
        input: { name: 'Bo', emails: [{ value: 'bo@acme.com', label: 'work' }] },
        upgraded: { name: 'Bo', emails: [{ value: 'bo@acme.com', label: 'work' }] },
      },
      { action: 'create_deal', input: { title: 'Renewal', value: 1200, currency: 'USD' } },
    ],
  },
  {
    connector: 'notion',
    version: null,
    savedBy: 'Nov 4–26 2026 (PR #10 to #146): internal integration secret, Notion-Version 2025-09-03',
    config: {},
    credentials: { token: 'ntn_123456789012345678901234567890123456789012345' },
    expect: 'works',
  },
];
