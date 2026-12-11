// Puts the MCP endpoint under the load of many AI apps at once (users signed in over OAuth, tool
// calls to services in the fake internet) and prints latency, Postgres pool use, statements per
// request and memory. Runs against a scratch database that it wipes. Usage (docs/TESTING.md,
// "Нагрузка на MCP"):
//   createdb manyplug_load
//   npm run load:mcp -- postgres://postgres@localhost:5432/manyplug_load [--users 1000]
//     [--clients 200] [--seconds 30] [--upstream-ms 80] [--pool 10] [--json]
import { resetDatabase } from '../helpers.js';
import { LOAD_DEFAULTS, runMcpLoad } from './mcp-load.js';

const args = process.argv.slice(2);
const url = args.find((arg) => arg.startsWith('postgres'));
const number = (flag: string, fallback: number) => {
  const at = args.indexOf(flag);
  const value = at >= 0 ? Number(args[at + 1]) : fallback;
  if (!Number.isFinite(value) || value < 0) throw new Error(`${flag} takes a number`);
  return value;
};
if (!url) {
  console.error(
    'Usage: npm run load:mcp -- <postgres url of a scratch database> [--users 1000] [--clients 200]',
  );
  process.exit(1);
}
if (!(globalThis as { gc?: unknown }).gc)
  console.error('(memory numbers include garbage: run with --expose-gc)');

const json = args.includes('--json');
await resetDatabase(url);
const report = await runMcpLoad({
  databaseUrl: url,
  users: number('--users', LOAD_DEFAULTS.users),
  accountsPerUser: number('--accounts', LOAD_DEFAULTS.accountsPerUser),
  concurrency: number('--clients', LOAD_DEFAULTS.concurrency),
  durationMs: number('--seconds', LOAD_DEFAULTS.durationMs / 1000) * 1000,
  upstreamMs: number('--upstream-ms', LOAD_DEFAULTS.upstreamMs),
  abortShare: number('--abort-share', LOAD_DEFAULTS.abortShare),
  poolMax: number('--pool', LOAD_DEFAULTS.poolMax),
  log: (line) => console.error(line),
});

if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`\n${report.chats} chats, ${report.requestsPerSecond} requests/s\n`);
  console.table(report.latency);
  console.log('Statements per request:', report.queriesPerRequest);
  console.log('Postgres pool:', report.pool);
  console.log('Failures:', report.failures);
  console.log('Tool errors:', report.toolErrors);
  console.table(report.memory);
  console.log(`Heap growth: ${report.heapGrowthPerThousandChatsMb} MB per 1000 chats`);
}
