/**
 * The person's language, the same everywhere the hub speaks to them: pages, the hub's emails,
 * Telegram messages, confirmation and consent pages, links handed to the AI. One rule decides it
 * (`resolveLocale`), and numbers and dates are written the same way for a language wherever they
 * appear (`formatNumber`, `formatDate`…). docs/ARCHITECTURE.md, «Язык пользователя».
 */

export type Locale = 'ru' | 'en';

export const LOCALES: readonly Locale[] = ['en', 'ru'];

/** The language when nothing else is known: the audience is international. */
export const DEFAULT_LOCALE: Locale = 'en';

/** Query parameter that opens a page in a language for one request (`?lang=ru`). */
export const LANG_PARAM = 'lang';

/** The `Intl` locale a language is formatted with: "1 Dec 2026, 14:05" / "1 дек. 2026 г., 14:05". */
export const INTL_LOCALE: Record<Locale, string> = { en: 'en-GB', ru: 'ru-RU' };

/** A supported language from a tag such as "ru", "ru-RU" or "EN_us", else undefined. */
export function parseLanguageTag(tag: string | null | undefined): Locale | undefined {
  const code = tag?.trim().slice(0, 2).toLowerCase();
  return code === 'ru' || code === 'en' ? code : undefined;
}

/** The first of the candidates that is a supported language ("ru-RU" counts as "ru"), else the default. */
export function pickLocale(...candidates: (string | null | undefined)[]): Locale {
  for (const candidate of candidates) {
    const locale = parseLanguageTag(candidate);
    if (locale) return locale;
  }
  return DEFAULT_LOCALE;
}

/**
 * The supported language the browser prefers most (`Accept-Language`, by its q-values), if any.
 * "de-DE,ru;q=0.8,en;q=0.5" is Russian: German has no version, Russian is the next choice.
 */
export function fromAcceptLanguage(header: string | null | undefined): Locale | undefined {
  if (!header) return undefined;
  let best: { locale: Locale; q: number; at: number } | undefined;
  header
    .split(',')
    .slice(0, 20)
    .forEach((part, at) => {
      const [tag, ...params] = part.split(';');
      const locale = parseLanguageTag(tag);
      if (!locale) return;
      const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
      const q = qParam ? Number(qParam.slice(2)) : 1;
      if (!Number.isFinite(q) || q <= 0) return;
      if (!best || q > best.q || (q === best.q && at < best.at)) best = { locale, q, at };
    });
  return best?.locale;
}

/** What is known about a person's language, from strongest to weakest. */
export interface LocaleSignals {
  /** Picked in Settings (`users.locale`); null = automatic. */
  chosen?: string | null | undefined;
  /** The language the site was shown in at their last sign-in or language switch (`users.web_locale`). */
  web?: string | null | undefined;
  /** Their Telegram app's language, from the hub bot's chat (`notification_channels.locale`). */
  telegram?: string | null | undefined;
}

/**
 * The person's language: their choice in Settings, else the browser's (saved at sign-in), else
 * their Telegram app's, else English.
 */
export function resolveLocale(signals: LocaleSignals): Locale {
  return pickLocale(signals.chosen, signals.web, signals.telegram);
}

// --- Numbers and dates ---------------------------------------------------------

const NBSP = '\u00a0';

/** Grouped digits: "12,345" / "12 345". */
export const formatNumber = (lang: string, n: number, options?: Intl.NumberFormatOptions) =>
  new Intl.NumberFormat(INTL_LOCALE[pickLocale(lang)], options).format(n);

/** US dollars: "$1,234.50" / "1 234,50 $". Whole amounts without cents. */
export const formatUsd = (lang: string, usd: number, maximumFractionDigits = usd % 1 ? 2 : 0) =>
  formatNumber(lang, usd, {
    style: 'currency',
    currency: 'USD',
    currencyDisplay: 'narrowSymbol',
    maximumFractionDigits,
  });

/**
 * A day, or a moment with `withTime`, in UTC (the hub knows no zone): "1 Dec 2026" / "1 дек. 2026 г.".
 * Spaces are non-breaking, so a date never wraps in the middle.
 */
export const formatDate = (lang: string, date: Date, withTime = false) =>
  new Intl.DateTimeFormat(INTL_LOCALE[pickLocale(lang)], {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
    timeZone: 'UTC',
  })
    .format(date)
    .replace(/ /g, NBSP);

/** A day with the month in full, for articles and emails: "1 December 2026" / "1 декабря 2026 г.". */
export const formatLongDate = (lang: string, date: Date) =>
  new Intl.DateTimeFormat(INTL_LOCALE[pickLocale(lang)], {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);

/** A moment in full with "UTC" after it, for emails: "1 December 2026 at 15:00 UTC". */
export const formatMoment = (lang: string, date: Date) =>
  `${new Intl.DateTimeFormat(INTL_LOCALE[pickLocale(lang)], {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  }).format(date)} UTC`;

/**
 * A short day for chart axes: "6 Oct" / "6 окт."; with `withYear`, "6 Oct 2026" / "6 окт. 2026 г.".
 * `day` is YYYY-MM-DD. Labels of one series pass `spansYears(days)`, so "31 Dec … 1 Jan" never
 * reads as one year.
 */
export const formatDay = (lang: string, day: string, withYear = false) =>
  new Intl.DateTimeFormat(INTL_LOCALE[pickLocale(lang)], {
    day: 'numeric',
    month: 'short',
    ...(withYear ? { year: 'numeric' as const } : {}),
    timeZone: 'UTC',
  })
    .format(new Date(`${day}T00:00:00Z`))
    .replace(/ /g, NBSP);

/** Whether days (YYYY-MM-DD, any order) fall in more than one calendar year. */
export const spansYears = (days: readonly string[]) => new Set(days.map((d) => d.slice(0, 4))).size > 1;

/** "5 minutes ago" style time for activity lists; past a month, the date. */
export function formatAgo(lang: string, date: Date, now = Date.now()): string {
  const rtf = new Intl.RelativeTimeFormat(INTL_LOCALE[pickLocale(lang)], { numeric: 'auto' });
  const s = Math.round((date.getTime() - now) / 1000);
  const abs = Math.abs(s);
  if (abs < 60) return rtf.format(s, 'second');
  if (abs < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (abs < 86_400) return rtf.format(Math.round(s / 3600), 'hour');
  if (abs < 30 * 86_400) return rtf.format(Math.round(s / 86_400), 'day');
  return formatDate(lang, date);
}
