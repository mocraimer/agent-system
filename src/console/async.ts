/** The two shapes of concurrency the console's reads need. */

export interface Shared<T> {
  /** The result of a run that starts after this call. */
  (): Promise<T>;
  /** The run under way or waiting to start, if any. */
  pending(): Promise<T> | undefined;
}

/**
 * One run at a time, shared by its callers. A call joins only a run that has not
 * started: the one under way may already have passed what the caller just wrote,
 * so callers that arrive during it share the one that follows.
 */
export function shared<T>(run: () => Promise<T>): Shared<T> {
  let running: Promise<T> | undefined;
  let next: Promise<T> | undefined;
  const call = (): Promise<T> => {
    next ??= (running ?? Promise.resolve()).then(noop, noop).then(() => {
      running = next;
      next = undefined;
      return run().finally(() => { running = undefined; });
    });
    return next;
  };
  return Object.assign(call, { pending: () => running ?? next });
}

const noop = (): void => undefined;

/** `fn` over every item, at most `limit` at once, results in the items' order. The first failure stops the rest from starting. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i] as T);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
