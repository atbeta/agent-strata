/**
 * One run at a time. An ask while one is out queues exactly one more run after
 * it (`again: true`) or is dropped (`again: false`).
 */
export function singleFlight(run: () => Promise<unknown>, opts: { again: boolean }): () => Promise<void> {
  let running: Promise<void> | undefined;
  let queued = false;

  const start = (): Promise<void> => {
    let outcome: Promise<unknown>;
    try {
      outcome = run();
    } catch (err) {
      outcome = Promise.reject(err);
    }
    const active = Promise.resolve(outcome).then(
      () => undefined,
      () => undefined,
    );
    running = active;
    void active.then(() => {
      if (running !== active) return;
      running = undefined;
      if (!queued) return;
      queued = false;
      void start();
    });
    return active;
  };

  return () => {
    if (running) {
      if (opts.again) queued = true;
      return running;
    }
    return start();
  };
}
