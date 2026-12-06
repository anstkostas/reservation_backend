/**
 * Unit tests for the in-process job runner (src/jobs/index.ts).
 * Type: unit (fake timers; fake ScheduledJob injected; the registered job module is mocked so no
 *       service / Prisma code loads).
 * Covers: startJobs — runs once immediately then every intervalMs; a throwing run is logged and the
 *           next tick still runs; a tick is skipped while the previous run is pending; a second
 *           startJobs call adds no duplicate runs;
 *         stopJobs — no further runs after stopping.
 * Oracle: plan auto-resolve-stale-reservations.md §1.5 (D5/D6).
 * Not yet covered: resolveStaleReservationsJob.run itself (thin trigger over the service).
 */
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { startJobs, stopJobs, type ScheduledJob } from "@/jobs/index.js";

// vi.mock uses RELATIVE paths — keeps reservationService (and Prisma) out of this unit test.
vi.mock("../../jobs/resolveStaleReservationsJob.js", () => ({
  resolveStaleReservationsJob: { name: "mocked", intervalMs: 1000, run: vi.fn() },
}));

const INTERVAL_MS = 1000;

function makeJob(run: () => Promise<void>): ScheduledJob {
  return { name: "testJob", intervalMs: INTERVAL_MS, run: vi.fn(run) };
}

describe("jobs runner", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    stopJobs();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("runs a job once immediately, then again after intervalMs", async () => {
    const job = makeJob(async () => {});

    startJobs([job]);
    await vi.advanceTimersByTimeAsync(0);
    expect(job.run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(job.run).toHaveBeenCalledTimes(2);
  });

  it("logs a failing run and still runs the next tick", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const job = makeJob(async () => {
      throw new Error("boom");
    });

    startJobs([job]);
    await vi.advanceTimersByTimeAsync(0);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain("[LOG] jobs.testJob");

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(job.run).toHaveBeenCalledTimes(2);
  });

  it("skips a tick while the previous run is still pending", async () => {
    let finishRun: () => void = () => {};
    const job = makeJob(
      () =>
        new Promise<void>((resolve) => {
          finishRun = resolve;
        })
    );

    startJobs([job]);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    // first run still pending → the interval tick was skipped
    expect(job.run).toHaveBeenCalledTimes(1);

    finishRun();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(job.run).toHaveBeenCalledTimes(2);
  });

  it("stops running after stopJobs", async () => {
    const job = makeJob(async () => {});

    startJobs([job]);
    await vi.advanceTimersByTimeAsync(0);
    stopJobs();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);

    expect(job.run).toHaveBeenCalledTimes(1);
  });

  it("ignores a second startJobs call — no duplicate runs", async () => {
    const job = makeJob(async () => {});

    startJobs([job]);
    startJobs([job]);
    await vi.advanceTimersByTimeAsync(0);
    expect(job.run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(job.run).toHaveBeenCalledTimes(2);
  });
});
