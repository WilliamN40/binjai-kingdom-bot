/**
 * Scheduling helpers for the sandbox runner, kept apart from it so they can be tested.
 *
 * - Lanes: each group has queues ("lanes") its requests wait in. A lane lets a fixed number of
 *   requests run at once and starts the rest in arrival order as slots free up.
 * - Shared measuring: measuring a big workspace (du over tens of thousands of files) is the
 *   runner's most expensive routine job. One measurement per workspace is shared by every
 *   request that asks within a short time, and concurrent askers wait for the same one.
 */

/** Queues keyed by name, each running at most `slots` tasks at a time. */
export function createLanes() {
  const lanes = new Map();

  /**
   * Run `task` in lane `key` when one of its `slots` is free. `onStart` is called the moment the
   * task actually starts (after any wait), so callers can tell waiting apart from running.
   */
  function enqueue(key, slots, task, onStart) {
    let lane = lanes.get(key);
    if (!lane) {
      lane = { running: 0, waiting: [] };
      lanes.set(key, lane);
    }
    const limit = Math.max(1, Math.floor(slots) || 1);
    return new Promise((resolve, reject) => {
      const start = () => {
        lane.running += 1;
        try {
          onStart?.();
        } catch {
          // a failing notification must not lose the task
        }
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            lane.running -= 1;
            const next = lane.waiting.shift();
            if (next) next();
            else if (lane.running === 0 && lanes.get(key) === lane) lanes.delete(key);
          });
      };
      if (lane.running < limit) start();
      else lane.waiting.push(start);
    });
  }

  /** Running and waiting counts for a lane (for tests and status). */
  function stats(key) {
    const lane = lanes.get(key);
    return { running: lane?.running ?? 0, waiting: lane?.waiting.length ?? 0 };
  }

  return { enqueue, stats };
}

/**
 * Wrap `measureNow(work, uid) -> Promise<value>` so that a result younger than `maxAgeMs` is
 * reused and concurrent calls for the same workspace share one measurement in flight.
 */
export function createMeasureCache(measureNow, defaultMaxAgeMs) {
  const entries = new Map();
  return function measure(work, uid, maxAgeMs = defaultMaxAgeMs) {
    const key = `${work}\u0000${uid ?? ''}`;
    const entry = entries.get(key);
    if (entry?.pending) return entry.pending;
    if (entry && entry.value !== undefined && Date.now() - entry.at < maxAgeMs) return Promise.resolve(entry.value);
    const pending = Promise.resolve()
      .then(() => measureNow(work, uid))
      .then(
        (value) => {
          entries.set(key, { at: Date.now(), value });
          return value;
        },
        (error) => {
          entries.delete(key);
          throw error;
        },
      );
    entries.set(key, { ...entry, pending });
    return pending;
  };
}
