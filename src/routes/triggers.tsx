import { Hono } from 'hono';
import { z } from 'zod';
import { connectorText } from '../connectors/sdk.js';
import type { Principal } from '../core/principal.js';
import type { TriggerChange, TriggerDo, TriggerWhen } from '../hub/trigger-tools.js';
import { formRevision, isEditConflict } from '../lib/revisions.js';
import { AI_PROVIDER_IDS, AI_PROVIDERS } from '../triggers/ai/providers.js';
import type { TriggerSettings } from '../triggers/service.js';
import { DEFAULT_DAILY_RUNS, MAX_DAILY_RUNS, MAX_MINUTES_BEFORE, TRIGGER_SOURCES } from '../triggers/spec.js';
import type { TriggerEvent } from '../triggers/store.js';
import type { Key } from '../web/i18n.js';
import {
  type AccountOption,
  AiKeysPage,
  TriggerEditPage,
  type TriggerEventView,
  type TriggerFormValues,
  TriggersPage,
} from '../web/triggers.js';
import { audited } from './audit-trail.js';
import type { AppContext, AppEnv } from './context.js';
import { type AppAuth, appAction, appPage, pageCtx, setFlash, shellInfo, takeFlash } from './page-helpers.js';

const EVENTS_SHOWN = 30;

/** The signed-in user acting on their own workspace from the dashboard. */
const sessionPrincipal = (auth: AppAuth): Principal => ({
  kind: 'session',
  userId: auth.user.id,
  workspaceId: auth.workspace.id,
  scopes: [],
});

/** "Runs per day" with its "No daily limit" box: null means no limit. */
const dailyLimit = (form: Record<string, string>, field: string): number | null => {
  if (form.noLimit === 'on') return null;
  const raw = (form[field] ?? '').trim();
  if (!raw) return null;
  return z.coerce.number().int().min(1).max(MAX_DAILY_RUNS).parse(raw);
};

const TriggerForm = z.object({
  name: z.string().trim().min(1).max(80),
  account: z.string().regex(/^(message|mail|calendar):[\w.:@-]{0,200}$/),
  do: z.enum(['check', 'notify', 'tool', 'ai']),
  from: z.string().max(300).default(''),
  text: z.string().max(300).default(''),
  chat: z.string().max(300).default(''),
  subject: z.string().max(300).default(''),
  not_from: z.string().max(300).default(''),
  not_text: z.string().max(300).default(''),
  not_chat: z.string().max(300).default(''),
  not_subject: z.string().max(300).default(''),
  minutesBefore: z.string().trim().max(5).default(''),
  task: z.string().trim().max(1000).default(''),
  tool: z.string().trim().max(100).default(''),
  args: z.string().trim().max(4000).default(''),
  aiKey: z.string().trim().max(100).default(''),
  instructions: z.string().trim().max(4000).default(''),
  tools: z.string().max(1000).default(''),
  allow: z.string().trim().max(4000).default(''),
});

/** A JSON object typed into the form, or {@link BadArgs} with the note for the user. */
function jsonObject(text: string, note: Key): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BadArgs(note);
  return parsed as Record<string, unknown>;
}

