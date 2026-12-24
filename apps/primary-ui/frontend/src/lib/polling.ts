/**
 * Calls `poll` until the returned function is called, each time `everyMs` after the last call has
 * settled. On an interval the requests to a slow node would pile up, and its answers could arrive
 * out of order. The first call waits `everyMs` too, unless it is `immediate`.
 *
 * A call that rejects is skipped, and a hidden tab makes none, as with React Query's intervals.
 * Stopping aborts `signal`, which cancels a request that was made with it.
 */
export function startPolling(
  poll: (signal: AbortSignal) => Promise<void>,
  everyMs: number,
  { immediate = false } = {},
): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  let timer = setTimeout(run, immediate ? 0 : everyMs);

  async function run() {
    try {
      if (document.visibilityState !== "hidden") await poll(signal);
    } catch {
      // The next call may get through.
    }
    if (!signal.aborted) timer = setTimeout(run, everyMs);
  }

  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}

/**
 * For a view that overlapping requests fill in, such as a poll and the reply to an action. A slow
 * node can answer them out of order, so `setFrom` drops an answer when a later request has been
 * answered by then, or the view has been `set` since.
 *
 * `overrideFrom` is for a request that changes what the others are answered, such as one that opens
 * a session. Those made while it was out may still have reached the node before it, so its answer
 * replaces theirs and drops the ones that are still due. Only a `set` since drops it.
 *
 * A failure is thrown however late it comes, so that it can be reported. The function that `set`
 * returns tells whether the view has not been `set` since, not even for the same session again:
 * only then may a failure close it.
 */
export function inRequestOrder<T>(show: (value: T) => void) {
  let asked = 0;
  let shown = 0;
  let lastSet = 0;
  return {
    set(value: T) {
      const turn = ++asked;
      shown = turn;
      lastSet = turn;
      show(value);
      return () => turn === lastSet;
    },
    async setFrom(request: Promise<T>) {
      const turn = ++asked;
      const value = await request;
      if (turn < shown) return;
      shown = turn;
      show(value);
    },
    async overrideFrom(request: Promise<T>) {
      const turn = ++asked;
      const value = await request;
      if (turn < lastSet) return;
      shown = ++asked;
      show(value);
    },
  };
}
