import { reservationService } from "@/services/reservationService.js";
import type { ScheduledJob } from "./types.js";

const RESOLVE_STALE_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Auto-completes active reservations whose owner resolve window has closed.
 * Thin trigger only — the rule lives in reservationService.autoResolveStaleReservations.
 */
export const resolveStaleReservationsJob: ScheduledJob = {
  name: "resolveStaleReservations",
  intervalMs: RESOLVE_STALE_INTERVAL_MS,
  run: async () => {
    const count = await reservationService.autoResolveStaleReservations();
    if (count > 0) {
      console.log(`[LOG] jobs.resolveStaleReservations: Auto-completed ${count} reservation(s)`);
    }
  },
};
