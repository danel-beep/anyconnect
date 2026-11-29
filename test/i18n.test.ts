import { readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AppError } from '../src/lib/errors.js';
import { errorMessage } from '../src/web/error-texts.js';
import { coreEn, coreRu, type Key, translator } from '../src/web/i18n.js';

type Dict = Record<string, string>;

/** Every dictionary of the UI: the core one in `i18n.ts` and one En/Ru pair per file in `i18n/`. */
async function dictionaries(): Promise<{ name: string; en: Dict; ru: Dict }[]> {
  const dir = fileURLToPath(new URL('../src/web/i18n/', import.meta.url));
  const parts = [{ name: 'i18n.ts', en: coreEn as Dict, ru: coreRu as Dict }];
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.ts'))
    .sort()) {
    const mod = (await import(/* @vite-ignore */ pathToFileURL(dir + file).href)) as Record<string, unknown>;
    const names = Object.keys(mod);
    const en = names.filter((n) => n.endsWith('En'));
    expect(en, `${file} exports one English dictionary`).toHaveLength(1);
    const ru = `${en[0]!.slice(0, -2)}Ru`;
    expect(names, `${file} exports ${ru} next to ${en[0]}`).toContain(ru);
    parts.push({ name: file, en: mod[en[0]!] as Dict, ru: mod[ru] as Dict });
  }
  return parts;
}

/** Placeholder names in a text: `{name}` and the plural form `{n|day|days}`. */
const placeholders = (text: string) =>
  [...new Set([...text.matchAll(/\{(\w+)(?:\|[^}]*)?\}/g)].map((m) => m[1]))].sort();

const plurals = (text: string) => [...text.matchAll(/\{\w+\|([^}]+)\}/g)].map((m) => m[1]!.split('|'));

const CYRILLIC = /[А-Яа-яЁё]/;
/** An English word written in lowercase: a Russian text without Cyrillic may only hold names and codes. */
const ENGLISH_WORD = /\b[a-z]{3,}\b/;

describe('UI translations', () => {
  it('gives every key the same set of keys in English and Russian', async () => {
    for (const { name, en, ru } of await dictionaries())
      expect(Object.keys(ru).sort(), name).toEqual(Object.keys(en).sort());
  });

  it('defines each key in one dictionary only, so none silently overrides another', async () => {
    const owner = new Map<string, string>();
    const clashes: string[] = [];
    for (const { name, en } of await dictionaries())
      for (const key of Object.keys(en)) {
        const first = owner.get(key);
        if (first) clashes.push(`${key}: ${first} and ${name}`);
        else owner.set(key, name);
      }
    expect(clashes).toEqual([]);
  });

  it('serves every dictionary through the translator', async () => {
    const en = translator('en');
    const ru = translator('ru');
    const missing: string[] = [];
    for (const { name, en: enDict, ru: ruDict } of await dictionaries())
      for (const key of Object.keys(enDict) as Key[]) {
        if (en(key) !== enDict[key] || ru(key) !== ruDict[key]) missing.push(`${name}: ${key}`);
      }
    expect(missing).toEqual([]);
  });

  it('keeps the same placeholders in both languages', async () => {
    const wrong: string[] = [];
    for (const { en, ru } of await dictionaries())
      for (const key of Object.keys(en)) {
        const a = placeholders(en[key]!).join(',');
        const b = placeholders(ru[key]!).join(',');
        if (a !== b) wrong.push(`${key}: {${a}} vs {${b}}`);
      }
    expect(wrong).toEqual([]);
  });

  it('writes plural forms for each language: one|other in English, one|few|many in Russian', async () => {
    const wrong: string[] = [];
    for (const { en, ru } of await dictionaries())
      for (const key of Object.keys(en)) {
        if (plurals(en[key]!).some((forms) => forms.length !== 2)) wrong.push(`en ${key}`);
        if (plurals(ru[key]!).some((forms) => forms.length !== 3)) wrong.push(`ru ${key}`);
      }
    expect(wrong).toEqual([]);
  });

  it('has no empty texts, no Russian in English texts and no English left in Russian ones', async () => {
    const wrong: string[] = [];
    for (const { en, ru } of await dictionaries())
      for (const key of Object.keys(en)) {
        const english = en[key]!;
        const russian = ru[key]!;
        if (!english.trim() || !russian.trim()) wrong.push(`empty ${key}`);
        if (CYRILLIC.test(english)) wrong.push(`Cyrillic in en ${key}: ${english}`);
        const words = russian.replace(/\{[^}]*\}/g, '');
        if (!CYRILLIC.test(words) && ENGLISH_WORD.test(words)) wrong.push(`English in ru ${key}: ${russian}`);
        // Russian pages say «ИИ»: "AI" is left only in product names (OpenAI, AI Studio…).
        if (/(?<![\w-])AI(?![\w-]|\s[A-Z])/.test(words)) wrong.push(`"AI" in ru ${key}: ${russian}`);
      }
    expect(wrong).toEqual([]);
  });
});

describe('error texts', () => {
  it('shows a coded error in the page language with its details filled in', () => {
    const error = new AppError(409, 'account_name_taken', 'An account named "work" already exists', {
      name: 'work',
    });
    expect(errorMessage(translator('ru'), error)).toBe(
      'Аккаунт с именем «work» уже есть. Выберите другое имя.',
    );
    expect(errorMessage(translator('en'), error)).toBe(
      'An account named “work” already exists. Choose another name.',
    );
  });

  it('falls back to the error’s own message for codes without a text', () => {
    const error = new AppError(400, 'bad_request', 'Something specific');
    expect(errorMessage(translator('ru'), error)).toBe('Something specific');
  });

  it('keeps the error’s own message when its details do not fill the text', () => {
    const error = new AppError(400, 'mcp_unreachable', 'Could not connect to the MCP server: timeout', [
      { path: 'url', message: 'bad' },
    ]);
    expect(errorMessage(translator('ru'), error)).toBe('Could not connect to the MCP server: timeout');
  });
});
