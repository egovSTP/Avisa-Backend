/**
 * Readiness: the dependencies a process needs before it can serve requests. Each check
 * resolves when its dependency is usable and rejects (or times out) when it is not.
 */

export interface ReadinessCheck {
  /** Shown in the response: database, queue. */
  name: string;
  check(): Promise<void>;
}

export type CheckStatus = 'up' | 'down';

export interface ReadinessReport {
  ready: boolean;
  checks: Record<string, CheckStatus>;
  failures: { name: string; error: unknown }[];
}

export const CHECK_TIMEOUT_MS = 2_000;

function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`no answer within ${String(ms)} ms`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

/** Runs every check at once; one slow dependency cannot hold the others up. */
export async function checkReadiness(
  checks: readonly ReadinessCheck[],
  timeoutMs = CHECK_TIMEOUT_MS,
): Promise<ReadinessReport> {
  const results = await Promise.allSettled(
    checks.map((c) =>
      withTimeout(
        Promise.resolve().then(() => c.check()),
        timeoutMs,
      ),
    ),
  );
  const report: ReadinessReport = { ready: true, checks: {}, failures: [] };
  results.forEach((result, index) => {
    const name = checks[index]?.name ?? String(index);
    report.checks[name] = result.status === 'fulfilled' ? 'up' : 'down';
    if (result.status === 'rejected') {
      report.ready = false;
      report.failures.push({ name, error: result.reason });
    }
  });
  return report;
}
