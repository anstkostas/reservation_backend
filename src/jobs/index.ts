// In-process scheduler (setInterval). server.ts only calls startJobs() / stopJobs(), so swapping
// this for pg-boss later (with the first side-effecting job) stays contained in this folder.
import { resolveStaleReservationsJob } from "./resolveStaleReservationsJob.js";
import type { ScheduledJob } from "./types.js";

export type { ScheduledJob } from "./types.js";

const REGISTERED_JOBS: ScheduledJob[] = [resolveStaleReservationsJob];

const timers: NodeJS.Timeout[] = [];
let started = false;

/**
 * Wraps a job so one run never overlaps the previous one and never throws.
 *
 * @param {ScheduledJob} job - The job to wrap
 * @returns {() => Promise<void>} A run function that skips while a previous run is pending and logs failures
 */
function createGuardedRun(job: ScheduledJob): () => Promise<void> {
  let running = false;
  return async () => {
    // a slow run (e.g. DB hiccup) must not stack up concurrent runs of the same job
    if (running) return;
    running = true;
    try {
      await job.run();
    } catch (err) {
      console.error(`[LOG] jobs.${job.name}: Run failed —`, err instanceof Error ? err.stack : err);
    } finally {
      running = false;
    }
  };
}

/**
 * Starts every job: runs it once immediately, then every `intervalMs`.
 * Calling it again while started is a no-op (no duplicate timers).
 *
 * @param {ScheduledJob[]} [jobs=REGISTERED_JOBS] - Jobs to start (injectable for tests)
 * @returns {void}
 */
export function startJobs(jobs: ScheduledJob[] = REGISTERED_JOBS): void {
  if (started) return;
  started = true;

  for (const job of jobs) {
    const guardedRun = createGuardedRun(job);
    // fire-and-forget on purpose: startup must not wait on the first run, and guardedRun never rejects
    void guardedRun();
    timers.push(setInterval(() => void guardedRun(), job.intervalMs));
  }
}

/**
 * Stops all job timers. A run already in progress finishes on its own.
 *
 * @returns {void}
 */
export function stopJobs(): void {
  for (const timer of timers) clearInterval(timer);
  timers.length = 0;
  started = false;
}
