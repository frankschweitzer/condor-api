-- Hand-written migration (created with `npm run db:custom -- --name=extensions`).
-- Both extensions are supported on Cloud SQL for PostgreSQL.

-- btree_gist: lets GiST exclusion constraints mix equality (caddie_id WITH =)
-- with range overlap (tstzrange WITH &&). Needed for the booking
-- double-booking constraint in BE-7.
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
-- pgcrypto: gen_random_uuid() and friends. gen_random_uuid() is also core
-- since PG 13; enabling pgcrypto keeps UUID defaults working regardless.
CREATE EXTENSION IF NOT EXISTS pgcrypto;