/** The new-trigger form as the same change the chat tool `manyplug_create_trigger` takes. */
function triggerInput(
  form: Record<string, string>,
): TriggerChange & { name: string; when: TriggerWhen; do: TriggerDo } {
  const input = TriggerForm.parse(form);
  const split = input.account.indexOf(':');
  const when = input.account.slice(0, split) as TriggerWhen;
  const account = input.account.slice(split + 1);
  const args =
    input.do === 'tool' && input.args ? jsonObject(input.args, 'triggers.flash.badArgs') : undefined;
  // Empty removes the limits: the edit form shows the current ones in this field.
  const allow =
    input.do === 'ai' && input.allow
      ? (jsonObject(input.allow, 'triggers.flash.badAllow') as TriggerChange['allow'])
      : null;
  const tools = input.tools
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    name: input.name,
    when,
    ...(account ? { account } : {}),
    filter: {
      from: input.from,
      text: input.text,
      chat: input.chat,
      subject: input.subject,
      not_from: input.not_from,
      not_text: input.not_text,
      not_chat: input.not_chat,
      not_subject: input.not_subject,
      ...(form.skip_bulk === 'on' ? { skip_bulk: true } : {}),
      ...(form.spam === 'on' ? { spam: true } : {}),
      ...(when === 'calendar' && input.minutesBefore
        ? {
            minutes_before: z.coerce.number().int().min(0).max(MAX_MINUTES_BEFORE).parse(input.minutesBefore),
          }
        : {}),
    },
    do: input.do,
    // Empty clears the task an edited trigger had.
    ...(input.do === 'check' ? { task: input.task } : {}),
    ...(input.do === 'tool' ? { tool: input.tool, args: args ?? {} } : {}),
    ...(input.do === 'ai'
      ? {
          instructions: input.instructions,
          tools,
          ...(input.aiKey ? { aiKey: input.aiKey } : {}),
          askBeforeRisky: form.askBeforeRisky === 'on',
          notify: form.notify === 'on',
          allow,
        }
      : {}),
    dailyLimit: dailyLimit(form, 'dailyLimit'),
  };
}

/** A JSON field of the form that is not an object; `note` says how it should look. */
class BadArgs extends Error {
  constructor(readonly note: Key) {
    super(note);
  }
}

/** The account picker's value for a trigger: `when:` plus "", "service" or "service:name". */
const accountValue = (t: TriggerSettings): string =>
  t.account === null ? `${t.when}:@removed` : `${t.when}:${t.account}`;

/** A trigger's settings as the edit form shows them. */
function formValues(c: AppContext, t: TriggerSettings): TriggerFormValues {
  const a = t.action;
  const json = (value: unknown) => JSON.stringify(value, null, 2);
  return {
    name: t.name,
    account: accountValue(t),
    accountLabel: t.account === null ? c.get('t')('triggers.removedAccount') : t.accountLabel,
    filter: t.filter,
    do: a.kind,
    ...(a.kind === 'check' ? { task: a.task } : {}),
    ...(a.kind === 'tool' ? { tool: a.tool, args: Object.keys(a.args).length ? json(a.args) : '' } : {}),
    ...(a.kind === 'ai'
      ? {
          instructions: a.instructions,
          tools: a.tools.join(', '),
          allow: a.allow ? json(a.allow) : '',
          aiKey: t.aiKeyId,
        }
      : {}),
    askBeforeRisky: a.kind === 'ai' ? a.confirmRisky : true,
    notify: a.kind === 'ai' ? a.notify : true,
    dailyLimit: t.dailyLimit,
  };
}

/**
 * What the user typed into the edit form, shown again when the save was refused because the trigger
 * changed meanwhile. Unreadable parts fall back to the trigger's current values.
 */
function postedValues(form: Record<string, string>, current: TriggerFormValues): TriggerFormValues {
  const text = (name: string) => form[name] ?? '';
  const minutes = Number.parseInt(text('minutesBefore'), 10);
  const limit = Number.parseInt(text('dailyLimit'), 10);
  const kind = TriggerForm.shape.do.safeParse(form.do);
  return {
    name: text('name'),
    account: TriggerForm.shape.account.safeParse(form.account).success ? form.account! : current.account,
    accountLabel: current.accountLabel,
    filter: {
      from: text('from'),
      text: text('text'),
      chat: text('chat'),
      subject: text('subject'),
      not_from: text('not_from'),
      not_text: text('not_text'),
      not_chat: text('not_chat'),
      not_subject: text('not_subject'),
      skip_bulk: form.skip_bulk === 'on',
      spam: form.spam === 'on',
      ...(Number.isFinite(minutes) ? { minutes_before: minutes } : {}),
    },
    do: kind.success ? kind.data : current.do,
    task: text('task'),
    tool: text('tool'),
    args: text('args'),
    aiKey: form.aiKey || null,
    instructions: text('instructions'),
    tools: text('tools'),
    allow: text('allow'),
    askBeforeRisky: form.askBeforeRisky === 'on',
    notify: form.notify === 'on',
    dailyLimit: form.noLimit === 'on' || !Number.isFinite(limit) ? null : limit,
  };
}

