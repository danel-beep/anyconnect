import type { Child, FC } from 'hono/jsx';
import { useContext } from 'hono/jsx';
import { BRAND } from '../brand.js';
import { Doc } from './document.js';
import { PageFrame } from './frame.js';
import { type Translate, translator } from './i18n.js';
import { Brand, GoogleG, Icon, Prefs } from './ui.js';

/**
 * Shell of the hub's own pages (sign-in, consent, connect forms, confirmations). Inside the
 * dashboard a route can supply a frame (`PageFrame`), and the same page renders inside the
 * dashboard's sidebar layout instead of the centered card layout.
 */
export const Layout: FC<{
  title: string;
  /** Narrow centered card (sign-in, consent). Otherwise a wider column. */
  narrow?: boolean;
  lang: string;
  /** Adds /assets/webauthn.js (passkeys); pages work without it. */
  script?: boolean;
  /** Reloads the page every this many seconds. */
  refreshSeconds?: number;
  children?: Child;
}> = ({ title, narrow, lang, script, refreshSeconds, children }) => {
  const frame = useContext(PageFrame);
  if (frame)
    return (
      <>
        {frame({ title, passkeys: Boolean(script), ...(refreshSeconds ? { refreshSeconds } : {}), children })}
      </>
    );
  const t = translator(lang === 'ru' ? 'ru' : 'en');
  return (
    <Doc
      title={`${title} · ${BRAND.name}`}
      lang={lang}
      noindex
      passkeys={script}
      bodyClass="auth"
      {...(refreshSeconds ? { refreshSeconds } : {})}
    >
      <header class="auth-top">
        <Brand />
        <Prefs t={t} lang={lang} />
      </header>
      <main id="main" class={narrow ? undefined : 'wide'}>
        {children}
      </main>
      <footer class="auth-foot">
        <a href="/privacy">{t('site.footer.privacy')}</a> · <a href="/terms">{t('site.footer.terms')}</a> ·{' '}
        <a href="/refunds">{t('site.footer.refunds')}</a>
      </footer>
    </Doc>
  );
};

/**
 * A passkey ceremony button, revealed by /assets/webauthn.js when the browser supports passkeys
 * (see `webauthn-client.ts` for the contract). Hidden fields are sent along as JSON.
 */
export const PasskeyForm: FC<{
  mode: 'register' | 'authenticate';
  options: string;
  action: string;
  error: string;
  hidden: Record<string, string>;
  /** Rendered below the error line, e.g. an "or" divider before the next sign-in option. */
  after?: Child;
  class?: string;
  children?: Child;
}> = ({ mode, options, action, error, hidden, after, class: cls, children }) => (
  <form
    method="post"
    action={action}
    class={cls}
    data-passkey={mode}
    data-options={options}
    data-error={error}
    hidden
  >
    {Object.entries(hidden).map(([name, value]) => (
      <input type="hidden" name={name} value={value} />
    ))}
    {children}
    <p class="error" data-role="passkey-error" hidden />
    {after}
  </form>
);

export type LoginMode = 'login' | 'signup' | 'reauth';

