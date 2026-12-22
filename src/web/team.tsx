import type { FC } from 'hono/jsx';
import { PLANS } from '../billing/plans.js';
import type { MemberRole, ShareLevel, TeamBillingMode } from '../db/schema.js';
import {
  AppShell,
  CallsTable,
  type CallView,
  ConnectAiCard,
  EventsTable,
  type EventView,
  Flash,
  PageHead,
  SetupSteps,
  type ShellInfo,
  type UsageView,
} from './app.js';
import type { Translate } from './i18n.js';
import type { PageCtx } from './page-context.js';
import { Layout } from './pages.js';
import {
  CopyField,
  CopyText,
  fmtAgo,
  fmtDate,
  fmtNumber,
  Icon,
  initials,
  LocalTime,
  tWith,
  UsageStat,
} from './ui.js';

/**
 * The team pages: the list of the user's teams (`/app/teams`), one team (`/app/team/:slug`) and the
 * invitation a person accepts (`/invite/:token`). Views are plain data; `routes/team.tsx` fills them.
 */

const SHARE_LEVELS: ShareLevel[] = ['read', 'write', 'full'];
const roleText = (t: Translate, role: MemberRole) => t(`team.role.${role}`);

export interface TeamsView {
  teams: { name: string; slug: string; role: MemberRole; members: number }[];
  /** How many teams the user owns, and the most they may. */
  owned: number;
  maxOwned: number;
  flash?: { kind: 'ok' | 'bad'; text: string } | undefined;
}

export const TeamsPage: FC<{ ctx: PageCtx; shell: ShellInfo; view: TeamsView }> = ({ ctx, shell, view }) => {
  const { t } = ctx;
  return (
    <AppShell ctx={ctx} shell={shell} section="teams" title={t('app.nav.teams')}>
      <PageHead title={t('app.nav.teams')} sub={t('team.list.sub')} />
      <Flash flash={view.flash} />
      {view.teams.length > 0 ? (
        <div class="team-grid">
          {view.teams.map((team) => (
            <a class="team-tile" href={`/app/team/${team.slug}`}>
              <span class="team-mark" aria-hidden="true">
                {initials(team.name)}
              </span>
              <span class="grow">
                <strong>{team.name}</strong>
                <span class="small muted">
                  {roleText(t, team.role)} · {t('team.list.members', { n: team.members })}
                </span>
              </span>
              <Icon name="arrow" />
            </a>
          ))}
        </div>
      ) : (
        <TeamIntro ctx={ctx} />
      )}
      <div class="card" id="create">
        <h2>{t('team.list.create')}</h2>
        {view.owned >= view.maxOwned ? (
          <p class="muted">{t('team.list.limit', { n: view.maxOwned })}</p>
        ) : (
          <form method="post" action="/app/teams" class="inline-form">
            <input type="hidden" name="csrf" value={ctx.csrf} />
            <div class="wide-2">
              <label for="team-name">{t('team.list.name')}</label>
              <input
                id="team-name"
                type="text"
                name="name"
                required
                maxlength={60}
                placeholder={t('team.list.namePlaceholder')}
              />
            </div>
            <div>
              <button type="submit" class="primary block">
                {t('team.list.create')}
              </button>
            </div>
          </form>
        )}
        <p class="hint">{t('team.list.createHint')}</p>
      </div>
    </AppShell>
  );
};

/** What a team is, in three pictured steps: shown while the user is in no team yet. */
const TeamIntro: FC<{ ctx: PageCtx }> = ({ ctx }) => {
  const { t } = ctx;
  const steps = [
    { icon: 'users', title: t('team.intro.s1'), text: t('team.intro.s1Text') },
    { icon: 'plus', title: t('team.intro.s2'), text: t('team.intro.s2Text') },
    { icon: 'plug', title: t('team.intro.s3'), text: t('team.intro.s3Text') },
  ] as const;
  return (
    <div class="card team-intro">
      <h2>{t('team.intro.title')}</h2>
      <ol class="team-steps">
        {steps.map((step, i) => (
          <li>
            <span class="team-step-icon">
              <Icon name={step.icon} />
            </span>
            <strong>
              {i + 1}. {step.title}
            </strong>
            <span class="muted">{step.text}</span>
          </li>
        ))}
      </ol>
      <ul class="team-facts">
        {(['fact1', 'fact2', 'fact3'] as const).map((key) => (
          <li>
            <Icon name="check" /> {t(`team.intro.${key}`)}
          </li>
        ))}
      </ul>
    </div>
  );
};

