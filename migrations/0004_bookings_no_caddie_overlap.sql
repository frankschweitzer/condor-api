-- Hand-written migration (created with `npm run db:custom -- --name=bookings_no_caddie_overlap`).
-- drizzle-kit can't generate exclusion constraints, so this one isn't in the
-- Drizzle schema; see the comment on `bookings` in src/db/schema/bookings.ts.
--
-- No double-booking: a caddie can't hold two bookings whose windows overlap,
-- at any club, while either is requested, confirmed or checked_in. Declined,
-- cancelled, completed and no_show bookings don't block. The window is
-- [tee_time, ends_at): half-open, so a loop may start exactly when the
-- previous one ends. ends_at already includes the travel buffer (set by the API).
--
-- Postgres enforces this under concurrency: a second overlapping insert waits
-- for the first transaction and fails with SQLSTATE 23P01 (exclusion_violation)
-- naming bookings_no_caddie_overlap. The API maps that to HTTP 409.
-- Needs btree_gist (0000_extensions.sql) for `caddie_id WITH =` in a GiST index.
-- The status list must match caddieHoldingStatuses in src/db/schema/bookings.ts.
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_no_caddie_overlap" EXCLUDE USING gist (
	"caddie_id" WITH =,
	tstzrange("tee_time", "ends_at", '[)') WITH &&
) WHERE ("status" IN ('requested', 'confirmed', 'checked_in'));
