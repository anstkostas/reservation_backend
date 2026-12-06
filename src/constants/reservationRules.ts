// Business rules for reservations — enforced in the service layer.
// Documented in CLAUDE.md under Project-Specific Conventions.
export const RESERVATION_BOOKING_WINDOW_MONTHS = 2;

// A customer cannot have two active reservations within this many hours of each other.
// Accounts for travel time and a reasonable dining duration.
export const RESERVATION_BUFFER_HOURS = 4;

// Owner's window (after scheduledAt) to record completed / no-show — after it the system
// completes the booking automatically ("assume they came"; no-show is never automatic).
export const RESERVATION_RESOLVE_GRACE_HOURS = 24;