export interface TeamAccountView {
  id: string;
  label: string;
  name: string;
  service: string;
  status: string;
}

export interface TeamPageView {
  team: { name: string; slug: string; url: string };
  me: { userId: string; role: MemberRole };
  members: {
    userId: string;
    name: string;
    email: string;
    role: MemberRole;
    joinedAt: Date;
    /** This member pays for the team (all of it, or in "each" mode its own accounts and key). */
    pays: boolean;
    /** An AI app of this member is connected to the team's address. */
    ai: boolean;
  }[];
  invitations: { id: string; email: string; role: MemberRole; expiresAt: Date }[];
  /** An invitation just created: its link is shown once. */
  newInvite?: { email: string; url: string } | undefined;
  mine: (TeamAccountView & { shares: { userId: string | null; name: string; access: ShareLevel }[] })[];
  sharedWithMe: (TeamAccountView & { owner: string; access: ShareLevel })[];
  teamAccounts: (TeamAccountView & { access: ShareLevel; managed: boolean })[];
  services: { id: string; name: string }[];
  plan: TeamPlanView;
  keys: { id: string; name: string; createdAt: Date; lastUsedAt: Date | null }[];
  /** A shared key just created: shown once. */
  newKey?: string | undefined;
  flash?: { kind: 'ok' | 'bad'; text: string } | undefined;
}

/**
 * Who pays for a team and how much of that plan is used, as one member sees it (filled from
 * `EntitlementService.teamBilling`). A team has no plan of its own: it runs on its payer's plan.
 */
export interface TeamPlanView {
  mode: TeamBillingMode;
  /** Who pays for the team as a whole; `you` when it is the viewer. */
  payer: { name: string; you: boolean };
  /** The payer's plan, and what it used across everything it pays for. */
  plan: string;
  actions: { used: number; limit: number | null };
  accounts: { used: number; limit: number | null };
  /** Actions taken in this team this month, whoever paid for them. */
  teamActions: number;
  /** The start in force on the payer's plan: a free trial of another plan or a step down. */
  phase?: UsageView['phase'];
  resetsAt: Date;
  /** The viewer's own plan (for the "pay for the team" hint). */
  myPlan?: string | undefined;
  /** In "each" mode, the viewer's own plan and use when someone else pays for the team. */
  mine?:
    | { plan: string; actions: { used: number; limit: number | null }; phase?: UsageView['phase'] }
    | undefined;
  /** The viewer may pay for the team with their own plan now (the owner may always take it back). */
  canPay: boolean;
  /** The viewer pays for the team and is not its owner, so they may stop. */
  canStop: boolean;
}

