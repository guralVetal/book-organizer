/** Простий обмежувач паралельності (семафор). */
export function createLimiter(concurrency: number) {
  let active = 0;
  const queue: Array<() => void> = [];

  const next = () => {
    if (active >= concurrency) return;

    const run = queue.shift();

    if (run) {
      active++;
      run();
    }
  };

  return function limit<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      queue.push(() => {
        task()
          .then(resolve, reject)
          .finally(() => {
            active--;
            next();
          });
      });
      next();
    });
  };
}

export type Limiter = ReturnType<typeof createLimiter>;

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Обмежує частоту викликів: не частіше ніж раз на minIntervalMs. */
export function createRateLimiter(minIntervalMs: number) {
  let chain: Promise<void> = Promise.resolve();
  let last = 0;

  return function wait(): Promise<void> {
    const result = chain.then(async () => {
      const delay = last + minIntervalMs - Date.now();

      if (delay > 0) await sleep(delay);

      last = Date.now();
    });

    chain = result.catch(() => undefined);
    return result;
  };
}