/** Account picker entries: one per service with several accounts, then each account. */
async function accountOptions(c: AppContext, workspaceId: string): Promise<AccountOption[]> {
  const s = c.get('services');
  const [watchable, connectors] = await Promise.all([
    s.triggers.service.watchable(workspaceId),
    s.connectors.list(workspaceId),
  ]);
  const names = new Map(connectors.map((x) => [x.id, connectorText(x, c.get('locale')).name]));
  const out: AccountOption[] = [];
  for (const when of TRIGGER_SOURCES) {
    const rows = [...watchable[when]].sort(
      (a, b) => a.connectorId.localeCompare(b.connectorId) || a.label.localeCompare(b.label),
    );
    for (const connectorId of new Set(rows.map((r) => r.connectorId))) {
      const service = names.get(connectorId) ?? connectorId;
      const accounts = rows.filter((r) => r.connectorId === connectorId);
      if (accounts.length > 1) out.push({ when, value: connectorId, label: service });
      for (const a of accounts)
        out.push({ when, value: `${a.connectorId}:${a.name}`, label: `${service}: ${a.label}` });
    }
  }
  return out;
}

function eventView(c: AppContext, event: TriggerEvent, names: Map<string, string>): TriggerEventView {
  const t = c.get('t');
  const item = event.item;
  const r = event.result;
  return {
    id: event.id,
    trigger: names.get(event.triggerId) ?? '',
    status: event.status,
    service: item?.service ?? '',
    from: item?.from,
    title: item?.chatTitle ?? item?.subject,
    preview: item?.text ? clipText(item.text, 160) : undefined,
    summary: r.summary ? clipText(r.summary, 600) : undefined,
    note: r.skipped ? t(`triggers.skip.${r.skipped}` as Key) : r.error ? clipText(r.error, 300) : undefined,
    tokens: event.tokens,
    at: event.createdAt,
  };
}

const clipText = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * Triggers (`/app/triggers`) and the user's own AI keys (`/app/ai`) in the dashboard. The same
 * operations are chat tools (`manyplug_*_trigger`); keys are set only here, never through a chat.
 * See docs/TRIGGERS.md.
 */
