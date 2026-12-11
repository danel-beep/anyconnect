import { beforeAll, describe, expect, it } from 'vitest';
import { needsCatalog } from '../../src/mcp/handler.js';
import { resetDatabase } from '../helpers.js';
import { type LoadReport, runMcpLoad } from './mcp-load.js';

/**
 * A small version of `npm run load:mcp`: many AI apps at once on one hub, some giving up in the
 * middle of a call. It guards what the full run found (docs/TESTING.md, "Нагрузка на MCP"): no
 * request fails under contention, a notification does not build the catalog, and nothing a request
 * holds outlives it (heap and open handles come back after the load).
 */
describe('the MCP endpoint under many apps at once', () => {
  let report: LoadReport;

  beforeAll(async () => {
    await resetDatabase();
    report = await runMcpLoad({
      users: 30,
      concurrency: 15,
      durationMs: 3000,
      upstreamMs: 20,
      abortShare: 0.2,
      poolMax: 4,
    });
  }, 60_000);

  it('answers every request', () => {
    expect(report.failures).toEqual({});
    expect(report.toolErrors).toEqual({});
    expect(report.chats).toBeGreaterThan(15);
    for (const kind of ['initialize', 'tools/list', 'tools/call one account', 'tools/call every account']) {
      expect(report.latency[kind]?.count, kind).toBeGreaterThan(0);
    }
  });

  it('answers notifications without building the catalog', () => {
    // Token check only; building the catalog reads the workspace, its accounts, services and rules.
    expect(report.queriesPerRequest['notifications/initialized']).toBeLessThanOrEqual(2);
    expect(report.queriesPerRequest['tools/list']).toBeGreaterThan(
      report.queriesPerRequest['notifications/initialized']!,
    );
    expect(needsCatalog({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBe(false);
    expect(
      needsCatalog([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/cancelled' },
      ]),
    ).toBe(false);
    expect(needsCatalog({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).toBe(true);
    expect(needsCatalog({ jsonrpc: '2.0', id: 1, result: {} })).toBe(true);
    expect(needsCatalog([])).toBe(true);
  });

  it('keeps nothing of finished or abandoned requests', () => {
    const { afterWarmup, settled } = report.memory;
    expect(settled.heapUsedMb).toBeLessThan(afterWarmup.heapUsedMb + 25);
    // Idle keep-alive sockets stay; timers, aborted calls and streams of finished requests do not.
    expect(settled.handles).toBeLessThanOrEqual(afterWarmup.handles + 5);
  });
});
