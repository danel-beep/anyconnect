import { describe, expect, it } from 'vitest';
import {
  actionNames,
  currentActionName,
  currentActionNames,
  currentToolName,
  schemaVersion,
  upgradeAccount,
  upgradeInput,
} from '../src/connectors/migrations.js';
import type { ConnectorMigration } from '../src/connectors/sdk.js';

const migrations: ConnectorMigration[] = [
  {
    note: 'v2: token moved from settings to credentials',
    account: ({ config: { token, ...config }, credentials }) => ({
      config,
      credentials: token === undefined ? credentials : { ...credentials, token },
    }),
    renamedActions: { post: 'send' },
    inputs: { send: ({ to, ...rest }) => (to === undefined ? rest : { ...rest, chat: to }) },
  },
  {
    note: 'v3: reading needs a new scope; send renamed again, ping removed',
    addedScopes: ['read'],
    renamedActions: { send: 'send_message' },
    removedActions: ['ping'],
    inputs: { send_message: ({ body, ...rest }) => (body === undefined ? rest : { ...rest, text: body }) },
  },
];
const service = { id: 'chat', name: 'Chat', migrations };

describe('connector migrations', () => {
  it('counts versions from the steps', () => {
    expect(schemaVersion({})).toBe(1);
    expect(schemaVersion(service)).toBe(3);
  });

  it('upgrades an account through every step after its version', () => {
    const stored = { config: { token: 't', region: 'eu' }, credentials: {} };
    expect(upgradeAccount(service, null, stored, ['read'])).toEqual({
      ok: true,
      version: 3,
      stored: { config: { region: 'eu' }, credentials: { token: 't' } },
    });
    // Saved at v2 already: the first step is skipped.
    expect(upgradeAccount(service, 2, stored, ['read'])).toMatchObject({ stored });
    // Up to date: nothing to do.
    expect(upgradeAccount(service, 3, stored)).toEqual({ ok: true, version: 3, stored });
  });

  it('asks for a new sign-in for a scope the OAuth sign-in lacks, not for token accounts', () => {
    const stored = { config: {}, credentials: {} };
    expect(upgradeAccount(service, 2, stored, ['write'])).toEqual({
      ok: false,
      reason: expect.stringMatching(/Chat needs a new permission \(read\): sign the account in again/),
    });
    expect(upgradeAccount(service, 2, stored, undefined)).toMatchObject({ ok: true });
  });

  it('passes on a step that cannot carry the account over', () => {
    const strict = {
      name: 'Strict',
      migrations: [{ note: 'tokens gone', account: () => ({ reconnect: 'Connect again with OAuth' }) }],
    };
    expect(upgradeAccount(strict, null, { config: {}, credentials: {} })).toEqual({
      ok: false,
      reason: 'Connect again with OAuth',
    });
  });

  it('follows renames across steps and forgets removed actions', () => {
    expect(currentActionName(service, 'post')).toBe('send_message');
    expect(currentActionName(service, 'send')).toBe('send_message');
    expect(currentActionName(service, 'read')).toBe('read');
    expect(currentActionName(service, 'ping')).toBeUndefined();
    expect(currentActionNames(service, ['post', 'send', 'ping', 'read'])).toEqual(['send_message', 'read']);
    expect(actionNames(service, 'send_message')).toEqual(['send_message', 'post', 'send']);
    expect(currentToolName(service, 'chat_post')).toBe('chat_send_message');
    expect(currentToolName(service, 'chat_ping')).toBe('chat_ping');
    expect(currentToolName(service, 'mail_post')).toBe('mail_post');
  });

  it('upgrades saved arguments through each step under the name the action had then', () => {
    expect(upgradeInput(service, 'send_message', { to: 'c1', body: 'hi' })).toEqual({
      chat: 'c1',
      text: 'hi',
    });
    expect(upgradeInput(service, 'send_message', { chat: 'c1', text: 'hi' })).toEqual({
      chat: 'c1',
      text: 'hi',
    });
    expect(upgradeInput(service, 'read', { to: 'x' })).toEqual({ to: 'x' });
  });
});
