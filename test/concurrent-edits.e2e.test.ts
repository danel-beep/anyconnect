import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Principal } from '../src/core/principal.js';
import { aiKeys, triggers as triggerTable } from '../src/db/schema.js';
import { isEditConflict } from '../src/lib/revisions.js';
import { registryWithFakeChat } from './fake-messenger.js';
import { resetDatabase, startTestHub, TestBrowser, type TestHub } from './helpers.js';

/**
 * The same things changed from several places at once: two windows of one user, a teammate, the AI
 * app. A save made from an older page never silently undoes a newer change (src/lib/revisions.ts),
 * partial changes made at the same moment both stay, a button acts on what it showed, and a page about
 * something deleted elsewhere says so instead of breaking.
 */
describe('concurrent edits', () => {
  let hub: TestHub;
  let workspaceId: string;
  let session: Principal;
  let demoAccount: string;
  let browser: TestBrowser;
  let csrf: string;

  const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  const revisionOf = (html: string, form = '') => {
    const start = form ? html.indexOf(form) : 0;
    return /name="revision" value="(\d+)"/.exec(html.slice(start))![1]!;
  };
  const page = async (path: string) => (await browser.request(path)).text();
  const triggers = () => hub.services.triggers.service;
  const newTrigger = () =>
    triggers().create(session, {
      name: 'From Alice',
      when: 'message',
      filter: { from: 'Alice' },
      do: 'check',
      task: 'Summarize it',
    });
  /** The edit form as a user would post it, from what the page showed. */
  const editForm = (html: string, change: Record<string, string>) => ({
    csrf: csrfOf(html),
    revision: revisionOf(html, 'id="trigger-edit"'),
    enabled: 'on',
    name: 'From Alice',
    account: 'message:',
    from: 'Alice',
    do: 'check',
    task: 'Summarize it',
    dailyLimit: '200',
    ...change,
  });

  beforeAll(async () => {
    await resetDatabase();
    hub = await startTestHub({ connectors: (deps) => registryWithFakeChat(deps), seed: false });
    const workspace = (await hub.services.db.query.workspaces.findFirst())!;
    const user = (await hub.services.db.query.users.findFirst())!;
    workspaceId = workspace.id;
    session = { kind: 'session', userId: user.id, workspaceId, scopes: [] };
    // Notes are checked in English (the test login's profile may say Russian).
    await hub.services.users.setProfile(user.id, { name: null, locale: 'en' });
    demoAccount = (
      await hub.services.accounts.create(workspaceId, {
        connectorId: 'demo',
        name: 'main',
        label: 'Main',
        credentials: { secret: 's' },
      })
    ).id;
    browser = new TestBrowser(hub.baseUrl);
    await browser.login();
    csrf = csrfOf(await page('/app/settings'));
  });

  afterAll(async () => {
    await hub?.close();
  });

  beforeEach(async () => {
    await hub.services.db.delete(triggerTable);
  });

  it('refuses a trigger save made from an older page, keeps what the user typed and saves it on purpose', async () => {
    const trigger = await newTrigger();
    // Two windows open the edit page.
    const first = await page(`/app/triggers/${trigger.id}`);
    const second = await page(`/app/triggers/${trigger.id}`);
    expect(first).toContain('id="trigger-edit-live" data-poll="10"');

    const saved = await browser.request(`/app/triggers/${trigger.id}`, {
      form: editForm(first, { task: 'Tell me who wrote' }),
    });
    expect(saved.status).toBe(303);

    // The second window still shows the old version: its save does not undo the first one.
    const refused = await browser.request(`/app/triggers/${trigger.id}`, {
      form: editForm(second, { name: 'Alice only', task: 'Draft a reply' }),
    });
    expect(refused.status).toBe(409);
    const conflict = await refused.text();
    expect(conflict).toContain('Not saved yet: this trigger was changed somewhere else');
    // What the user typed is still in the form, and the form is not refreshed under them.
    expect(conflict).toContain('value="Alice only"');
    expect(conflict).toContain('Draft a reply');
    expect(conflict).not.toContain('data-poll="10"');
    expect((await triggers().settings(workspaceId, trigger.id)).action).toMatchObject({
      task: 'Tell me who wrote',
    });

    // Saving again from that page replaces the other change: now on purpose.
    const again = await browser.request(`/app/triggers/${trigger.id}`, {
      form: editForm(conflict, { name: 'Alice only', task: 'Draft a reply' }),
    });
    expect(again.status).toBe(303);
    expect(await triggers().settings(workspaceId, trigger.id)).toMatchObject({
      name: 'Alice only',
      action: { task: 'Draft a reply' },
    });
  });

  it('refuses a trigger save over a change the AI app made meanwhile', async () => {
    const trigger = await newTrigger();
    const opened = await page(`/app/triggers/${trigger.id}`);
    // The AI app changes the filter (no revision: merged into the newest version).
    await triggers().update(session, trigger.id, { filter: { from: 'Bob' } });
    const refused = await browser.request(`/app/triggers/${trigger.id}`, {
      form: editForm(opened, { task: 'Mine' }),
    });
    expect(refused.status).toBe(409);
    expect((await triggers().settings(workspaceId, trigger.id)).filter).toEqual({ from: 'Bob' });
  });

  it('keeps both of two partial trigger changes made at the same moment', async () => {
    for (let round = 0; round < 5; round++) {
      const trigger = await newTrigger();
      await Promise.all([
        triggers().update(session, trigger.id, { filter: { from: `Bob ${round}` } }),
        triggers().update(session, trigger.id, { do: 'check', task: `Task ${round}` }),
        triggers().update(session, trigger.id, { dailyLimit: 10 + round }),
        triggers().update(session, trigger.id, { name: `Renamed ${round}` }),
      ]);
      expect(await triggers().settings(workspaceId, trigger.id)).toMatchObject({
        name: `Renamed ${round}`,
        filter: { from: `Bob ${round}` },
        action: { task: `Task ${round}` },
        dailyLimit: 10 + round,
        revision: 4,
      });
    }
  });

  it('turns a trigger off with a stale "Turn off" button even if it was already off', async () => {
    const trigger = await newTrigger();
    await triggers().update(session, trigger.id, { enabled: false });
    await browser.request(`/app/triggers/${trigger.id}/toggle`, { form: { csrf, enabled: '0' } });
    expect((await triggers().settings(workspaceId, trigger.id)).enabled).toBe(false);
  });

  it('says a trigger was deleted elsewhere instead of breaking the open form', async () => {
    const trigger = await newTrigger();
    const opened = await page(`/app/triggers/${trigger.id}`);
    await triggers().delete(workspaceId, trigger.id);

    // The open page's live refresh learns it is gone (site.js shows the note).
    const live = await browser.request(`/app/triggers/${trigger.id}`, { headers: { 'x-live-update': '1' } });
    expect(live.status).toBe(410);
    expect(opened).toContain('data-gone-note');

    // Saving goes back to the list with a note, not to an error page.
    const saved = await browser.request(`/app/triggers/${trigger.id}`, { form: editForm(opened, {}) });
    expect(saved.status).toBe(303);
    expect(saved.headers.get('location')).toBe('/app/triggers');
    expect(await page('/app/triggers')).toContain('This trigger was deleted somewhere else');

    // So do the list's buttons, and the edit page itself.
    const toggled = await browser.request(`/app/triggers/${trigger.id}/toggle`, {
      form: { csrf, enabled: '0' },
    });
    expect(toggled.headers.get('location')).toBe('/app/triggers');
    const deleted = await browser.request(`/app/triggers/${trigger.id}/delete`, { form: { csrf } });
    expect(deleted.headers.get('location')).toBe('/app/triggers');
    expect(await page('/app/triggers')).toContain('Trigger deleted.');
    const reopened = await browser.request(`/app/triggers/${trigger.id}`);
    expect(reopened.status).toBe(302);
    expect(reopened.headers.get('location')).toBe('/app/triggers');
  });

  it('shows triggers made or changed elsewhere in the live list', async () => {
    const empty = await page('/app/triggers');
    expect(empty).toContain('id="trigger-list" data-poll="10"');
    await newTrigger();
    const live = await (await browser.request('/app/triggers', { headers: { 'x-live-update': '1' } })).text();
    expect(live).toContain('From Alice');
  });

  it('refuses an account tools save made from an older page', async () => {
    const first = await page(`/app/accounts/${demoAccount}`);
    const second = await page(`/app/accounts/${demoAccount}`);
    expect(first).toContain('id="account-live" data-poll="10"');
    const tools = 'action="/app/accounts/' + demoAccount + '/tools"';

    // Window one turns off everything but echo.
    await browser.request(`/app/accounts/${demoAccount}/tools`, {
      form: { csrf, revision: revisionOf(first, tools), 'on.echo': 'on' },
    });
    const after = (await hub.services.accounts.get(workspaceId, demoAccount)).settings.disabledActions;
    expect(after?.length).toBeGreaterThan(0);

    // Window two still shows every tool on: its save would turn them all back on. Refused.
    const refused = await browser.request(`/app/accounts/${demoAccount}/tools`, {
      form: { csrf, revision: revisionOf(second, tools) },
    });
    expect(refused.status).toBe(303);
    expect((await hub.services.accounts.get(workspaceId, demoAccount)).settings.disabledActions).toEqual(
      after,
    );
    expect(await page(`/app/accounts/${demoAccount}`)).toContain(
      'Not saved: this was changed somewhere else',
    );

    // From the current page it saves.
    const current = await page(`/app/accounts/${demoAccount}`);
    await browser.request(`/app/accounts/${demoAccount}/tools`, {
      form: { csrf, revision: revisionOf(current, tools), 'on.echo': 'on', 'on.account_info': 'on' },
    });
    expect(
      (await hub.services.accounts.get(workspaceId, demoAccount)).settings.disabledActions,
    ).not.toContain('whoami');
    await hub.services.accounts.update(workspaceId, demoAccount, { settings: { disabledActions: [] } });
  });

  it('keeps both of two partial account changes made at the same moment', async () => {
    const before = (await hub.services.accounts.get(workspaceId, demoAccount)).revision;
    await Promise.all([
      hub.services.accounts.update(workspaceId, demoAccount, { label: 'Renamed' }),
      hub.services.accounts.update(workspaceId, demoAccount, { settings: { disabledActions: ['echo'] } }),
      hub.services.accounts.update(workspaceId, demoAccount, { enabled: false }),
      hub.services.accounts.update(workspaceId, demoAccount, { credentials: { secret: 't' } }),
    ]);
    const row = await hub.services.accounts.get(workspaceId, demoAccount);
    expect(row).toMatchObject({ label: 'Renamed', enabled: false, settings: { disabledActions: ['echo'] } });
    expect(row.revision).toBe(before + 4);
    await hub.services.accounts.update(workspaceId, demoAccount, {
      label: 'Main',
      enabled: true,
      settings: { disabledActions: [] },
    });
  });

  it('pauses an account with a stale "Pause" button instead of turning it back on', async () => {
    const opened = await page(`/app/accounts/${demoAccount}`);
    expect(opened).toMatch(/name="enabled" value="0"/);
    // Paused in another window meanwhile.
    await hub.services.accounts.update(workspaceId, demoAccount, { enabled: false });
    await browser.request(`/app/accounts/${demoAccount}/toggle`, {
      form: { csrf, back: `/app/accounts/${demoAccount}`, enabled: '0' },
    });
    expect((await hub.services.accounts.get(workspaceId, demoAccount)).enabled).toBe(false);
    await browser.request(`/app/accounts/${demoAccount}/toggle`, {
      form: { csrf, back: `/app/accounts/${demoAccount}`, enabled: '1' },
    });
    expect((await hub.services.accounts.get(workspaceId, demoAccount)).enabled).toBe(true);
  });

  it('says an account was removed elsewhere instead of showing an error page', async () => {
    const other = await hub.services.accounts.create(workspaceId, {
      connectorId: 'demo',
      name: 'spare',
      label: 'Spare',
      credentials: { secret: 's' },
    });
    const opened = await page(`/app/accounts/${other.id}`);
    await hub.services.accounts.delete(workspaceId, other.id);
    const live = await browser.request(`/app/accounts/${other.id}`, { headers: { 'x-live-update': '1' } });
    expect(live.status).toBe(410);
    const saved = await browser.request(`/app/accounts/${other.id}/rename`, {
      form: { csrf, back: `/app/accounts/${other.id}`, label: 'New name' },
    });
    expect(saved.headers.get('location')).toBe('/app/services');
    expect(await page('/app/services')).toContain('This account was removed somewhere else');
    expect(opened).toContain('data-gone-note');
  });

  it('refuses an AI key save made from an older page', async () => {
    await hub.services.db.delete(aiKeys);
    const key = await hub.services.triggers.keys.create(workspaceId, {
      provider: 'openai',
      key: 'sk-test-0123456789abcdef',
      dailyRuns: 200,
    });
    const opened = await page('/app/ai');
    expect(opened).toContain('id="ai-keys-live" data-poll="10"');
    // The AI app raises the limit meanwhile.
    await hub.services.triggers.service.updateAiKey(workspaceId, key.id, { dailyRuns: 500 });
    await browser.request(`/app/ai/${key.id}`, {
      form: { csrf, revision: revisionOf(opened, `action="/app/ai/${key.id}"`), model: '', dailyRuns: '50' },
    });
    expect((await hub.services.triggers.keys.get(workspaceId, key.id)).dailyRuns).toBe(500);
    const current = await page('/app/ai');
    expect(current).toContain('Not saved: this was changed somewhere else');
    await browser.request(`/app/ai/${key.id}`, {
      form: { csrf, revision: revisionOf(current, `action="/app/ai/${key.id}"`), model: '', dailyRuns: '50' },
    });
    expect((await hub.services.triggers.keys.get(workspaceId, key.id)).dailyRuns).toBe(50);
  });

  it('refuses an access profile save made from an older page and handles one deleted elsewhere', async () => {
    const profile = await hub.services.personas.create(workspaceId, {
      slug: 'work',
      name: 'Work',
      accountIds: [demoAccount],
      maxAccess: 'full',
    });
    const opened = await page(`/app/profiles/${profile.id}`);
    expect(opened).toContain('id="profile-settings" data-poll="10"');
    const form = {
      csrf,
      revision: revisionOf(opened, 'id="profile-settings"'),
      name: 'Work (read only)',
      note: '',
      maxAccess: 'read',
      [`account.${demoAccount}`]: 'on',
    };
    // A teammate renames it meanwhile.
    await hub.services.personas.update(workspaceId, profile.id, { name: 'Office' });
    await browser.request(`/app/profiles/${profile.id}`, { form });
    expect((await hub.services.personas.get(workspaceId, profile.id)).name).toBe('Office');

    await hub.services.personas.delete(workspaceId, profile.id);
    const saved = await browser.request(`/app/profiles/${profile.id}`, { form });
    expect(saved.headers.get('location')).toBe('/app/profiles');
    expect(await page('/app/profiles')).toContain('This access profile was deleted somewhere else');
    const live = await browser.request(`/app/profiles/${profile.id}`, { headers: { 'x-live-update': '1' } });
    expect(live.status).toBe(410);
  });

  it('keeps both of two workspace settings changed at the same moment', async () => {
    for (let round = 0; round < 5; round++) {
      const listing = round % 2 ? 'direct' : 'discovery';
      const confirmIn = round % 2 ? 'chat' : 'link';
      await Promise.all([
        hub.services.admin.updateSettings(workspaceId, { toolListing: listing }),
        hub.services.admin.updateSecurity(workspaceId, { confirmIn }),
        hub.services.admin.updateSecurity(workspaceId, { undoWindowSeconds: 10 + round }),
        hub.services.admin.updateSettings(workspaceId, {
          toolExposure: round % 2 ? 'per_account' : 'grouped',
        }),
      ]);
      const settings = await hub.services.admin.settings(workspaceId);
      expect(settings).toMatchObject({
        toolListing: listing,
        toolExposure: round % 2 ? 'per_account' : 'grouped',
        security: { confirmIn, undoWindowSeconds: 10 + round },
      });
    }
  });

  it('gives up with a conflict, not a lost change, when the row keeps changing', async () => {
    const trigger = await newTrigger();
    const error = await triggers()
      .update(session, trigger.id, { name: 'Late' }, 0)
      .then(
        () => triggers().update(session, trigger.id, { name: 'Later' }, 0),
        (e) => e,
      )
      .catch((e) => e);
    expect(isEditConflict(error)).toBe(true);
    expect((await triggers().settings(workspaceId, trigger.id)).name).toBe('Late');
  });
});
