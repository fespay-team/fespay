export type QrCleanupStep = {
  name: string;
  timeoutMs: number;
  close: () => void | Promise<void>;
};

type Outcome =
  | { name: string; status: 'fulfilled' }
  | { name: string; status: 'rejected' | 'timeout'; reason: unknown };

export class QrCleanupError extends AggregateError {
  constructor(readonly outcomes: readonly Outcome[], failure?: { cause: unknown }) {
    super(outcomes.flatMap(result => result.status === 'fulfilled' ? [] : [result.reason]),
      'QR test cleanup failed', failure);
  }
}

// Use fixed resource labels only. A timeout ends our wait, not the underlying operation.
async function closeStep({ name, timeoutMs, close }: QrCleanupStep): Promise<Outcome> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    return { name, status: 'rejected', reason: new RangeError(`Invalid cleanup timeout for ${name}`) };
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<Outcome>(resolve => {
      timer = setTimeout(() => resolve({
        name, status: 'timeout', reason: new Error(`${name} timed out after ${timeoutMs} ms`),
      }), timeoutMs);
    });
    // race keeps its rejection handler attached even if the deadline wins.
    const completion = Promise.resolve(close()).then((): Outcome => ({ name, status: 'fulfilled' }));
    return await Promise.race([completion, deadline]);
  } catch (reason) {
    return { name, status: 'rejected', reason };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Stages run in order. Only independent operations belong in the same stage.
// Pass { cause } only for an observed body failure, including a thrown undefined.
export async function finishQrTest(
  stages: readonly (readonly QrCleanupStep[])[],
  failure?: { cause: unknown },
): Promise<readonly Outcome[]> {
  const outcomes: Outcome[] = [];
  const started = new Set<QrCleanupStep['close']>();
  for (const stage of stages) {
    const results = await Promise.all(stage.map(step => {
      if (started.has(step.close)) {
        return {
          name: step.name, status: 'rejected' as const,
          reason: new Error(`Duplicate cleanup callback for ${step.name}`),
        };
      }
      started.add(step.close);
      return closeStep(step);
    }));
    outcomes.push(...results);
  }
  if (outcomes.some(result => result.status !== 'fulfilled')) throw new QrCleanupError(outcomes, failure);
  if (failure) throw failure.cause;
  return outcomes;
}
