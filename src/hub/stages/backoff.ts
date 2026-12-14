import { BRAND } from '../../brand.js';
import type { ServiceBackoff } from '../../lib/service-backoff.js';
import { type Middleware, unitKey, unitLabel } from '../executor.js';
import { errorResult } from '../result.js';

export interface BackoffStageOptions {
  /** A pause this short is waited out (the AI gets the answer, a little later). */
  maxWaitMs?: number;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Honours a service's "slow down" (429, or a Retry-After on a failure) for the account it came
 * from (see `ServiceBackoff`): until the pause is over, calls to that account are not sent. A short
 * pause is waited out; a long one is answered at once with how long is left, so the AI tells the
 * user or does something else instead of retrying into the limit. Sits inside `limits` and
 * `circuit`: their retries pass through here, and its own answers never count as an outage.
 */
export function backoffStage(backoff: ServiceBackoff, options: BackoffStageOptions = {}): Middleware {
  const maxWaitMs = options.maxWaitMs ?? 5_000;
  return async (call, next) => {
    if (call.scope !== 'account') return next();
    const key = `acct:${unitKey(call)}`;
    const waitMs = backoff.remainingMs(key);
    if (waitMs > 0) {
      if (waitMs > maxWaitMs || Date.now() + waitMs + 1_000 >= call.deadline) {
        call.audit.outcome = 'rate_limited';
        const seconds = Math.ceil(waitMs / 1000);
        return errorResult(
          `${call.connector.name} asked ${BRAND.name} to wait before calling it again for ${unitLabel(call)}, so the hub did not call it. Retry after ${seconds} s; other accounts and services are not affected.`,
          'rate_limited',
          seconds,
        );
      }
      // Calls that waited together do not all arrive in the same millisecond.
      await sleep(waitMs + Math.floor(Math.random() * 100), call.signal);
    }
    const result = await next();
    if (!call.invoked) return result;
    const error = result.error;
    const asked = error?.retryAfterSeconds ? error.retryAfterSeconds * 1000 : undefined;
    if (error?.kind === 'rate_limited') backoff.slowDown(key, asked);
    // A failure that says when to come back (503 + Retry-After, a token endpoint's wait).
    else if (error && asked !== undefined && error.kind === 'upstream') backoff.slowDown(key, asked);
    else if (!result.isError) backoff.clear(key);
    return result;
  };
}
