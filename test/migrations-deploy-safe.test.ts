import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A deploy starts the new release (which applies its migrations at startup) while the previous one
 * still serves requests on the same database for a minute or so. So a migration must leave the
 * schema usable by the code of the release before it: add, don't take away or change in place
 * (expand now, contract in a later release once no running code uses the old shape).
 * docs/OPERATIONS.md, «Деплой без простоя».
 *
 * A migration that has to do one of these anyway (say, dropping a column the previous release
 * already stopped using) says why in a line `-- deploy-safe: <reason>`.
 */
const UNSAFE: Array<{ rule: string; pattern: RegExp }> = [
  { rule: 'drops a table', pattern: /\bDROP\s+TABLE\b/i },
  { rule: 'drops a column', pattern: /\bDROP\s+COLUMN\b/i },
  { rule: 'renames a table or column', pattern: /\bRENAME\s+(?:COLUMN\b|TO\b|"[^"]+"\s+TO\b)/i },
  { rule: 'changes a column type', pattern: /\bALTER\s+COLUMN\s+"?[\w]+"?\s+(?:SET\s+DATA\s+)?TYPE\b/i },
  { rule: 'makes a column NOT NULL', pattern: /\bSET\s+NOT\s+NULL\b/i },
  { rule: 'drops a column default', pattern: /\bDROP\s+DEFAULT\b/i },
  {
    rule: 'adds a NOT NULL column without a default',
    pattern: /\bADD\s+COLUMN\b(?:(?!\bDEFAULT\b)[^;])*\bNOT\s+NULL\b(?:(?!\bDEFAULT\b)[^;])*(?:;|$)/i,
  },
];

/** Written before this rule; each was checked by hand when it shipped (or ran with one instance). */
const BEFORE_THE_RULE = new Set([
  // Dropped a table the previous release no longer used.
  '0023_drop_vault_device_requests.sql',
  // Moved Telegram bots to their own service; ran while the hub had one instance and no users.
  '0024_telegram_split.sql',
]);

const MARKER = /^--\s*deploy-safe:\s*\S/m;

/** Statements of a migration that the previous release may not survive. */
function deployUnsafe(sql: string): string[] {
  // Temporary tables live only in the migration's own session.
  const temp = new Set([...sql.matchAll(/CREATE\s+TEMP(?:ORARY)?\s+TABLE\s+"?(\w+)"?/gi)].map((m) => m[1]));
  const statements = sql
    .split(/-->\s*statement-breakpoint|;\s*\n/)
    .map((s) =>
      s
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .trim(),
    )
    .filter(Boolean);
  const found: string[] = [];
  for (const statement of statements) {
    const droppedTemp = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?"?(\w+)"?/i.exec(statement);
    if (droppedTemp && temp.has(droppedTemp[1]!)) continue;
    for (const { rule, pattern } of UNSAFE) if (pattern.test(statement)) found.push(rule);
  }
  return found;
}

describe('migrations survive the previous release running alongside', () => {
  const dir = join(import.meta.dirname, '..', 'drizzle');
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql'));

  it.each(files)('%s', (file) => {
    const sql = readFileSync(join(dir, file), 'utf8');
    if (BEFORE_THE_RULE.has(file) || MARKER.test(sql)) return;
    expect(
      deployUnsafe(sql),
      `${file}: expand now, contract in a later release (or add -- deploy-safe: <why>)`,
    ).toEqual([]);
  });

  it('recognises what breaks the running release and lets additive changes through', () => {
    expect(deployUnsafe('ALTER TABLE "a" DROP COLUMN "b";')).toEqual(['drops a column']);
    expect(deployUnsafe('ALTER TABLE "a" RENAME COLUMN "b" TO "c";')).toEqual(['renames a table or column']);
    expect(deployUnsafe('ALTER TABLE "a" RENAME TO "b";')).toEqual(['renames a table or column']);
    expect(deployUnsafe('ALTER TABLE "a" ALTER COLUMN "b" SET DATA TYPE text;')).toEqual([
      'changes a column type',
    ]);
    expect(deployUnsafe('ALTER TABLE "a" ALTER COLUMN "b" SET NOT NULL;')).toEqual([
      'makes a column NOT NULL',
    ]);
    expect(deployUnsafe('ALTER TABLE "a" ADD COLUMN "b" text NOT NULL;')).toEqual([
      'adds a NOT NULL column without a default',
    ]);
    expect(deployUnsafe('DROP TABLE "a" CASCADE;')).toEqual(['drops a table']);
    expect(
      deployUnsafe(
        [
          'ALTER TABLE "a" ADD COLUMN "b" text NOT NULL DEFAULT \'x\';',
          'ALTER TABLE "a" ADD COLUMN "c" integer DEFAULT 0 NOT NULL;',
          'ALTER TABLE "a" ADD COLUMN "d" timestamp with time zone;',
          'CREATE INDEX "a_b" ON "a" USING btree ("b");',
          '-- DROP COLUMN in a comment',
          'CREATE TEMP TABLE "t" AS SELECT 1;',
          'DROP TABLE "t";',
        ].join('--> statement-breakpoint\n'),
      ),
    ).toEqual([]);
  });
});
