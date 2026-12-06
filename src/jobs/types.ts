/** A recurring in-process job — the runner in `jobs/index.ts` triggers it; logic lives in services. */
export interface ScheduledJob {
  /** Short identifier used in log lines. */
  name: string;
  /** Delay between runs, in milliseconds. */
  intervalMs: number;
  /** One run of the job. May throw — the runner catches and logs it. */
  run(): Promise<void>;
}