export function triggerRoutes() {
  const app = new Hono<AppEnv>();

  app.get(
    '/app/triggers',
    appPage('/app/triggers', async (c, auth) => {
      const s = c.get('services');
      const ws = auth.workspace.id;
      const [triggers, events, accounts, keys, channels, shell] = await Promise.all([
        s.triggers.service.list(ws),
        s.triggers.service.events(ws, { limit: EVENTS_SHOWN }),
        accountOptions(c, ws),
        s.triggers.keys.list(ws),
        s.notificationChannels.status(auth.user.id),
        shellInfo(c, ws),
      ]);
      const names = new Map(triggers.map((tr) => [tr.id, tr.name]));
      return c.html(
        <TriggersPage
          ctx={pageCtx(c, auth.user)}
          shell={shell}
          view={{
            triggers,
            events: events.map((e) => eventView(c, e, names)),
            accounts,
            keys: keys.map((k) => ({ id: k.id, label: `${k.label} (${k.model})` })),
            hasTelegram: channels.telegram.linked,
            flash: takeFlash(c),
          }}
        />,
      );
    }),
  );

  app.post(
    '/app/triggers',
    audited('trigger.change'),
    appAction('/app/triggers', async (c, auth, form) => {
      let input: ReturnType<typeof triggerInput>;
      try {
        input = triggerInput(form);
      } catch (error) {
        if (error instanceof BadArgs) {
          setFlash(c, 'bad', error.note);
          return undefined;
        }
        throw error;
      }
      await c.get('services').triggers.service.create(sessionPrincipal(auth), input);
      setFlash(c, 'ok', 'triggers.flash.created');
      return undefined;
    }),
  );

  const gone = { to: '/app/triggers', flash: 'triggers.flash.gone' } as const;

  /** The edit page: filled from the trigger, or (after a refused save) with what the user typed. */
  const editPage = async (
    c: AppContext,
    auth: AppAuth,
    trigger: TriggerSettings,
    conflict?: { form: Record<string, string> },
  ) => {
    const s = c.get('services');
    const ws = auth.workspace.id;
    const [accounts, keys, channels, shell] = await Promise.all([
      accountOptions(c, ws),
      s.triggers.keys.list(ws),
      s.notificationChannels.status(auth.user.id),
      shellInfo(c, ws),
    ]);
    const current = formValues(c, trigger);
    return c.html(
      <TriggerEditPage
        ctx={pageCtx(c, auth.user)}
        shell={shell}
        view={{
          id: trigger.id,
          value: conflict ? postedValues(conflict.form, current) : current,
          on: conflict ? conflict.form.enabled === 'on' : trigger.enabled && !trigger.paused,
          paused: Boolean(trigger.paused),
          // After a refused save, the form carries the newer revision: saving again is on purpose.
          revision: trigger.revision,
          conflict: Boolean(conflict),
          accounts,
          keys: keys.map((k) => ({ id: k.id, label: `${k.label} (${k.model})` })),
          hasTelegram: channels.telegram.linked,
          flash: takeFlash(c),
        }}
      />,
      conflict ? 409 : 200,
    );
  };

  app.get(
    '/app/triggers/:id',
    appPage(
      '/app/triggers',
      async (c, auth) =>
        editPage(
          c,
          auth,
          await c.get('services').triggers.service.settings(auth.workspace.id, c.req.param('id')!),
        ),
      gone,
    ),
  );

  app.post(
    '/app/triggers/:id',
    audited('trigger.change'),
    appAction(
      (_form, c) => `/app/triggers/${encodeURIComponent(c.req.param('id') ?? '')}`,
      async (c, auth, form) => {
        const service = c.get('services').triggers.service;
        const ws = auth.workspace.id;
        const current = await service.settings(ws, c.req.param('id')!);
        const revision = formRevision(form.revision);
        // Changed elsewhere since the form was opened: nothing is computed from the old version.
        if (revision !== undefined && revision !== current.revision)
          return editPage(c, auth, current, { form });
        const kept = form.account === accountValue(current);
        let input: ReturnType<typeof triggerInput>;
        try {
          // A watched account that was removed has no pickable value: kept as it is, unless changed.
          input = triggerInput(kept ? { ...form, account: `${current.when}:` } : form);
        } catch (error) {
          if (error instanceof BadArgs) {
            setFlash(c, 'bad', error.note);
            return undefined;
          }
          throw error;
        }
        const { when, account, ...rest } = input;
        const on = current.enabled && !current.paused;
        const enabled = form.enabled === 'on';
        try {
          // The dashboard user is the owner: the same change the chat tool makes, without the
          // confirmation it asks the AI app for (see `widens` in src/hub/trigger-tools.ts).
          await service.update(
            sessionPrincipal(auth),
            current.id,
            {
              ...rest,
              ...(kept ? {} : { when, account: account ?? '' }),
              ...(input.dailyLimit === current.dailyLimit ? { dailyLimit: undefined } : {}),
              ...(enabled !== on ? { enabled } : {}),
            },
            current.revision,
          );
        } catch (error) {
          // Changed between the read above and the write: show the newer version with the user's edits.
          if (isEditConflict(error))
            return editPage(c, auth, await service.settings(ws, current.id), { form });
          throw error;
        }
        setFlash(c, 'ok', 'triggers.flash.saved');
        return c.redirect(`/app/triggers#trigger-${encodeURIComponent(current.id)}`, 303);
      },
      gone,
    ),
  );

  app.post(
    '/app/triggers/:id/toggle',
    audited('trigger.change'),
    appAction(
      '/app/triggers',
      async (c, auth, form) => {
        // The state the button showed is the one asked for: pressing a stale "Turn off" never turns it on.
        await c.get('services').triggers.service.update(sessionPrincipal(auth), c.req.param('id')!, {
          enabled: form.enabled === '1',
        });
        setFlash(c, 'ok', 'triggers.flash.saved');
        return undefined;
      },
      gone,
    ),
  );

  app.post(
    '/app/triggers/:id/delete',
    audited('trigger.change'),
    appAction(
      '/app/triggers',
      async (c, auth) => {
        await c.get('services').triggers.service.delete(auth.workspace.id, c.req.param('id')!);
        setFlash(c, 'ok', 'triggers.flash.deleted');
        return undefined;
      },
      // Already deleted elsewhere: what the user wanted is done.
      { to: '/app/triggers', flash: 'triggers.flash.deleted', kind: 'ok' },
    ),
  );

  app.get(
    '/app/ai',
    appPage('/app/ai', async (c, auth) => {
      const s = c.get('services');
      const ws = auth.workspace.id;
      const [keys, triggers, shell] = await Promise.all([
        s.triggers.keys.list(ws),
        s.triggers.service.list(ws),
        shellInfo(c, ws),
      ]);
      return c.html(
        <AiKeysPage
          ctx={pageCtx(c, auth.user)}
          shell={shell}
          view={{
            keys,
            providers: AI_PROVIDER_IDS.map((id) => {
              const p = AI_PROVIDERS[id];
              return { id, name: p.name, defaultModel: p.defaultModel, keysUrl: p.keysUrl };
            }),
            aiTriggers: triggers.filter((tr) => tr.do === 'ai').length,
            defaultRuns: DEFAULT_DAILY_RUNS,
            flash: takeFlash(c),
          }}
        />,
      );
    }),
  );

  const KeyForm = z.object({
    provider: z.enum(AI_PROVIDER_IDS),
    key: z.string().trim().min(1).max(500),
    label: z.string().trim().max(60).default(''),
    model: z.string().trim().max(100).default(''),
  });

  app.post(
    '/app/ai',
    audited('ai_key.change'),
    appAction('/app/ai', async (c, auth, form) => {
      const input = KeyForm.parse(form);
      await c.get('services').triggers.keys.create(auth.workspace.id, {
        provider: input.provider,
        key: input.key,
        label: input.label || undefined,
        model: input.model || undefined,
        // The page asks only for the key: the limit starts at the default, and the AI changes it.
        dailyRuns:
          'dailyRuns' in form || 'noLimit' in form ? dailyLimit(form, 'dailyRuns') : DEFAULT_DAILY_RUNS,
      });
      setFlash(c, 'ok', 'aikeys.flash.saved');
      return undefined;
    }),
  );

  app.post(
    '/app/ai/:id',
    audited('ai_key.change'),
    appAction('/app/ai', async (c, auth, form) => {
      const model = z.string().trim().max(100).default('').parse(form.model);
      await c
        .get('services')
        .triggers.keys.update(
          auth.workspace.id,
          c.req.param('id')!,
          { ...(model ? { model } : {}), dailyRuns: dailyLimit(form, 'dailyRuns') },
          formRevision(form.revision),
        );
      setFlash(c, 'ok', 'aikeys.flash.updated');
      return undefined;
    }),
  );

  app.post(
    '/app/ai/:id/delete',
    audited('ai_key.change'),
    appAction(
      '/app/ai',
      async (c, auth) => {
        await c.get('services').triggers.keys.delete(auth.workspace.id, c.req.param('id')!);
        setFlash(c, 'ok', 'aikeys.flash.deleted');
        return undefined;
      },
      // Already removed elsewhere: what the user wanted is done.
      { to: '/app/ai', flash: 'aikeys.flash.deleted', kind: 'ok' },
    ),
  );

  return app;
}