export const LoginPage: FC<{
  t: Translate;
  lang: string;
  csrf: string;
  next: string;
  /** login, signup (same Google button, other wording) or reauth (confirm a session again). */
  mode?: LoginMode;
  /** "Continue with Google" is configured. */
  google?: boolean;
  /** The hub can send mail, so a sign-in link by email is offered. */
  emailLink?: boolean;
  signupsOpen?: boolean;
  email?: string;
  error?: string;
  /** Show the email + password form open (after a password error, or when Google is off). */
  passwordOpen?: boolean;
  /** Opened by an AI app's OAuth request: say why the user is here. */
  fromApp?: boolean;
  /** Back-compat with callers that only know about re-authentication. */
  reauth?: boolean;
}> = ({
  t,
  lang,
  csrf,
  next,
  mode: modeProp,
  google,
  emailLink: emailLinkProp,
  signupsOpen,
  email,
  error,
  passwordOpen,
  fromApp,
  reauth,
}) => {
  const mode: LoginMode = modeProp ?? (reauth ? 'reauth' : 'login');
  const title =
    mode === 'reauth' ? t('login.reauthTitle') : mode === 'signup' ? t('signup.title') : t('login.title');
  const subtitle =
    mode === 'reauth'
      ? t('login.reauthSubtitle')
      : mode === 'signup'
        ? t('signup.subtitle')
        : t('login.subtitle');
  const googleHref = `/auth/google?next=${encodeURIComponent(next)}${mode === 'reauth' ? '&reauth=1' : ''}`;
  // With sign-ups closed the sign-up page only says so; existing users sign in on /login.
  const signupClosed = mode === 'signup' && !signupsOpen;
  // Confirming a session again is done with what the account already has, not with a new link.
  const emailLink = Boolean(emailLinkProp) && mode !== 'reauth' && !signupClosed;
  /** A way in without a password is offered, so the password form is folded below it. */
  const passwordless = Boolean(google) || emailLink;
  const showPassword = passwordOpen || !passwordless;
  const passwordForm = (
    <form method="post" action="/login">
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="next" value={next} />
      {mode === 'reauth' ? <input type="hidden" name="reauth" value="1" /> : null}
      <label for="email">{t('login.email')}</label>
      <input id="email" type="email" name="email" autocomplete="username" required value={email ?? ''} />
      <label for="password">{t('login.password')}</label>
      <input id="password" type="password" name="password" autocomplete="current-password" required />
      <div class="actions">
        <button class={passwordless ? 'block' : 'primary block'} type="submit">
          {t('login.submit')}
        </button>
      </div>
    </form>
  );
  return (
    <Layout title={title} narrow lang={lang} script>
      <div class="card">
        <h1>{title}</h1>
        {signupClosed ? null : <p class="muted">{subtitle}</p>}
        {fromApp && mode !== 'reauth' ? (
          <div class="notice info small with-icon">
            <Icon name="zap" />
            <span>{t('login.fromApp')}</span>
          </div>
        ) : null}
        {error ? (
          <p class="error" role="alert">
            {error}
          </p>
        ) : null}
        {google && !signupClosed ? (
          <a class="btn block primary btn-google" href={googleHref}>
            <GoogleG /> {t('login.google')}
          </a>
        ) : null}
        {emailLink ? (
          <form method="post" action="/login/email">
            <input type="hidden" name="csrf" value={csrf} />
            <input type="hidden" name="next" value={next} />
            {google ? <p class="divider small muted">{t('login.or')}</p> : null}
            <label for="link-email">{t('login.link.label')}</label>
            <input
              id="link-email"
              type="email"
              name="email"
              autocomplete="email"
              required
              value={passwordOpen ? '' : (email ?? '')}
            />
            <div class="actions">
              <button class={google ? 'block' : 'primary block'} type="submit">
                <Icon name="mail" /> {t('login.link.submit')}
              </button>
            </div>
            <p class="small muted">{t('login.link.hint')}</p>
          </form>
        ) : null}
        {mode === 'signup' && passwordless && !signupClosed ? (
          <p class="small muted">
            {t('signup.termsA')} <a href="/terms">{t('signup.termsLink')}</a> {t('signup.and')}{' '}
            <a href="/privacy">{t('signup.privacyLink')}</a>.
          </p>
        ) : null}
        {signupClosed ? <div class="notice small">{t('signup.closed')}</div> : null}
        {mode === 'signup' && !signupClosed && !passwordless ? (
          <div class="notice small">{t('signup.noGoogle')}</div>
        ) : null}
        {mode !== 'signup' ? (
          <>
            {passwordless ? (
              <details class="more-ways" open={showPassword}>
                <summary>{t('login.withEmail')}</summary>
                {passwordForm}
              </details>
            ) : (
              passwordForm
            )}
            <PasskeyForm
              mode="authenticate"
              options="/login/passkey/options"
              action="/login/passkey"
              error={t('passkey.failed')}
              hidden={{ csrf, next, flow: 'passwordless' }}
            >
              <div class="actions">
                <button class="block ghost" type="submit">
                  <Icon name="key" /> {t('login.passkey')}
                </button>
              </div>
            </PasskeyForm>
          </>
        ) : null}
      </div>
      {mode === 'login' && passwordless && signupsOpen ? (
        <p class="small muted">
          {t('login.noAccount')}{' '}
          <a href={`/signup?next=${encodeURIComponent(next)}`}>{t('login.signupLink')}</a>
        </p>
      ) : null}
      {mode === 'signup' ? (
        <p class="small muted">
          {t('signup.haveAccount')}{' '}
          <a href={`/login?next=${encodeURIComponent(next)}`}>{t('signup.signInLink')}</a>
        </p>
      ) : null}
    </Layout>
  );
};

