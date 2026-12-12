import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Where the process is in its life: serving, or shutting down (a deploy replaced it, the platform
 * stopped it). Wired once in `createServices` as `ops.lifecycle`; see docs/OPERATIONS.md,
 * «Деплой без простоя».
 *
 * Shutting down is a signal, not a list of callbacks: work that waits for something that may take
 * long (an AI app waiting for a reply in a chat) takes `signal` and wraps up early with its normal
 * "nothing yet" answer, so the app asks again and the next instance serves it.
 */
export class Lifecycle {
  private readonly stopping = new AbortController();

  /** True once shutdown started: health probes answer 503 and long waits end. */
  get draining(): boolean {
    return this.stopping.signal.aborted;
  }

  /** Aborted when shutdown starts. */
  get signal(): AbortSignal {
    return this.stopping.signal;
  }

  beginShutdown(): void {
    this.stopping.abort();
  }
}

/** What `HttpDrain` needs of a Node HTTP server (`serve()` of @hono/node-server returns one). */
export interface DrainableServer {
  on(event: 'request', listener: (req: IncomingMessage, res: ServerResponse) => void): unknown;
  close(callback?: (error?: Error) => void): unknown;
  closeIdleConnections?(): void;
  closeAllConnections?(): void;
}

/**
 * Lets an HTTP server finish what it is answering before the process exits. Counts responses
 * until they are fully written, so streamed answers (an MCP call with progress heartbeats) count
 * until their last byte, not until the handler returned.
 */
export class HttpDrain {
  private readonly active = new Set<ServerResponse>();
  private closing = false;
  private onIdle: (() => void) | undefined;

  constructor(private readonly server: DrainableServer) {
    server.on('request', (_req, res) => {
      this.active.add(res);
      // A keep-alive connection must not carry another request to an instance that is leaving.
      if (this.closing) res.setHeader('connection', 'close');
      res.once('close', () => {
        this.active.delete(res);
        if (this.active.size === 0) this.onIdle?.();
      });
    });
  }

  /** Responses being written right now. */
  get inFlight(): number {
    return this.active.size;
  }

  /**
   * Stops accepting connections, closes idle keep-alive ones, waits up to `timeoutMs` for the
   * answers in flight, then cuts what is left. `left` is how many answers were cut.
   */
  async close(timeoutMs: number): Promise<{ drained: boolean; left: number }> {
    this.closing = true;
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.server.closeIdleConnections?.();
    for (const res of this.active) if (!res.headersSent) res.setHeader('connection', 'close');
    if (this.active.size > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(0, timeoutMs));
        this.onIdle = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.onIdle = undefined;
    }
    const left = this.active.size;
    this.server.closeAllConnections?.();
    // Every connection is gone now; the callback comes on the next turn of the loop.
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 1_000).unref())]);
    return { drained: left === 0, left };
  }
}

/**
 * Runs shutdown steps in order within one time budget, and exits the process at the end of the
 * budget whatever is still running. The budget must stay under the platform's own limit before it
 * kills the process (Render: 30 s by default), so the steps that release shared things (leases,
 * the database pool) get to run.
 */
export function runShutdown(options: {
  budgetMs: number;
  steps: Array<{ name: string; run: (remainingMs: number) => Promise<unknown> }>;
  onStepError: (step: string, error: unknown) => void;
  exit?: (code: number) => void;
  now?: () => number;
}): Promise<void> {
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const now = options.now ?? Date.now;
  const deadline = now() + options.budgetMs;
  let forced = false;
  const force = setTimeout(() => {
    forced = true;
    exit(1);
  }, options.budgetMs);
  force.unref?.();
  return (async () => {
    for (const step of options.steps) {
      try {
        await step.run(Math.max(0, deadline - now()));
      } catch (error) {
        options.onStepError(step.name, error);
      }
    }
    clearTimeout(force);
    if (!forced) exit(0);
  })();
}
