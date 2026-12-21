import type { FC } from 'hono/jsx';
import type { AiProviderId, TriggerEventStatus, TriggerSource } from '../db/schema.js';
import {
  DEFAULT_DAILY_RUNS,
  DEFAULT_MINUTES_BEFORE,
  MAX_DAILY_RUNS,
  MAX_MINUTES_BEFORE,
} from '../triggers/spec.js';
import { AppShell, Flash, PageHead, type SetupStep, SetupSteps, type ShellInfo } from './app.js';
import type { Key } from './i18n.js';
import type { PageCtx } from './page-context.js';
import {
  AskAi,
  FILTER_FROM,
  Fold,
  fmtAgo,
  fmtNumber,
  Hidden,
  Icon,
  ListFilter,
  LiveEditNotes,
  Meter,
  SectionHead,
} from './ui.js';

/**
 * Triggers in the dashboard (`/app/triggers`): the rules "when a message, an email or a calendar
 * event matches, do…",
 * and the live feed of what they matched. The separate AI API page (`/app/ai`) holds the user's
 * own keys that `ai` triggers wake. The user's AI app sets both up through the chat tools
 * (`manyplug_*_trigger`, `manyplug_*ai_key*`), so the pages lead with what to ask it; pasting a key
 * is the only step that has to happen here. The manual form stays folded as a fallback. See
 * `docs/TRIGGERS.md`.
 */

export type TriggerKind = 'check' | 'notify' | 'tool' | 'ai';

export interface TriggerRowView {
  id: string;
  name: string;
  enabled: boolean;
  paused: string | null;
  when: TriggerSource;
  accounts: string;
  everyAccount: boolean;
  filter: Record<string, string | boolean | number>;
  do: TriggerKind;
  action: string;
  dailyLimit: number | null;
  runsToday: number;
  /** Watched accounts the hub cannot read on its own: the trigger misses or delays their news. */
  blocked?: Array<{ id: string; label: string; reason: 'reauth' | 'sealed' }> | undefined;
}

export interface TriggerEventView {
  id: string;
  trigger: string;
  status: TriggerEventStatus;
  service: string;
  from?: string | undefined;
  title?: string | undefined;
  preview?: string | undefined;
  summary?: string | undefined;
  /** Why it did not run (limit, loop…), or an error. */
  note?: string | undefined;
  tokens: number | null;
  at: Date;
}

export interface AccountOption {
  /** "", "service" or "service:name". */
  value: string;
  label: string;
  when: TriggerSource;
}

export interface TriggersView {
  triggers: TriggerRowView[];
  events: TriggerEventView[];
  accounts: AccountOption[];
  keys: Array<{ id: string; label: string }>;
  hasTelegram: boolean;
  flash?: { kind: 'ok' | 'bad'; text: string } | undefined;
}

const STATUS_CLASS: Record<TriggerEventStatus, string> = {
  new: 'badge accent',
  delivered: 'badge ok',
  running: 'badge',
  done: 'badge ok',
  awaiting_confirmation: 'badge warn',
  failed: 'badge bad',
  skipped: 'badge',
};

const filterText = (ctx: PageCtx, filter: Record<string, string | boolean | number>): string => {
  const parts = Object.entries(filter).map(([k, v]) =>
    typeof v === 'boolean'
      ? ctx.t(`triggers.filter.${k}` as Key)
      : `${ctx.t(`triggers.filter.${k}` as Key)}: ${v}`,
  );
  return parts.length ? parts.join(' · ') : ctx.t('triggers.filter.any');
};