/** After asking for a sign-in link: the same words whether or not the address has an account. */
export const EmailLinkSentPage: FC<{ t: Translate; lang: string; email: string; next: string }> = ({
  t,
  lang,
  email,
  next,
}) => (
  <Layout title={t('login.link.sentTitle')} narrow lang={lang}>
    <div class="card">
      <h1>{t('login.link.sentTitle')}</h1>
      <p>{t('login.link.sent', { email })}</p>
      <p class="small muted">{t('login.link.sentSpam')}</p>
      <div class="actions start">
        <a class="btn" href={`/login?next=${encodeURIComponent(next)}`}>
          {t('login.link.again')}
        </a>
      </div>
    </div>
  </Layout>
);

/** Opened from the email: the sign-in happens only when the person presses the button. */
export const EmailLinkConfirmPage: FC<{
  t: Translate;
  lang: string;
  csrf: string;
  token: string;
  email: string;
}> = ({ t, lang, csrf, token, email }) => (
  <Layout title={t('login.link.confirmTitle')} narrow lang={lang}>
    <div class="card">
      <h1>{t('login.link.confirmTitle')}</h1>
      <p>{t('login.link.confirm', { email })}</p>
      <form method="post" action="/login/email/confirm">
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="token" value={token} />
        <div class="actions">
          <button class="primary block" type="submit">
            {t('login.link.confirmSubmit')}
          </button>
        </div>
      </form>
      <p class="small muted">{t('login.link.notYou')}</p>
    </div>
  </Layout>
);

export const ErrorPage: FC<{
  t: Translate;
  lang: string;
  message: string;
  detail?: string;
  title?: string;
  /** Where the main button leads (default: home). */
  back?: { href: string; label: string };
}> = ({ t, lang, message, detail, title, back }) => (
  <Layout title={title ?? t('error.title')} narrow lang={lang}>
    <div class="card">
      <h1>{title ?? t('error.title')}</h1>
      <p>{message}</p>
      {detail ? <p class="muted small">{detail}</p> : null}
      <div class="actions start">
        <a class="btn primary" href={back?.href ?? '/'}>
          {back?.label ?? t('error.back')}
        </a>
      </div>
    </div>
  </Layout>
);

export interface ConsentView {
  clientName: string;
  /** Host that proves the client identity (Client ID Metadata Document), if any. */
  verifiedDomain?: string;
  redirectHost: string;
  knownApp?: string;
  /** The well-known app whose name this unknown app uses. */
  lookalike?: string;
  loopback: boolean;
  workspaceName: string;
  activeAccounts: number;
  /** Set when the app connects to a persona's MCP URL. */
  persona?: { name: string; slug: string };
  /** Set when the app connects to a team's MCP URL: it acts as this member of the team. */
  team?: { name: string };
  /** Which AI client entity the app will be linked to (policies apply to it). */
  clientChoice: { selected: string; options: { value: string; label: string }[] };
  email: string;
  csrf: string;
  hidden: Record<string, string>;
}

/**
 * The approval window an AI app opens. It fits one screen (no scrolling): who asks and where it
 * returns, what it may do, warnings when they apply, and the buttons. The rarely changed "remember
 * as" choice folds away, showing the current pick.
 */
