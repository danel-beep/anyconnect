import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { personMarker, startSpanDays } from '../src/billing/start-claims.js';
import { canonicalMailbox } from '../src/core/identity.js';
import { accounts, rateCounters, startClaims, users, workspaces } from '../src/db/schema.js';
import { newId } from '../src/lib/ids.js';
import { FakeOidc } from './fake-oidc.js';
import { resetDatabase, startTestHub, TestBrowser, type TestHub } from './helpers.js';

const DAY = 86_400_000;

describe('who counts as the same person', () => {
  it('reads one mailbox behind address variants', () => {
    expect(canonicalMailbox(' Ann.Lee+promo@GoogleMail.com ')).toBe('annlee@gmail.com');
    expect(canonicalMailbox('ann.lee@gmail.com')).toBe('annlee@gmail.com');
    // Dots matter outside Gmail; a +tag does not.
    expect(canonicalMailbox('ann.lee+news@example.com')).toBe('ann.lee@example.com');
    for (const bad of ['', 'ann', '@example.com', 'ann@', 'ann@localhost', '+x@example.com'])
      expect(canonicalMailbox(bad)).toBeUndefined();
  });

  it('takes mailboxes, phone numbers and handles, never names or hosts', () => {
    expect(personMarker('gmail', 'Ann.Lee@gmail.com')).toBe('mail:annlee@gmail.com');
    expect(personMarker('telegram', '+44 7700 900123')).toBe('phone:447700900123');
    expect(personMarker('telegram', '@Ann_Lee')).toBe('handle:telegram:@ann_lee');
    for (const vague of ['Ann Lee', 'Ann', '@a', '+12', 'api.example.com'])
      expect(personMarker('telegram', vague)).toBeUndefined();
  });

  it('keeps claims for as long as the longest published start', () => {
    expect(startSpanDays()).toBe(60);
  });
});

/**
 * The free start (14 days of Pro, then steps down) is once per person (docs/BILLING.md): deleting the
 * account and signing up again, or a second sign-up that connects a mailbox already used, continues
 * the earlier start instead of opening a new trial. Honest neighbours (a shared API host, a display
 * name) are not merged.
 */