const TriggerList: FC<{ ctx: PageCtx; view: TriggersView }> = ({ ctx, view }) => {
  const { t, lang } = ctx;
  return (
    <div class="card flush">
      <div class="card-head pad">
        <h2>{t('triggers.list')}</h2>
      </div>
      {view.triggers.length >= FILTER_FROM ? (
        <ListFilter
          t={t}
          id="trigger-q"
          target="#triggers"
          label={t('triggers.find')}
          empty={t('triggers.noMatch')}
        />
      ) : null}
      <ul class="plain pad-x" id="triggers">
        {view.triggers.map((tr) => {
          const on = tr.enabled && !tr.paused;
          return (
            <li
              class="trigger-row"
              id={`trigger-${tr.id}`}
              data-search={`${tr.name} ${tr.everyAccount ? '' : tr.accounts} ${filterText(ctx, tr.filter)}`}
            >
              <span class="grow">
                <strong>{tr.name}</strong>{' '}
                {on ? (
                  <span class="badge ok">{t('triggers.on')}</span>
                ) : tr.paused ? (
                  <span class="badge warn">{t('triggers.paused')}</span>
                ) : (
                  <span class="badge">{t('triggers.off')}</span>
                )}
                <div class="small muted">
                  {t(`triggers.when.${tr.when}` as Key)} ·{' '}
                  {tr.everyAccount ? t('triggers.everyAccount') : tr.accounts} · {filterText(ctx, tr.filter)}
                </div>
                <div class="small">
                  <Icon name="arrow" /> {t(`triggers.do.${tr.do}` as Key)}
                  {tr.do === 'tool' || tr.do === 'ai' ? <code class="small">{tr.action}</code> : null}
                </div>
                <div class="small muted">
                  {tr.dailyLimit === null
                    ? t('triggers.runsNoLimit', { n: fmtNumber(lang, tr.runsToday) })
                    : t('triggers.runs', {
                        n: fmtNumber(lang, tr.runsToday),
                        max: fmtNumber(lang, tr.dailyLimit),
                      })}
                  {tr.paused ? ` · ${t('triggers.pausedWhy')}` : ''}
                </div>
                {tr.blocked?.map((b) => (
                  <div class="small" data-trigger-blocked={b.reason}>
                    <span class="badge warn">{t(`triggers.blocked.${b.reason}.badge`)}</span>{' '}
                    <a href={`/app/accounts/${encodeURIComponent(b.id)}`}>{b.label}</a> ·{' '}
                    {t(`triggers.blocked.${b.reason}`)}
                  </div>
                ))}
              </span>
              <span class="trigger-actions">
                <a
                  class="btn sm"
                  href={`/app/triggers/${encodeURIComponent(tr.id)}`}
                  aria-label={t('triggers.edit', { name: tr.name })}
                >
                  <Icon name="pen" /> {t('triggers.editShort')}
                </a>
                <form method="post" action={`/app/triggers/${encodeURIComponent(tr.id)}/toggle`}>
                  <Hidden values={{ csrf: ctx.csrf, enabled: on ? '0' : '1' }} />
                  <button type="submit" class="sm">
                    <Icon name={on ? 'pause' : 'play'} /> {t(on ? 'triggers.turnOff' : 'triggers.turnOn')}
                  </button>
                </form>
                <form method="post" action={`/app/triggers/${encodeURIComponent(tr.id)}/delete`}>
                  <Hidden values={{ csrf: ctx.csrf }} />
                  <button
                    type="submit"
                    class="sm danger"
                    aria-label={t('triggers.delete', { name: tr.name })}
                  >
                    <Icon name="trash" />
                  </button>
                </form>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
};

const EventFeed: FC<{ ctx: PageCtx; view: TriggersView }> = ({ ctx, view }) => {
  const { t, lang } = ctx;
  return (
    <div class="card flush" id="trigger-events" data-poll="10">
      <div class="card-head pad">
        <h2>{t('triggers.events')}</h2>
        <p class="small muted">{t('triggers.eventsSub')}</p>
      </div>
      {view.events.length ? (
        <ul class="plain pad-x">
          {view.events.map((e) => (
            <li class="trigger-event">
              <span class="grow">
                <strong>{e.trigger}</strong>{' '}
                <span class={STATUS_CLASS[e.status]}>{t(`triggers.status.${e.status}` as Key)}</span>
                <div class="small muted">
                  {[e.service, e.from, e.title].filter(Boolean).join(' · ')}
                  {e.preview ? ` · ${e.preview}` : ''}
                </div>
                {e.summary ? <div class="small">{e.summary}</div> : null}
                {e.note ? <div class="small muted">{e.note}</div> : null}
              </span>
              <span class="small muted">
                {fmtAgo(lang, e.at)}
                {e.tokens ? ` · ${t('triggers.tokens', { n: fmtNumber(lang, e.tokens) })}` : ''}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p class="muted pad">{t('triggers.noEvents')}</p>
      )}
    </div>
  );
};

const KINDS: TriggerKind[] = ['check', 'notify', 'tool', 'ai'];

/** Filter words the form asks for: "only when" in the open, "skip when" folded. */
const ONLY_FIELDS = ['from', 'text', 'chat', 'subject'] as const;
const SKIP_FIELDS = ['not_from', 'not_text', 'not_chat', 'not_subject'] as const;

/**
 * A trigger as the form shows it: a new one starts from {@link NEW_TRIGGER}, an existing one from
 * its settings. `account` is the picker's value, `when:` plus "", "service" or "service:name".
 */
export interface TriggerFormValues {
  name: string;
  account: string;
  /** Shown when `account` is not among the pickable accounts (removed, or cannot be read now). */
  accountLabel?: string | undefined;
  filter: Partial<Record<(typeof ONLY_FIELDS)[number] | (typeof SKIP_FIELDS)[number], string>> & {
    skip_bulk?: boolean | undefined;
    spam?: boolean | undefined;
    minutes_before?: number | undefined;
  };
  do: TriggerKind;
  task?: string | undefined;
  tool?: string | undefined;
  /** JSON text. */
  args?: string | undefined;
  aiKey?: string | null | undefined;
  instructions?: string | undefined;
  /** Comma-separated. */
  tools?: string | undefined;
  /** JSON text of the argument limits (do=ai). */
  allow?: string | undefined;
  askBeforeRisky: boolean;
  notify: boolean;
  dailyLimit: number | null;
}

const NEW_TRIGGER: TriggerFormValues = {
  name: '',
  account: 'message:',
  filter: {},
  do: 'check',
  askBeforeRisky: true,
  notify: true,
  dailyLimit: DEFAULT_DAILY_RUNS,
};

/**
 * The fields of a trigger, shared by "Create one by hand" and the edit page, so both set the same
 * things the chat tools do (`manyplug_create_trigger` / `manyplug_update_trigger`).
 */
const TriggerFields: FC<{ ctx: PageCtx; view: TriggerFormContext; value: TriggerFormValues }> = ({
  ctx,
  view,
  value: v,
}) => {
  const { t } = ctx;
  const sources = [
    { value: 'message:', label: t('triggers.allMessages') },
    { value: 'mail:', label: t('triggers.allMail') },
    { value: 'calendar:', label: t('triggers.allCalendars') },
    ...view.accounts.map((a) => ({ value: `${a.when}:${a.value}`, label: a.label })),
  ];
  if (!sources.some((s) => s.value === v.account))
    sources.unshift({ value: v.account, label: v.accountLabel ?? v.account });
  const skipOpen = SKIP_FIELDS.some((f) => v.filter[f]) || Boolean(v.filter.skip_bulk || v.filter.spam);
  return (
    <>
      <div class="grid-2 tight">
        <div>
          <label for="tr-name">{t('triggers.name')}</label>
          <input
            id="tr-name"
            type="text"
            name="name"
            required
            maxlength={80}
            value={v.name}
            placeholder={t('triggers.namePlaceholder')}
          />
        </div>
        <div>
          <label for="tr-account">{t('triggers.source')}</label>
          <select id="tr-account" name="account">
            {sources.map((s) => (
              <option value={s.value} selected={s.value === v.account}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <fieldset class="trigger-filter">
        <legend>{t('triggers.filter')}</legend>
        <p class="hint">{t('triggers.filterHint')}</p>
        <div class="grid-2 tight">
          {ONLY_FIELDS.map((field) => (
            <div>
              <label for={`tr-${field}`}>{t(`triggers.filter.${field}` as Key)}</label>
              <input
                id={`tr-${field}`}
                type="text"
                name={field}
                maxlength={300}
                value={v.filter[field] ?? ''}
                placeholder={t(`triggers.filter.${field}Placeholder` as Key)}
              />
            </div>
          ))}
          <div>
            <label for="tr-before">{t('triggers.filter.minutes_before')}</label>
            <input
              id="tr-before"
              type="number"
              name="minutesBefore"
              min={0}
              max={MAX_MINUTES_BEFORE}
              value={v.filter.minutes_before === undefined ? '' : String(v.filter.minutes_before)}
              placeholder={t('triggers.filter.minutes_beforePlaceholder', { n: DEFAULT_MINUTES_BEFORE })}
            />
          </div>
        </div>
        <details class="trigger-skip" open={skipOpen}>
          <summary>{t('triggers.skip')}</summary>
          <p class="hint">{t('triggers.skipHint')}</p>
          <div class="grid-2 tight">
            {SKIP_FIELDS.map((field) => (
              <div>
                <label for={`tr-${field}`}>{t(`triggers.filter.${field}` as Key)}</label>
                <input
                  id={`tr-${field}`}
                  type="text"
                  name={field}
                  maxlength={300}
                  value={v.filter[field] ?? ''}
                />
              </div>
            ))}
          </div>
          <label class="check-label" for="tr-skip-bulk">
            <input id="tr-skip-bulk" type="checkbox" name="skip_bulk" checked={Boolean(v.filter.skip_bulk)} />{' '}
            {t('triggers.filter.skip_bulk')} <span class="muted">{t('triggers.mailOnly')}</span>
          </label>
          <label class="check-label" for="tr-spam">
            <input id="tr-spam" type="checkbox" name="spam" checked={Boolean(v.filter.spam)} />{' '}
            {t('triggers.filter.spam')} <span class="muted">{t('triggers.mailOnly')}</span>
          </label>
        </details>
      </fieldset>
      <fieldset class="choice-list">
        <legend>{t('triggers.action')}</legend>
        {KINDS.map((kind) => (
          <label class="choice">
            <input type="radio" name="do" value={kind} checked={kind === v.do} />
            <span>
              <strong>{t(`triggers.do.${kind}` as Key)}</strong>
              <span class="small muted">{t(`triggers.do.${kind}Hint` as Key)}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div class="trigger-more for-check">
        <label for="tr-task">{t('triggers.task')}</label>
        <input
          id="tr-task"
          type="text"
          name="task"
          maxlength={1000}
          value={v.task ?? ''}
          placeholder={t('triggers.taskPlaceholder')}
        />
        <p class="hint">{t('triggers.taskHint')}</p>
      </div>
      <div class="trigger-more for-notify">
        <p class="hint">{view.hasTelegram ? t('triggers.notifyReady') : t('triggers.notifyNoTelegram')}</p>
      </div>
      <div class="trigger-more for-tool">
        <label for="tr-tool">{t('triggers.tool')}</label>
        <input
          id="tr-tool"
          type="text"
          name="tool"
          maxlength={100}
          value={v.tool ?? ''}
          placeholder="telegram_send"
          spellcheck={false}
        />
        <label for="tr-args">{t('triggers.args')}</label>
        <textarea
          id="tr-args"
          name="args"
          maxlength={4000}
          spellcheck={false}
          placeholder={'{"chat": "@me", "text": "{{from}}: {{text}}"}'}
        >
          {v.args ?? ''}
        </textarea>
        <p class="hint">{t('triggers.argsHint')}</p>
      </div>
      <div class="trigger-more for-ai">
        {view.keys.length ? (
          <>
            <label for="tr-key">{t('triggers.key')}</label>
            <select id="tr-key" name="aiKey">
              {view.keys.map((k) => (
                <option value={k.id} selected={k.id === v.aiKey}>
                  {k.label}
                </option>
              ))}
            </select>
          </>
        ) : (
          <div class="notice">
            {t('triggers.noKey')}{' '}
            <a href="/app/ai">
              <strong>{t('triggers.addKey')}</strong>
            </a>
          </div>
        )}
        <label for="tr-instructions">{t('triggers.instructions')}</label>
        <textarea
          id="tr-instructions"
          name="instructions"
          maxlength={4000}
          placeholder={t('triggers.instructionsPlaceholder')}
        >
          {v.instructions ?? ''}
        </textarea>
        <label for="tr-tools">{t('triggers.tools')}</label>
        <input
          id="tr-tools"
          type="text"
          name="tools"
          maxlength={1000}
          value={v.tools ?? ''}
          spellcheck={false}
          placeholder="telegram_read_chat, telegram_send"
        />
        <p class="hint">{t('triggers.toolsHint')}</p>
        <label for="tr-allow">{t('triggers.allow')}</label>
        <textarea
          id="tr-allow"
          name="allow"
          maxlength={4000}
          spellcheck={false}
          placeholder={'{"telegram_send": {"chat": ["@me"]}}'}
        >
          {v.allow ?? ''}
        </textarea>
        <p class="hint">{t('triggers.allowHint')}</p>
        <label class="check-label" for="tr-ask">
          <input id="tr-ask" type="checkbox" name="askBeforeRisky" checked={v.askBeforeRisky} />{' '}
          {t('triggers.askBeforeRisky')}
        </label>
        <label class="check-label" for="tr-notify">
          <input id="tr-notify" type="checkbox" name="notify" checked={v.notify} />{' '}
          {t('triggers.notifySummary')}
        </label>
      </div>
      <div class="grid-2 tight">
        <div>
          <label for="tr-limit">{t('triggers.limit')}</label>
          <input
            id="tr-limit"
            type="number"
            name="dailyLimit"
            min={1}
            max={MAX_DAILY_RUNS}
            value={String(v.dailyLimit ?? DEFAULT_DAILY_RUNS)}
          />
        </div>
        <label class="check-label trigger-nolimit" for="tr-nolimit">
          <input id="tr-nolimit" type="checkbox" name="noLimit" checked={v.dailyLimit === null} />{' '}
          {t('triggers.noLimit')}
        </label>
      </div>
      <p class="hint">{t('triggers.limitHint')}</p>
    </>
  );
};

/** What the trigger form offers to pick from. */
type TriggerFormContext = Pick<TriggersView, 'accounts' | 'keys' | 'hasTelegram'>;

const NewTrigger: FC<{ ctx: PageCtx; view: TriggersView }> = ({ ctx, view }) => {
  const { t } = ctx;
  return (
    <Fold id="new" icon="pen" title={t('triggers.manual')} sub={t('triggers.manualSub')}>
      <form method="post" action="/app/triggers" class="trigger-form">
        <Hidden values={{ csrf: ctx.csrf }} />
        <TriggerFields ctx={ctx} view={view} value={NEW_TRIGGER} />
        <div class="actions start">
          <button type="submit" class="primary">
            <Icon name="plus" /> {t('triggers.create')}
          </button>
        </div>
      </form>
    </Fold>
  );
};

export interface TriggerEditView extends TriggerFormContext {
  id: string;
  value: TriggerFormValues;
  /** On and not paused: the "On" box starts ticked. */
  on: boolean;
  paused: boolean;
  /** Edit version the form was filled from: sent back, so a save over a newer change is refused. */
  revision: number;
  /**
   * The save was refused because the trigger changed meanwhile: the form shows the user's own edits
   * (not refreshed live), and saving again replaces the other change on purpose.
   */
  conflict?: boolean | undefined;
  flash?: { kind: 'ok' | 'bad'; text: string } | undefined;
}

/** `/app/triggers/:id`: the same form as "Create one by hand", filled in with the trigger. */
export const TriggerEditPage: FC<{ ctx: PageCtx; shell: ShellInfo; view: TriggerEditView }> = ({
  ctx,
  shell,
  view,
}) => {
  const { t } = ctx;
  const base = `/app/triggers/${encodeURIComponent(view.id)}`;
  return (
    <AppShell ctx={ctx} shell={shell} section="triggers" title={view.value.name}>
      <PageHead
        crumbs={
          <>
            <a href="/app/triggers">{t('triggers.title')}</a> / {view.value.name}
          </>
        }
        title={t('triggers.editTitle')}
        sub={t('triggers.editSub')}
      />
      <Flash flash={view.flash} />
      {view.conflict ? <div class="notice bad">{t('triggers.conflict')}</div> : null}
      {/* Live (data-poll): a change made elsewhere shows up here while the user has not started
          editing; with unsaved edits it is left alone and a note says so (site.js). */}
      <section class="card" id="trigger-edit-live" data-poll={view.conflict ? undefined : '10'}>
        <LiveEditNotes changed={t('app.live.changed')} gone={t('app.live.gone')} />
        <form method="post" action={base} class="trigger-form" id="trigger-edit">
          <Hidden values={{ csrf: ctx.csrf, revision: String(view.revision) }} />
          <label class="check-label trigger-enabled" for="tr-enabled">
            <input id="tr-enabled" type="checkbox" name="enabled" checked={view.on} />{' '}
            <strong>{t('triggers.enabled')}</strong>
            {view.paused ? <span class="small muted"> · {t('triggers.pausedWhy')}</span> : null}
          </label>
          <TriggerFields ctx={ctx} view={view} value={view.value} />
          <div class="actions start">
            <button type="submit" class="primary">
              <Icon name="check" /> {t('triggers.save')}
            </button>
            <a class="btn" href="/app/triggers">
              {t('triggers.cancel')}
            </a>
          </div>
        </form>
      </section>
    </AppShell>
  );
};

export const TriggersPage: FC<{ ctx: PageCtx; shell: ShellInfo; view: TriggersView }> = ({
  ctx,
  shell,
  view,
}) => {
  const { t } = ctx;
  return (
    <AppShell ctx={ctx} shell={shell} section="triggers" title={t('triggers.title')}>
      <PageHead title={t('triggers.title')} sub={t('triggers.sub')} />
      <Flash flash={view.flash} />
      <section class="card" id="ask">
        <SectionHead icon="chat" title={t('triggers.askTitle')} hint={t('triggers.askText')} />
        <AskAi
          t={t}
          id="triggers-ask"
          title={t('triggers.ask')}
          hint={t('triggers.askHint')}
          prompts={[
            t('triggers.askPrompt1'),
            t('triggers.askPrompt2'),
            t('triggers.askPrompt3'),
            t('triggers.askPrompt4'),
          ]}
        />
        <h3 class="trigger-kinds-title">{t('triggers.kinds')}</h3>
        <ul class="trigger-kinds">
          {KINDS.map((kind) => (
            <li>
              <strong>{t(`triggers.do.${kind}` as Key)}</strong>
              <span class="small muted">
                {t(`triggers.do.${kind}Hint` as Key)}
                {kind === 'ai' && !view.keys.length ? (
                  <>
                    {' '}
                    <a href="/app/ai">{t('triggers.kindAiNoKey')}</a>
                  </>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      </section>
      {/* Live (data-poll): triggers made, changed, paused or deleted elsewhere (another window, the AI
          app) show up without a reload, so a button here never acts on a stale card. */}
      <div id="trigger-list" data-poll="10">
        {view.triggers.length ? <TriggerList ctx={ctx} view={view} /> : null}
      </div>
      <EventFeed ctx={ctx} view={view} />
      <NewTrigger ctx={ctx} view={view} />
    </AppShell>
  );
};

// ---------------------------------------------------------------------------
// AI API keys
// ---------------------------------------------------------------------------

export interface AiKeyRowView {
  id: string;
  provider: AiProviderId;
  providerName: string;
  label: string;
  model: string;
  keyHint: string;
  dailyRuns: number | null;
  runsToday: number;
  tokensToday: number;
  lastUsedAt: Date | null;
  lastError: string | null;
  /** Edit version the key's form sends back (see src/lib/revisions.ts). */
  revision: number;
}

export interface AiKeysView {
  keys: AiKeyRowView[];
  providers: Array<{ id: AiProviderId; name: string; defaultModel: string; keysUrl: string }>;
  /** Triggers that wake an AI on a key: the "tell your AI" step is done once there is one. */
  aiTriggers: number;
  defaultRuns: number;
  flash?: { kind: 'ok' | 'bad'; text: string } | undefined;
}

/** Pasting a key: the one step that cannot happen in a chat (keys never pass through one). */
const AddKeyForm: FC<{ ctx: PageCtx; view: AiKeysView }> = ({ ctx, view }) => {
  const { t, lang } = ctx;
  return (
    <form method="post" action="/app/ai" class="trigger-form" autocomplete="off">
      <Hidden values={{ csrf: ctx.csrf }} />
      <fieldset class="choice-list">
        <legend>{t('aikeys.provider')}</legend>
        {view.providers.map((p, i) => (
          <label class="choice">
            <input type="radio" name="provider" value={p.id} checked={i === 0} />
            <span>
              <strong>{p.name}</strong>
              <span class="small muted">{t('aikeys.defaultModel', { model: p.defaultModel })}</span>
              <span class="small">
                <a href={p.keysUrl} target="_blank" rel="noopener noreferrer">
                  {t('aikeys.getKey')}
                </a>
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <label for="k-key">{t('aikeys.key')}</label>
      <div class="key-paste">
        <input
          id="k-key"
          type="password"
          name="key"
          required
          maxlength={500}
          autocomplete="off"
          spellcheck={false}
          placeholder={t('aikeys.keyPlaceholder')}
        />
        <button type="submit" class="primary">
          <Icon name="check" /> {t('aikeys.saveKey')}
        </button>
      </div>
      <p class="hint">{t('aikeys.defaults', { n: fmtNumber(lang, view.defaultRuns) })}</p>
    </form>
  );
};

const KeyRow: FC<{ ctx: PageCtx; k: AiKeyRowView }> = ({ ctx, k }) => {
  const { t, lang } = ctx;
  const runs =
    k.dailyRuns === null
      ? t('aikeys.runsToday', { n: fmtNumber(lang, k.runsToday), tokens: fmtNumber(lang, k.tokensToday) })
      : t('aikeys.runsTodayOf', {
          n: fmtNumber(lang, k.runsToday),
          max: fmtNumber(lang, k.dailyRuns),
          tokens: fmtNumber(lang, k.tokensToday),
        });
  return (
    <li class="key-row">
      <div class="key-head">
        <span class="grow">
          <strong>{k.label}</strong> <span class="badge">{k.providerName}</span>
          <div class="small muted">
            <code class="small">{k.model}</code> · ••••{k.keyHint}
            {k.lastUsedAt ? ` · ${t('aikeys.lastUsed', { when: fmtAgo(lang, k.lastUsedAt) })}` : ''}
          </div>
          {k.lastError ? <div class="small key-error">{k.lastError}</div> : null}
        </span>
        <form method="post" action={`/app/ai/${encodeURIComponent(k.id)}/delete`}>
          <Hidden values={{ csrf: ctx.csrf }} />
          <button type="submit" class="sm danger" aria-label={t('aikeys.delete', { name: k.label })}>
            <Icon name="trash" />
          </button>
        </form>
      </div>
      <div class="small muted">{runs}</div>
      <Meter used={k.runsToday} limit={k.dailyRuns} label={runs} />
      <p class="small muted key-change">{t('aikeys.changeHint', { name: k.label })}</p>
      <details class="key-edit">
        <summary>{t('aikeys.editHere')}</summary>
        <form method="post" action={`/app/ai/${encodeURIComponent(k.id)}`} class="inline-form">
          <Hidden values={{ csrf: ctx.csrf, revision: String(k.revision) }} />
          <div>
            <label for={`m-${k.id}`}>{t('aikeys.model')}</label>
            <input
              id={`m-${k.id}`}
              type="text"
              name="model"
              maxlength={100}
              value={k.model}
              spellcheck={false}
            />
          </div>
          <div>
            <label for={`l-${k.id}`}>{t('aikeys.limit')}</label>
            <input
              id={`l-${k.id}`}
              type="number"
              name="dailyRuns"
              min={1}
              max={100000}
              value={k.dailyRuns === null ? '' : String(k.dailyRuns)}
              placeholder={t('aikeys.noLimitShort')}
            />
          </div>
          <button type="submit" class="sm">
            {t('aikeys.save')}
          </button>
        </form>
        <p class="hint">{t('aikeys.limitHint')}</p>
      </details>
    </li>
  );
};

export const AiKeysPage: FC<{ ctx: PageCtx; shell: ShellInfo; view: AiKeysView }> = ({
  ctx,
  shell,
  view,
}) => {
  const { t } = ctx;
  const hasKey = view.keys.length > 0;
  const steps: SetupStep[] = [
    {
      done: hasKey,
      title: t('aikeys.step1'),
      text: t('aikeys.step1Text'),
      cta: t('aikeys.step1Cta'),
      href: '#new',
    },
    {
      done: hasKey && view.aiTriggers > 0,
      title: t('aikeys.step2'),
      text: t('aikeys.step2Text'),
      cta: t('aikeys.step2Cta'),
      href: '#ask',
    },
    {
      done: view.keys.some((k) => k.lastUsedAt),
      title: t('aikeys.step3'),
      text: t('aikeys.step3Text'),
      cta: t('aikeys.step3Cta'),
      href: '/app/triggers',
    },
  ];
  return (
    <AppShell ctx={ctx} shell={shell} section="ai" title={t('aikeys.title')}>
      <PageHead title={t('aikeys.title')} sub={t('aikeys.sub')} />
      <Flash flash={view.flash} />
      <SetupSteps ctx={ctx} steps={steps} title={t('aikeys.steps')} />
      {hasKey ? null : (
        <section class="card" id="new">
          <SectionHead icon="key" title={t('aikeys.add')} hint={t('aikeys.addHint')} />
          <AddKeyForm ctx={ctx} view={view} />
        </section>
      )}
      <section class="card" id="ask">
        <SectionHead icon="chat" title={t('aikeys.askTitle')} hint={t('aikeys.askText')} />
        <AskAi
          t={t}
          id="aikeys-ask"
          title={t('aikeys.ask')}
          hint={t('aikeys.askHint')}
          prompts={[
            t('aikeys.askPrompt1'),
            t('aikeys.askPrompt2'),
            t('aikeys.askPrompt3'),
            t('aikeys.askPrompt4'),
          ]}
        />
      </section>
      {/* Live (data-poll): use today, and a key changed or removed elsewhere (another window, the AI
          app); a key the user is editing here is left alone (site.js). */}
      <div id="ai-keys-live" data-poll="10">
        <LiveEditNotes changed={t('app.live.changed')} />
        {hasKey ? (
          <div class="card flush">
            <div class="card-head pad">
              <h2>{t('aikeys.list')}</h2>
            </div>
            <ul class="plain pad-x">
              {view.keys.map((k) => (
                <KeyRow ctx={ctx} k={k} />
              ))}
            </ul>
          </div>
        ) : null}
      </div>
      {hasKey ? (
        <Fold id="new" icon="plus" title={t('aikeys.addAnother')} sub={t('aikeys.addAnotherSub')}>
          <AddKeyForm ctx={ctx} view={view} />
        </Fold>
      ) : null}
      <div class="card">
        <h2>{t('aikeys.safe')}</h2>
        <ul class="trigger-how">
          <li>{t('aikeys.safe1')}</li>
          <li>{t('aikeys.safe2')}</li>
          <li>{t('aikeys.safe3')}</li>
        </ul>
      </div>
    </AppShell>
  );
};
