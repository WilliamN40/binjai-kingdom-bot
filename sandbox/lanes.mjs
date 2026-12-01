/**
 * Scheduling helpers for the sandbox runner, kept apart from it so they can be tested.
 *
 * - Lanes: each group has queues ("lanes") its requests wait in. A lane lets a fixed number of
 *   requests run at once and starts the rest in arrival order as slots free up.
 * - Shared measuring: measuring a big workspace (du over tens of thousands of files) is the
 *   runner's most expensive routine job. One measurement per workspace is shared by every
 *   request that asks within a short time, and concurrent askers wait for the same one.
 */

/**
 * Queues keyed by name, each running at most `slots` tasks at a time, with two classes of work:
 * "interactive" (someone is waiting for the answer) and "background" (background jobs,
 * scheduled tasks and scripts). The rules follow Kubernetes' API Priority and Fairness, adapted
 * to commands that run for minutes and cannot be paused once started:
 *
 * - Background holds at most slots - 1 seats, so a seat is always there for interactive work
 *   (no long background command can keep a person waiting for minutes).
 * - Interactive may use every seat, except that it leaves the last free one when background is
 *   waiting with nothing running, so background always gets at least one seat (no starvation).
 * - Waiting interactive work starts before waiting background work.
 * - Within a class, waiting work is taken round robin across "flows" (one flow per run), so one
 *   run issuing many commands cannot crowd out the others; a flow's own commands stay in order.
 *
 * A lane of one seat has nothing to reserve and simply runs in arrival order.
 */
export function createLanes() {
  const lanes = new Map();
  let anonymous = 0;

  const newLane = (slots) => ({
    slots,
    running: { interactive: 0, background: 0 },
    // class -> Map(flow -> [start functions]); Map order is the round-robin order
    waiting: { interactive: new Map(), background: new Map() },
    arrival: [], // one-seat lanes: everything in arrival order
  });
  const total = (lane) => lane.running.interactive + lane.running.background;
  const waitingIn = (lane, cls) => {
    let n = 0;
    for (const queue of lane.waiting[cls].values()) n += queue.length;
    return n;
  };

  function mayStart(lane, cls) {
    const free = lane.slots - total(lane);
    if (free <= 0) return false;
    if (cls === 'background') return lane.running.background < lane.slots - 1;
    const backgroundStarved = waitingIn(lane, 'background') > 0 && lane.running.background === 0;
    return !(backgroundStarved && free === 1);
  }

  /** Take the next start function of a class, round robin across its flows. */
  function takeNext(lane, cls) {
    const flows = lane.waiting[cls];
    const [flow, queue] = flows.entries().next().value;
    const start = queue.shift();
    flows.delete(flow);
    if (queue.length) flows.set(flow, queue); // to the back of the line
    return start;
  }

  function dispatch(key, lane) {
    if (lane.slots < 2) {
      while (lane.arrival.length && total(lane) < lane.slots) lane.arrival.shift()();
    } else {
      for (;;) {
        const cls = ['interactive', 'background'].find((c) => waitingIn(lane, c) > 0 && mayStart(lane, c));
        if (!cls) break;
        takeNext(lane, cls)();
      }
    }
    const idle = total(lane) === 0 && !lane.arrival.length && !waitingIn(lane, 'interactive') && !waitingIn(lane, 'background');
    if (idle && lanes.get(key) === lane) lanes.delete(key);
  }

  /**
   * Run `task` in lane `key` once the rules above give it a seat. `options`: slots (seats in the
   * lane), cls ("interactive", the default, or "background") and flow (who the work belongs to;
   * work without one is its own flow). `onStart` is called the moment the task actually starts,
   * so callers can tell waiting apart from running.
   */
  function enqueue(key, options, task, onStart) {
    const slots = Math.max(1, Math.floor(options?.slots) || 1);
    const cls = options?.cls === 'background' ? 'background' : 'interactive';
    const flow = options?.flow ? String(options.flow) : `\u0000${++anonymous}`;
    let lane = lanes.get(key);
    if (!lane) {
      lane = newLane(slots);
      lanes.set(key, lane);
    }
    lane.slots = slots;
    return new Promise((resolve, reject) => {
      const start = () => {
        lane.running[cls] += 1;
        try {
          onStart?.();
        } catch {
          // a failing notification must not lose the task
        }
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            lane.running[cls] -= 1;
            dispatch(key, lane);
          });
      };
      if (lane.slots < 2) {
        lane.arrival.push(start);
      } else {
        const flows = lane.waiting[cls];
        if (!flows.has(flow)) flows.set(flow, []);
        flows.get(flow).push(start);
      }
      dispatch(key, lane);
    });
  }

  /** Running and waiting counts for a lane, in total and per class (for tests and status). */
  function stats(key) {
    const lane = lanes.get(key);
    if (!lane) return { running: 0, waiting: 0, interactive: { running: 0, waiting: 0 }, background: { running: 0, waiting: 0 } };
    const waiting = { interactive: waitingIn(lane, 'interactive'), background: waitingIn(lane, 'background') };
    return {
      running: total(lane),
      waiting: waiting.interactive + waiting.background + lane.arrival.length,
      interactive: { running: lane.running.interactive, waiting: waiting.interactive },
      background: { running: lane.running.background, waiting: waiting.background },
    };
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