export const TeamPage: FC<{ ctx: PageCtx; shell: ShellInfo; view: TeamPageView }> = ({
  ctx,
  shell,
  view,
}) => {
  const { t, lang } = ctx;
  const base = `/app/team/${view.team.slug}`;
  const admin = view.me.role === 'owner' || view.me.role === 'admin';
  const owner = view.me.role === 'owner';
  const others = view.members.filter((m) => m.userId !== view.me.userId);
  const csrf = <input type="hidden" name="csrf" value={ctx.csrf} />;
  const connectForm = (forTeam: boolean) => (
    <form method="get" action="/app/team/connect" class="inline-form">
      <input type="hidden" name="team" value={view.team.slug} />
      {forTeam ? <input type="hidden" name="owner" value="team" /> : null}
      <div class="wide-2">
        <label for={forTeam ? 'connect-team' : 'connect-mine'}>{t('team.accounts.service')}</label>
        <select id={forTeam ? 'connect-team' : 'connect-mine'} name="service" required>
          <option value="" selected>
            {t('team.accounts.choose')}
          </option>
          {view.services.map((s) => (
            <option value={s.id}>{s.name}</option>
          ))}
        </select>
      </div>
      <div>
        <button type="submit" class="block">
          {forTeam ? t('team.accounts.connectTeam') : t('team.accounts.connect')}
        </button>
      </div>
    </form>
  );
  const levelSelect = (id: string, selected?: ShareLevel) => (
    <select id={id} name="access">
      {SHARE_LEVELS.map((level) => (
        <option value={level} selected={level === selected}>
          {t(`team.level.${level}`)}
        </option>
      ))}
    </select>
  );
  return (
    <AppShell ctx={ctx} shell={shell} section="teams" title={view.team.name}>
      <PageHead
        title={view.team.name}
        sub={`${roleText(t, view.me.role)} · ${t('team.list.members', { n: view.members.length })}`}
        crumbs={<a href="/app/teams">{t('app.nav.teams')}</a>}
        actions={
          <a class="btn" href={`${base}/activity`}>
            <Icon name="activity" /> {t('team.activity.link')}
          </a>
        }
      />
      <Flash flash={view.flash} />

      <TeamSetup ctx={ctx} view={view} admin={admin} />

      <ConnectAiCard
        ctx={ctx}
        profile={{ url: view.team.url, title: t('team.connector.title'), hint: t('team.connector.hint') }}
      />

      <TeamChatCard ctx={ctx} view={view} admin={admin} />

      <div class="card" id="people">
        <h2>{t('team.members.title')}</h2>
        <ul class="plain">
          {view.members.map((m) => (
            <li class="person">
              <span class="avatar" aria-hidden="true">
                {initials(m.name)}
              </span>
              <span class="grow">
                <strong>{m.name}</strong>
                {m.userId === view.me.userId ? <span class="badge">{t('team.you')}</span> : null}{' '}
                <span class="badge">{roleText(t, m.role)}</span>{' '}
                {m.ai ? (
                  <span class="badge ok">
                    <Icon name="check" /> {t('team.members.ai')}
                  </span>
                ) : (
                  <span class="badge">{t('team.members.noAi')}</span>
                )}
                {m.pays ? (
                  <>
                    {' '}
                    <span class="badge accent">
                      {t(view.plan.mode === 'each' ? 'team.members.paysTeam' : 'team.members.pays')}
                    </span>
                  </>
                ) : null}
                <div class="small muted">
                  {m.email} · {t('team.members.joined', { date: fmtDate(lang, m.joinedAt) })}
                </div>
              </span>
              {owner && m.role !== 'owner' ? (
                <form method="post" action={`${base}/members/${m.userId}/role`}>
                  {csrf}
                  <input type="hidden" name="role" value={m.role === 'admin' ? 'member' : 'admin'} />
                  <button class="sm" type="submit">
                    {m.role === 'admin' ? t('team.members.makeMember') : t('team.members.makeAdmin')}
                  </button>
                </form>
              ) : null}
              {admin &&
              m.role !== 'owner' &&
              m.userId !== view.me.userId &&
              (owner || m.role === 'member') ? (
                <form
                  method="post"
                  action={`${base}/members/${m.userId}/remove`}
                  data-confirm={t('team.members.removeConfirm', { name: m.name })}
                >
                  {csrf}
                  <button class="sm danger" type="submit">
                    {t('team.members.remove')}
                  </button>
                </form>
              ) : null}
            </li>
          ))}
        </ul>
        {admin ? (
          <>
            {view.invitations.length ? (
              <>
                <hr />
                <h3>{t('team.invite.open')}</h3>
                <ul class="plain">
                  {view.invitations.map((i) => (
                    <li>
                      <span class="grow">
                        <strong>{i.email}</strong> <span class="badge">{roleText(t, i.role)}</span>
                        <div class="small muted">
                          {t('team.invite.expires', { date: fmtDate(lang, i.expiresAt) })}
                        </div>
                      </span>
                      <form method="post" action={`${base}/invitations/${i.id}/revoke`}>
                        {csrf}
                        <button class="sm" type="submit">
                          {t('team.invite.revoke')}
                        </button>
                      </form>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            <hr />
            <h3>{t('team.invite.title')}</h3>
            {view.newInvite ? (
              <div class="notice ok" data-replace-url={base}>
                <p>{t('team.invite.created', { email: view.newInvite.email })}</p>
                <CopyField t={t} id="invite-url" value={view.newInvite.url} label={t('team.invite.title')} />
              </div>
            ) : null}
            <form method="post" action={`${base}/invite`} class="inline-form">
              {csrf}
              <div class="wide-2">
                <label for="invite-email">{t('team.invite.email')}</label>
                <input id="invite-email" type="email" name="email" required maxlength={254} />
              </div>
              <div>
                <label for="invite-role">{t('team.invite.role')}</label>
                <select id="invite-role" name="role">
                  <option value="member" selected>
                    {t('team.role.member')}
                  </option>
                  <option value="admin">{t('team.role.admin')}</option>
                </select>
              </div>
              <div>
                <button type="submit" class="primary block">
                  {t('team.invite.send')}
                </button>
              </div>
            </form>
            <p class="hint">{t('team.invite.hint')}</p>
            <TeamMessage ctx={ctx} view={view} />
          </>
        ) : null}
      </div>

      <div class="card" id="accounts">
        <h2>{t('team.accounts.mine')}</h2>
        <p class="muted">{t('team.accounts.mineHint')}</p>
        {view.mine.length === 0 ? <p class="muted">{t('team.accounts.none')}</p> : null}
        <ul class="plain">
          {view.mine.map((a) => (
            <li class="stack">
              <div class="row">
                <span class="grow">
                  <strong>{a.label}</strong> <span class="muted small">{a.service}</span>{' '}
                  <code class="small">{a.name}</code>
                  <div class="small muted">
                    {t('team.accounts.sharedWith')}:{' '}
                    {a.shares.length
                      ? a.shares.map((s) => `${s.name} (${t(`team.level.${s.access}`)})`).join(', ')
                      : t('team.accounts.notShared')}
                  </div>
                </span>
                <form
                  method="post"
                  action={`${base}/accounts/${a.id}/remove`}
                  data-confirm={t('team.accounts.removeConfirm', { name: a.label })}
                >
                  {csrf}
                  <button class="sm danger" type="submit">
                    {t('team.accounts.remove')}
                  </button>
                </form>
              </div>
              {others.length ? (
                <form method="post" action={`${base}/share`} class="inline-form">
                  {csrf}
                  <input type="hidden" name="account" value={a.id} />
                  <div>
                    <label for={`share-with-${a.id}`}>{t('team.accounts.with')}</label>
                    <select id={`share-with-${a.id}`} name="with">
                      <option value="team">{t('team.accounts.everyone')}</option>
                      {others.map((m) => (
                        <option value={m.userId}>{m.name}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label for={`share-level-${a.id}`}>{t('team.accounts.level')}</label>
                    {levelSelect(`share-level-${a.id}`)}
                  </div>
                  <div class="row">
                    <button type="submit" class="sm">
                      {t('team.accounts.share')}
                    </button>
                    <button type="submit" class="sm" name="access" value="none">
                      {t('team.accounts.stop')}
                    </button>
                  </div>
                </form>
              ) : null}
            </li>
          ))}
        </ul>
        {view.services.length ? connectForm(false) : null}
      </div>

      {view.sharedWithMe.length ? (
        <div class="card">
          <h2>{t('team.accounts.shared')}</h2>
          <ul class="plain">
            {view.sharedWithMe.map((a) => (
              <li>
                <span class="grow">
                  <strong>{a.label}</strong> <span class="muted small">{a.service}</span>
                  <div class="small muted">
                    {t('team.accounts.sharedBy', { name: a.owner })} · {t(`team.level.${a.access}`)}
                  </div>
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {view.teamAccounts.length || admin ? (
        <div class="card">
          <h2>{t('team.accounts.team')}</h2>
          <p class="muted">{t('team.accounts.teamHint')}</p>
          <ul class="plain">
            {view.teamAccounts.map((a) => (
              <li class="stack">
                <div class="row">
                  <span class="grow">
                    <strong>{a.label}</strong> <span class="muted small">{a.service}</span>{' '}
                    <code class="small">{a.name}</code>
                    <div class="small muted">{t(`team.level.${a.access}`)}</div>
                  </span>
                  {a.managed ? (
                    <form
                      method="post"
                      action={`${base}/accounts/${a.id}/remove`}
                      data-confirm={t('team.accounts.removeConfirm', { name: a.label })}
                    >
                      {csrf}
                      <button class="sm danger" type="submit">
                        {t('team.accounts.remove')}
                      </button>
                    </form>
                  ) : null}
                </div>
                {a.managed ? (
                  <form method="post" action={`${base}/share`} class="inline-form">
                    {csrf}
                    <input type="hidden" name="account" value={a.id} />
                    <input type="hidden" name="with" value="team" />
                    <div class="wide-2">
                      <label for={`team-level-${a.id}`}>{t('team.accounts.level')}</label>
                      {levelSelect(`team-level-${a.id}`, a.access)}
                    </div>
                    <div>
                      <button type="submit" class="sm">
                        {t('team.accounts.share')}
                      </button>
                    </div>
                  </form>
                ) : null}
              </li>
            ))}
          </ul>
          {admin && view.services.length ? connectForm(true) : null}
        </div>
      ) : null}

      <TeamPlanCard ctx={ctx} view={view} admin={admin} />

      {admin ? (
        <details class="card fold" id="keys" open={Boolean(view.newKey) || view.keys.length > 0}>
          <summary>
            <span class="grow">
              <span class="fold-title">
                <Icon name="key" /> {t('team.keys.title')}
                {view.keys.length ? <span class="badge tiny-badge">{view.keys.length}</span> : null}
              </span>
              <span class="muted small fold-sub">{t('team.keys.short')}</span>
            </span>
          </summary>
          <div class="fold-body">
            <p class="muted">{t('team.keys.hint')}</p>
            {view.newKey ? (
              <div class="notice ok" data-replace-url={base}>
                <p>
                  <strong>{t('team.keys.created')}</strong>
                </p>
                <CopyField t={t} id="team-key" value={view.newKey} label={t('team.keys.title')} />
              </div>
            ) : null}
            {view.keys.length ? (
              <ul class="plain">
                {view.keys.map((k) => (
                  <li>
                    <span class="grow">
                      <strong>{k.name}</strong>
                      <div class="small muted">
                        {t('app.apps.since', { date: fmtDate(lang, k.createdAt) })} ·{' '}
                        {k.lastUsedAt
                          ? t('app.apps.used', { ago: fmtAgo(lang, k.lastUsedAt) })
                          : t('home.never')}
                      </div>
                    </span>
                    <form
                      method="post"
                      action={`${base}/keys/${k.id}/revoke`}
                      data-confirm={t('team.keys.revokeConfirm', { name: k.name })}
                    >
                      {csrf}
                      <button class="sm danger" type="submit">
                        {t('team.keys.revoke')}
                      </button>
                    </form>
                  </li>
                ))}
              </ul>
            ) : null}
            <form method="post" action={`${base}/keys`} class="inline-form">
              {csrf}
              <div class="wide-2">
                <label for="key-name">{t('team.keys.name')}</label>
                <input id="key-name" type="text" name="name" required maxlength={80} />
              </div>
              <div>
                <button type="submit" class="block">
                  {t('team.keys.create')}
                </button>
              </div>
            </form>
          </div>
        </details>
      ) : null}

      <div class="card">
        <h2>{t('team.danger.title')}</h2>
        {owner ? (
          <form method="post" action={`${base}/delete`} data-confirm={t('team.danger.deleteConfirm')}>
            {csrf}
            <p class="muted">{t('team.danger.deleteHint')}</p>
            <button class="danger" type="submit">
              {t('team.danger.delete')}
            </button>
          </form>
        ) : (
          <form method="post" action={`${base}/leave`} data-confirm={t('team.danger.leaveConfirm')}>
            {csrf}
            <p class="muted">{t('team.danger.leaveHint')}</p>
            <button class="danger" type="submit">
              {t('team.danger.leave')}
            </button>
          </form>
        )}
      </div>
    </AppShell>
  );
};

/** The first steps in a team, each ticked once done; gone when all are. */
const TeamSetup: FC<{ ctx: PageCtx; view: TeamPageView; admin: boolean }> = ({ ctx, view, admin }) => {
  const { t } = ctx;
  const me = view.members.find((m) => m.userId === view.me.userId);
  const accounts = view.mine.length + view.teamAccounts.length + view.sharedWithMe.length;
  const steps = [
    { done: Boolean(me?.ai), href: '#connect-ai', title: t('team.setup.ai'), text: t('team.setup.aiText') },
    ...(admin
      ? [
          {
            done: view.members.length > 1 || view.invitations.length > 0,
            href: '#people',
            title: t('team.setup.invite'),
            text: t('team.setup.inviteText'),
          },
        ]
      : []),
    {
      done: accounts > 0,
      href: '#accounts',
      title: t('team.setup.accounts'),
      text: t(admin ? 'team.setup.accountsText' : 'team.setup.accountsMember'),
    },
  ];
  if (steps.every((s) => s.done)) return null;
  return <SetupSteps ctx={ctx} steps={steps} />;
};

/**
 * The message that brings a teammate in: the address and what to do, ready to send with the
 * invitation. Folded until an invitation has just been made, when it is the next thing to send.
 */
const TeamMessage: FC<{ ctx: PageCtx; view: TeamPageView }> = ({ ctx, view }) => {
  const { t } = ctx;
  const page = new URL(`/app/team/${view.team.slug}`, view.team.url).href;
  return (
    <details class="ai-manual" id="team-message-fold" open={Boolean(view.newInvite)}>
      <summary>{t('team.share.title')}</summary>
      <p class="muted">{t('team.share.text')}</p>
      <CopyText
        t={t}
        id="team-message"
        text={t('team.share.message', { team: view.team.name, url: view.team.url, page })}
        label={t('team.share.copy')}
      />
    </details>
  );
};

/** Requests the AI runs itself once it is connected to the team, each copied in one tap. */
const TeamChatCard: FC<{ ctx: PageCtx; view: TeamPageView; admin: boolean }> = ({ ctx, view, admin }) => {
  const { t } = ctx;
  const prompts = [
    t('team.chat.who', { team: view.team.name }),
    view.mine.length ? t('team.chat.share') : t('team.chat.connect'),
    ...(admin ? [t('team.chat.invite')] : []),
    ...(view.teamAccounts.length || view.sharedWithMe.length ? [t('team.chat.today')] : []),
  ];
  return (
    <div class="card" id="ask-ai">
      <h2>{t('team.chat.title')}</h2>
      <p class="muted">{t('team.chat.text')}</p>
      <div class="prompt-list">
        {prompts.map((text, i) => (
          <CopyText t={t} id={`team-prompt-${i}`} text={text} prompt />
        ))}
      </div>
    </div>
  );
};

/** Who pays for the team, what that plan has used, and the buttons to change who pays and how. */
const TeamPlanCard: FC<{ ctx: PageCtx; view: TeamPageView; admin: boolean }> = ({ ctx, view, admin }) => {
  const { t, lang } = ctx;
  const { plan } = view;
  const base = `/app/team/${view.team.slug}`;
  const csrf = <input type="hidden" name="csrf" value={ctx.csrf} />;
  const planName = (id: string) => t(`plan.${id}.name` as 'plan.free.name');
  const phaseText = (phase: UsageView['phase']) =>
    !phase
      ? undefined
      : phase.kind === 'trial'
        ? t('team.plan.trial', { plan: planName(phase.asPlan ?? 'pro'), date: fmtDate(lang, phase.until) })
        : t('app.usage.step', { date: fmtDate(lang, phase.until) });
  /** A plan anyone can buy (not a special one from the admin, such as Unlimited). */
  const buyable = (id: string) => PLANS.some((p) => p.id === id && p.public);
  const billingUrl = `/app/billing?team=${encodeURIComponent(view.team.slug)}`;
  const each = plan.mode === 'each';
  const who = each
    ? plan.payer.you
      ? 'team.plan.eachPaidByYou'
      : 'team.plan.eachPaidBy'
    : plan.payer.you
      ? 'team.plan.paidByYou'
      : 'team.plan.paidBy';
  return (
    <div class="card" id="plan">
      <h2>{t('team.plan.title')}</h2>
      <p>
        <strong>{t(who, { name: plan.payer.name, plan: planName(plan.plan) })}</strong>
      </p>
      <p class="muted">{t('team.plan.pool')}</p>
      <div class="stats">
        <UsageStat
          lang={lang}
          label={t('team.plan.actions')}
          {...plan.actions}
          lines={[
            t('team.plan.inTeam', { n: fmtNumber(lang, plan.teamActions) }),
            plan.actions.limit === null
              ? t('app.usage.noLimit')
              : tWith(t, 'app.usage.resets', {
                  date: <LocalTime lang={lang} date={plan.resetsAt} withTime />,
                }),
          ]}
        />
        <UsageStat
          lang={lang}
          label={t('team.plan.accounts')}
          {...plan.accounts}
          lines={[phaseText(plan.phase)]}
        />
        {plan.mine ? (
          <UsageStat
            lang={lang}
            label={t('team.plan.mine', { plan: planName(plan.mine.plan) })}
            {...plan.mine.actions}
            lines={[phaseText(plan.mine.phase), t('team.plan.mineHint')]}
          />
        ) : null}
      </div>
      {plan.canPay ? (
        <form method="post" action={`${base}/billing`} data-confirm={t('team.plan.payConfirm')}>
          {csrf}
          <input type="hidden" name="pay" value="1" />
          <p class="muted">
            {view.me.role === 'owner'
              ? t('team.plan.ownerTakesBack')
              : t(each ? 'team.plan.payHintEach' : 'team.plan.payHint', {
                  plan: planName(plan.myPlan ?? plan.plan),
                })}
          </p>
          <button type="submit" class="primary">
            {t('team.plan.pay')}
          </button>
        </form>
      ) : !buyable(plan.plan) ? null : plan.payer.you ? (
        <p>
          <a href={billingUrl}>{t('team.plan.changeMine')}</a>
        </p>
      ) : (
        <p class="hint">
          {t('team.plan.needBigger', { plan: planName(plan.plan) })}{' '}
          <a href={billingUrl}>{t('team.plan.getBigger')}</a>
        </p>
      )}
      {plan.canStop ? (
        <form method="post" action={`${base}/billing`} data-confirm={t('team.plan.stopConfirm')}>
          {csrf}
          <input type="hidden" name="pay" value="0" />
          <button type="submit" class="ghost">
            {t('team.plan.stop')}
          </button>
        </form>
      ) : null}
      <hr />
      <h3>{t('team.plan.mode')}</h3>
      {admin ? (
        <form
          method="post"
          action={`${base}/billing`}
          class="inline-form"
          data-confirm={t('team.plan.modeConfirm')}
        >
          {csrf}
          <div class="wide-2">
            <label for="plan-mode" class="sr-only">
              {t('team.plan.mode')}
            </label>
            <select id="plan-mode" name="mode">
              <option value="payer" selected={!each}>
                {t('team.plan.mode.payer')}
              </option>
              <option value="each" selected={each}>
                {t('team.plan.mode.each')}
              </option>
            </select>
          </div>
          <div>
            <button type="submit" class="block">
              {t('team.plan.modeSave')}
            </button>
          </div>
        </form>
      ) : (
        <p>
          {t(each ? 'team.plan.mode.each' : 'team.plan.mode.payer')}.{' '}
          <span class="muted">{t('team.plan.adminOnly')}</span>
        </p>
      )}
      <p class="hint">{t('team.plan.modeHint')}</p>
    </div>
  );
};

export interface InviteView {
  token: string;
  team: string;
  inviter: string | null;
  role: MemberRole;
  email: string;
  /** The signed-in user's email, when someone is signed in. */
  me?: string | undefined;
  csrf: string;
}

/** The page an invitation link opens: what joining means, then join (or sign in first). */
export const InvitePage: FC<{ t: Translate; lang: string; view?: InviteView | undefined }> = ({
  t,
  lang,
  view,
}) => (
  <Layout title={view ? t('invite.title', { team: view.team }) : t('invite.invalid')} narrow lang={lang}>
    <div class="card">
      {!view ? (
        <p>{t('invite.invalid')}</p>
      ) : (
        <>
          <h1>{t('invite.title', { team: view.team })}</h1>
          <p>
            {view.inviter
              ? t('invite.sub', { inviter: view.inviter, team: view.team, role: roleText(t, view.role) })
              : t('invite.subNoInviter', { team: view.team, role: roleText(t, view.role) })}
          </p>
          <h2>{t('invite.what')}</h2>
          <ul class="bullets">
            <li>{t('invite.point1')}</li>
            <li>{t('invite.point2')}</li>
            <li>{t('invite.point3')}</li>
            <li>{t('invite.point4')}</li>
          </ul>
          {!view.me ? (
            <a class="btn primary" href={`/login?next=${encodeURIComponent(`/invite/${view.token}`)}`}>
              {t('invite.signIn')}
            </a>
          ) : view.me.toLowerCase() !== view.email ? (
            <div class="warning">{t('invite.wrongEmail', { email: view.email, me: view.me })}</div>
          ) : (
            <form method="post" action={`/invite/${encodeURIComponent(view.token)}`}>
              <input type="hidden" name="csrf" value={view.csrf} />
              <button class="primary" type="submit">
                {t('invite.accept')}
              </button>
            </form>
          )}
        </>
      )}
    </div>
  </Layout>
);

export interface TeamActivityView {
  team: { name: string; slug: string };
  /** An admin sees everyone's part of the log; a member only their own. */
  admin: boolean;
  calls: CallView[];
  events: EventView[];
  members: { userId: string; name: string }[];
  /** The member the log is narrowed to (admins only). */
  member?: string | undefined;
  errors: boolean;
  historyDays: number | null;
  more?: string | undefined;
  eventsMore?: string | undefined;
  /** An older page is shown: the way back to the newest rows. */
  newest?: string | undefined;
}

/** `/app/team/:slug/activity`: the team's activity log (AI actions, then changes in the team). */
export const TeamActivityPage: FC<{ ctx: PageCtx; shell: ShellInfo; view: TeamActivityView }> = ({
  ctx,
  shell,
  view,
}) => {
  const { t } = ctx;
  const base = `/app/team/${view.team.slug}`;
  const filtered = Boolean(view.member || view.errors);
  return (
    <AppShell
      ctx={ctx}
      shell={shell}
      section="teams"
      title={`${t('team.activity.title')} · ${view.team.name}`}
    >
      <PageHead
        title={t('team.activity.title')}
        sub={t(view.admin ? 'team.activity.sub' : 'team.activity.subMine')}
        crumbs={
          <>
            <a href="/app/teams">{t('app.nav.teams')}</a> / <a href={base}>{view.team.name}</a>
          </>
        }
      />
      <div class="card flush" id="log">
        <div class="card-head pad">
          <div>
            <h2>{t('team.activity.calls')}</h2>
            <p class="small muted">
              {t(view.admin ? 'team.activity.callsText' : 'team.activity.callsTextMine')}
            </p>
          </div>
          <span class="small muted">
            {view.historyDays ? t('app.activity.kept', { n: view.historyDays }) : null}
          </span>
        </div>
        <form method="get" action={`${base}/activity#log`} class="log-filters pad-x" data-autosubmit>
          {view.admin ? (
            <>
              <label class="sr-only" for="f-member">
                {t('team.activity.filterMember')}
              </label>
              <select id="f-member" name="member">
                <option value="">{t('team.activity.allMembers')}</option>
                {view.members.map((m) => (
                  <option value={m.userId} selected={view.member === m.userId}>
                    {m.name}
                  </option>
                ))}
              </select>
            </>
          ) : null}
          <label class="check">
            <input type="checkbox" name="status" value="error" checked={view.errors} />{' '}
            {t('app.activity.errorsOnly')}
          </label>
          <button type="submit" class="sm">
            {t('app.activity.apply')}
          </button>
          {filtered ? (
            <a class="small" href={`${base}/activity#log`}>
              {t('app.activity.reset')}
            </a>
          ) : null}
        </form>
        <CallsTable
          ctx={ctx}
          calls={view.calls}
          empty={t(filtered ? 'app.activity.noneFiltered' : 'team.activity.none')}
          withMember={view.admin}
          withClient
        />
        {view.more || view.newest ? (
          <div class="actions start pad-x">
            {view.newest ? (
              <a class="btn sm" href={view.newest}>
                {t('app.activity.newest')}
              </a>
            ) : null}
            {view.more ? (
              <a class="btn sm" href={view.more}>
                {t('app.activity.more')}
              </a>
            ) : null}
          </div>
        ) : null}
        <p class="hint pad-x">
          <Icon name="lock" /> {t('app.activity.privacy')}
        </p>
      </div>
      <div class="card flush" id="changes">
        <div class="card-head pad">
          <div>
            <h2>{t('team.activity.events')}</h2>
            <p class="small muted">{t('team.activity.eventsText')}</p>
          </div>
        </div>
        <EventsTable ctx={ctx} events={view.events} empty={t('app.events.none')} withWho={view.admin} />
        {view.eventsMore ? (
          <div class="actions start pad-x">
            <a class="btn sm" href={view.eventsMore}>
              {t('app.events.more')}
            </a>
          </div>
        ) : null}
      </div>
    </AppShell>
  );
};