describe('the free start is once per person', () => {
  let hub: TestHub;
  let oidc: FakeOidc;
  const s = () => hub.services;

  beforeAll(async () => {
    await resetDatabase();
    oidc = new FakeOidc();
    hub = await startTestHub({ loginProviders: [oidc.provider], seed: false });
  });

  afterAll(async () => {
    await hub?.close();
  });

  const signUp = async (claims: { sub: string; email: string }) => {
    // Every test person signs up from the same address: lift the per-address sign-up limit.
    await s().db.delete(rateCounters);
    const browser = new TestBrowser(hub.baseUrl);
    const done = await oidc.signIn(browser, claims);
    expect(done.status).toBe(302);
    const [user] = await s().db.select().from(users).where(eq(users.email, claims.email.toLowerCase()));
    const workspace = (await s().users.personalWorkspace(user!.id))!;
    return { browser, user: user!, workspace };
  };
  /** Moves a workspace's start (and creation) back, as if it had been made `days` ago. */
  const age = async (workspaceId: string, days: number) => {
    const at = new Date(Date.now() - days * DAY);
    await s()
      .db.update(workspaces)
      .set({ createdAt: at, startedAt: at })
      .where(eq(workspaces.id, workspaceId));
  };
  const connect = (workspaceId: string, connectorId: string, identity: string) =>
    s()
      .db.insert(accounts)
      .values({
        id: newId('acc'),
        workspaceId,
        connectorId,
        name: `${connectorId}_${Math.random().toString(36).slice(2, 8)}`,
        label: identity,
        metadata: { identity },
      });
  const phase = async (workspaceId: string) => (await s().entitlements.entitlements(workspaceId)).phase?.kind;

  it('a new person gets the trial', async () => {
    const { workspace } = await signUp({ sub: 'g-new', email: 'new@example.com' });
    expect(await phase(workspace.id)).toBe('trial');
    expect((await s().entitlements.entitlements(workspace.id)).startCarried).toBeUndefined();
  });

  it('deleting the account and signing up again continues the earlier start', async () => {
    const first = await signUp({ sub: 'g-ann', email: 'ann@example.com' });
    await age(first.workspace.id, 20);
    await s().users.delete(first.user.id);

    const again = await signUp({ sub: 'g-ann', email: 'ann@example.com' });
    expect(again.workspace.id).not.toBe(first.workspace.id);
    const ent = await s().entitlements.entitlements(again.workspace.id);
    expect(ent.phase).toMatchObject({ kind: 'step', limits: { actions: 500 } });
    expect(ent.startCarried).toBe(true);
    // The person sees why, on the plan page (and the AI in manyplug_plan).
    const page = await (await again.browser.request('/app/billing')).text();
    expect(page).toContain('Пробный период даётся один раз на человека');

    // Only keyed hashes are kept: neither the address nor the Google id.
    const stored = JSON.stringify(await s().db.select().from(startClaims));
    expect(stored).not.toMatch(/ann@example\.com|g-ann/);
  });

  it('a variant of the same address is the same person', async () => {
    const first = await signUp({ sub: 'g-bob', email: 'bob.smith@gmail.com' });
    await age(first.workspace.id, 40);
    await s().users.delete(first.user.id);
    const variant = await signUp({ sub: 'g-bob-2', email: 'bobsmith+free@gmail.com' });
    expect((await s().entitlements.entitlements(variant.workspace.id)).phase).toMatchObject({
      kind: 'step',
      limits: { actions: 300 },
    });
  });

  it('a second sign-up connecting a mailbox already used continues that start', async () => {
    const owner = await signUp({ sub: 'g-cat', email: 'cat@example.com' });
    await age(owner.workspace.id, 20);
    await connect(owner.workspace.id, 'gmail', 'Cat.Work@gmail.com');
    await connect(owner.workspace.id, 'telegram', '@cat_tg');
    await s().startClaims.sweep();

    const viaMail = await signUp({ sub: 'g-cat-2', email: 'cat2@example.com' });
    const viaTelegram = await signUp({ sub: 'g-cat-3', email: 'cat3@example.com' });
    // Honest neighbours: the same API host, a display name, a bot are not a person.
    const neighbour = await signUp({ sub: 'g-dan', email: 'dan@example.com' });
    await connect(viaMail.workspace.id, 'gmail', 'catwork+ai@gmail.com');
    await connect(viaTelegram.workspace.id, 'telegram', '@Cat_TG');
    await connect(owner.workspace.id, 'http', 'api.example.com');
    await connect(neighbour.workspace.id, 'http', 'api.example.com');
    await connect(owner.workspace.id, 'telegram', 'Cat');
    await connect(neighbour.workspace.id, 'telegram', 'Cat');
    expect(await phase(viaMail.workspace.id)).toBe('trial');

    const pass = await s().startClaims.sweep();
    expect(pass.moved).toBe(2);
    expect(await phase(viaMail.workspace.id)).toBe('step');
    expect(await phase(viaTelegram.workspace.id)).toBe('step');
    expect(await phase(neighbour.workspace.id)).toBe('trial');
    expect(await phase(owner.workspace.id)).toBe('step');
    // A later sign-in of the first mailbox's own Google account is the same person too.
    const mailboxOwner = await signUp({ sub: 'g-catwork', email: 'catwork@gmail.com' });
    expect(await phase(mailboxOwner.workspace.id)).toBe('step');
    // Nothing more to move on the next pass.
    expect((await s().startClaims.sweep()).moved).toBe(0);
  });

  it('never moves a start forward or touches a team', async () => {
    const old = await signUp({ sub: 'g-eve', email: 'eve@example.com' });
    await age(old.workspace.id, 50);
    const late = await signUp({ sub: 'g-eve-2', email: 'eve2@example.com' });
    await connect(late.workspace.id, 'gmail', 'eve.shared@gmail.com');
    await s().startClaims.sweep();
    await connect(old.workspace.id, 'gmail', 'eve.shared@gmail.com');
    await s().startClaims.sweep();
    // The older start stays; the newer one moves back to it.
    expect(await phase(old.workspace.id)).toBe('step');
    expect(await phase(late.workspace.id)).toBe('step');

    const team = await s().teams.create(old.user, 'Eve team');
    await connect(team.id, 'gmail', 'eve.shared@gmail.com');
    await s().startClaims.sweep();
    const [row] = await s().db.select().from(workspaces).where(eq(workspaces.id, team.id));
    expect(row!.startedAt.getTime()).toBe(row!.createdAt.getTime());
  });
});
