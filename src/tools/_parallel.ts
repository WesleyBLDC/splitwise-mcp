/**
 * Await independent work together, then hand back the values in argument
 * order, or throw the FIRST failure in argument order. `Promise.all` would
 * throw whichever rejection lands first in time, so which error the caller
 * sees (a bad category vs. a bad receipt) would depend on network timing.
 * Every input is settled before returning, so no rejection goes unhandled.
 */
export async function allInOrder<const T extends readonly unknown[]>(
  work: T,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const settled = await Promise.allSettled(work);
  for (const outcome of settled) {
    if (outcome.status === 'rejected') throw outcome.reason;
  }
  return settled.map((outcome) => (outcome as PromiseFulfilledResult<unknown>).value) as {
    -readonly [K in keyof T]: Awaited<T[K]>;
  };
}