export const ConsentPage: FC<{ t: Translate; lang: string; view: ConsentView }> = ({ t, lang, view }) => {
  const picked = view.clientChoice.options.find((o) => o.value === view.clientChoice.selected);
  const warning = view.loopback
    ? t('consent.loopback')
    : view.knownApp
      ? undefined
      : view.lookalike
        ? t('consent.lookalike', { app: view.lookalike })
        : t('consent.unknown');
  const selfDeclared = view.verifiedDomain ? undefined : t('consent.selfDeclared');
  return (
    <Layout title={t('consent.title', { client: view.clientName })} narrow lang={lang}>
      <div class="card consent">
        <h1>{t('consent.title', { client: view.clientName })}</h1>
        <p class="consent-who">
          {t('consent.redirect')} <strong>{view.redirectHost}</strong>{' '}
          {view.knownApp ? <span class="badge ok">{t('consent.known')}</span> : null}
        </p>
        {view.verifiedDomain ? (
          <p class="small muted">
            {t('consent.verifiedDomain')}: <strong>{view.verifiedDomain}</strong>
          </p>
        ) : null}
        {warning ? (
          <div class="warning small">{selfDeclared ? `${selfDeclared} ${warning}` : warning}</div>
        ) : selfDeclared ? (
          <p class="small muted">{selfDeclared}</p>
        ) : null}
        <p class="consent-can">{t('consent.access')}</p>
        <ul class="bullets consent-list">
          <li>
            {t(view.team ? 'consent.access.team' : 'consent.access.mcp', { count: view.activeAccounts })}
          </li>
          <li>{t('consent.access.offline')}</li>
        </ul>
        {view.persona ? (
          <p class="small">
            {t('consent.persona')}: <strong>{view.persona.name}</strong> ({view.persona.slug}) ·{' '}
            {t('consent.personaHint')}
          </p>
        ) : null}
        {view.team ? (
          <p class="small">
            {t('consent.team')}: <strong>{view.team.name}</strong> · {t('consent.teamHint')}
          </p>
        ) : null}
        <form method="post" action="/oauth/authorize">
          <input type="hidden" name="csrf" value={view.csrf} />
          {Object.entries(view.hidden).map(([name, value]) => (
            <input type="hidden" name={name} value={value} />
          ))}
          <details class="consent-as">
            <summary>
              {t('consent.clientAs')} <strong>{picked?.label}</strong>
            </summary>
            <label class="sr-only" for="ai_client">
              {t('consent.clientAs')}
            </label>
            <select id="ai_client" name="ai_client">
              {view.clientChoice.options.map((option) => (
                <option value={option.value} selected={option.value === view.clientChoice.selected}>
                  {option.label}
                </option>
              ))}
            </select>
            <p class="small muted">{t('consent.clientHint')}</p>
          </details>
          <div class="actions">
            <button type="submit" name="decision" value="deny">
              {t('consent.deny')}
            </button>
            <button class="primary" type="submit" name="decision" value="approve">
              {t('consent.approve')}
            </button>
          </div>
        </form>
        <p class="small muted consent-foot">
          {t('consent.signedInAs', { email: view.email })} ({view.workspaceName}). {t('consent.revokeHint')}
        </p>
      </div>
    </Layout>
  );
};

export const fmt = (date: Date) => date.toISOString().replace('T', ' ').slice(0, 16);

/**
 * The unsubscribe link of an optional email (`EmailPreferences`): asks first (`ask`, so a link
 * scanner opening it changes nothing), then says what changed and offers to undo it.
 */
export const EmailPreferencePage: FC<{
  t: Translate;
  lang: string;
  token: string;
  group: 'triggers' | 'plan';
  state: 'ask' | 'off' | 'on';
}> = ({ t, lang, token, group, state }) => {
  const name = t(`emailPrefs.group.${group}`);
  const action = `/email/unsubscribe?t=${encodeURIComponent(token)}`;
  return (
    <Layout title={t('emailPrefs.title')} narrow lang={lang}>
      <div class="card" data-email-pref={state}>
        <h1>{t('emailPrefs.title')}</h1>
        <p>
          {state === 'ask'
            ? t('emailPrefs.ask', { group: name })
            : t(state === 'off' ? 'emailPrefs.off' : 'emailPrefs.on', { group: name })}
        </p>
        <p class="small muted">{t(`emailPrefs.groupHint.${group}`)}</p>
        {state === 'on' ? null : <p class="small muted">{t('emailPrefs.always')}</p>}
        <form method="post" action={action}>
          <input type="hidden" name="on" value={state === 'off' ? '1' : '0'} />
          <div class="actions">
            <button class={state === 'ask' ? 'primary block' : 'block'} type="submit">
              {t(state === 'off' ? 'emailPrefs.turnOn' : 'emailPrefs.turnOff')}
            </button>
          </div>
        </form>
        <div class="actions">
          <a class="btn block" href="/app/settings#emails">
            {t('emailPrefs.settings')}
          </a>
        </div>
      </div>
    </Layout>
  );
};
