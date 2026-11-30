# condor-api

Backend API for Condor — caddie matching for private clubs. TypeScript + Express, deployed to GCP Cloud Run.

## Requirements

- Node 22 (see `.nvmrc`)
- Docker (local Postgres via Docker Compose, and container builds)

## Getting started

```bash
npm install
cp .env.example .env   # optional; every var has a default outside production
npm run db:up          # start local Postgres (docker compose up -d --wait)
npm run db:migrate     # apply migrations
npm run dev            # http://localhost:8080/healthz
npm test               # needs Postgres running (db:up)
```

## Database

PostgreSQL via [Drizzle ORM](https://orm.drizzle.team). Locally it runs in Docker Compose (`docker-compose.yml`, Postgres 17 to match Cloud SQL) on `localhost:5432`, user/password/db `condor`. Set `POSTGRES_PORT` if 5432 is taken, and point `DATABASE_URL` at it.

```bash
npm run db:up          # start Postgres and wait until healthy
npm run db:migrate     # apply pending migrations to $DATABASE_URL
npm run db:down        # stop (data kept); `docker compose down -v` wipes it
```

### Migrations

Migrations live in `migrations/` and are applied in order by `npm run db:migrate` (Drizzle's migrator; applied ones are tracked in `drizzle.__drizzle_migrations`). In the container image, run `node dist/db/migrate.js`.

- **Schema change:** edit tables in `src/db/schema/` (export them from `src/db/schema/index.ts`), then `npm run db:generate -- --name=<what_changed>` to write the SQL. Review and commit the generated `.sql` and `migrations/meta/` files.
- **Hand-written SQL** (extensions, exclusion constraints, anything Drizzle can't express): `npm run db:custom -- --name=<what_it_does>` creates an empty `.sql` file registered in the journal; write the SQL in it. Separate statements with `--> statement-breakpoint`.

`0000_extensions.sql` enables `btree_gist` (for the booking exclusion constraint) and `pgcrypto` (UUID defaults).

### Schema

| Table                     | Notes                                                                                                                                           |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`                   | One per Firebase account (`firebase_uid` unique). Email/phone live here.                                                                        |
| `golfers`                 | Profile, one per user. `home_club_id` → `clubs` (set null on delete).                                                                           |
| `golfer_favorite_caddies` | Golfer ↔ caddie favorites (the design doc's `favorite_caddie_ids`).                                                                             |
| `caddies`                 | Profile, one per user. `status`: `active` \| `inactive` \| `suspended`.                                                                         |
| `clubs`                   | One per club login (`user_id` unique, restrict on delete) + booking rules.                                                                      |
| `club_memberships`        | Golfer ↔ club. `role`: `member` \| `guest`; `status`: `pending` \| `active` \| `revoked`.                                                       |
| `caddie_affiliations`     | Caddie ↔ club roster. `status`: `pending` \| `approved` \| `removed`; `level`, `suggested_rate_cents`, `loops_completed`.                       |
| `availabilities`          | Caddie's window at one club: `start_at`/`end_at` (`end_at > start_at`), optional `recurrence_rule` (RRULE, expanded by the API).                |
| `bookings`                | One single-bag loop: club, golfer, caddie, `tee_time`, `ends_at`, `players` (1–4), `status` (default `requested`), rate snapshot, `expires_at`. |
| `reviews`                 | Rating 1–5 per booking, one per `author` (`golfer` \| `caddie`).                                                                                |

A user can hold several profiles (e.g. golfer and caddie). Memberships and affiliations are unique per (profile, club) and reference golfers, caddies and clubs with `ON DELETE RESTRICT`: profiles with history are retired via `status`, not deleted. A caddie is bookable at a club only when the affiliation is `approved` and `caddies.status` is `active`. **Availability** is per caddie per club and also `ON DELETE RESTRICT`; windows may overlap (even across clubs). A recurring window stores its first occurrence in `start_at`/`end_at` plus an RRULE body (no `DTSTART`; `start_at` is it), which the API expands in the club's timezone; only approved affiliations may set availability (service layer). Every table has a UUID `id` and `created_at`/`updated_at` (timestamptz). Columns are snake_case in SQL and camelCase in TypeScript. **No double-booking:** the exclusion constraint `bookings_no_caddie_overlap` (hand-written in `migrations/0004_bookings_no_caddie_overlap.sql`, not in the Drizzle schema) stops a caddie holding two overlapping `[tee_time, ends_at)` windows, at any club, while either is `requested`, `confirmed` or `checked_in`. It holds under concurrency; the violation is SQLSTATE `23P01`, which the error handler returns as HTTP 409 `caddie_unavailable`. The API sets `ends_at` to `tee_time` + the club's `default_round_minutes` + travel buffer when the booking is made. Bookings and reviews also reference their parents with `ON DELETE RESTRICT`; reviews are immutable, so they have only `created_at`. Validation Postgres can't express (email, E.164 phone, US ZIP, IANA timezone, http(s) URLs) is in `src/db/zod.ts`; use `.omit(serverOwned)` / `.pick()` when building request bodies.

### Tests

`npm test` runs against the real Postgres. `createTestDatabase()` in `test/helpers/db.ts` creates a throwaway, fully migrated database (`condor_test_<random>`) per test file and drops it in `destroy()`. It uses `TEST_DATABASE_URL`, else `DATABASE_URL`, else the local Compose default. A global setup fails fast with a hint if Postgres isn't up.

## API conventions

- **Validation:** `validate({ body, query, params })` (`src/middleware/validate.ts`) parses each part with Zod, replaces it with the parsed value, and types `req` for the next handler. Query values are strings, so use `z.coerce` / `z.stringbool()` in query schemas. Build bodies from `src/db/zod.ts` with `.omit(serverOwned)` / `.pick()`.
- **Errors:** every error response is `{ "error": { "code", "message", "details"? } }`. Throw `BadRequestError` (400), `UnauthorizedError` (401), `ForbiddenError` (403), `NotFoundError` (404), `ConflictError` (409), or `AppError(status, code, message)` from `src/http/errors.ts`; pass `{ code }` for a specific code such as `caddie_unavailable`. Validation failures are 400 `validation_failed` with `details: [{ source, field, message, code }]`, one per invalid field. Malformed JSON is 400 `invalid_json`. Anything else is a 500 `internal_error`; the real error and stack are logged, never sent. Express 5 forwards rejected promises, so async handlers can just throw.
- **Logging:** pino JSON lines on stdout in Cloud Logging's format (`severity`, `message`, `time`); level from `LOG_LEVEL`. Each request gets an ID (the caller's `X-Request-Id` if it is safe, else Cloud Run's trace ID, else a UUID), echoed as `X-Request-Id` and bound to `req.log` as `requestId`. One access line per request (WARNING for 4xx, ERROR with `err` for 5xx). Only method, URL and status are logged, never headers. `/healthz` isn't logged. For readable local logs: `npm run dev | npx pino-pretty`.
- **Pagination:** `?limit=&offset=` via `pageQuery` (limit 1–100, default 20; offset ≤ 10 000) in `src/http/pagination.ts`. Query `fetchLimit(q)` rows (one extra) ordered by a unique key, then `toPage(rows, q)` returns `{ items, page: { limit, offset, nextOffset } }`; `nextOffset` is `null` on the last page.

## Scripts

| Script                | What it does                                |
| --------------------- | ------------------------------------------- |
| `npm run dev`         | Run `src/server.ts` with reload (tsx watch) |
| `npm test`            | Vitest + Supertest                          |
| `npm run lint`        | ESLint, Prettier check, and `tsc --noEmit`  |
| `npm run build`       | Compile `src/` to `dist/`                   |
| `npm start`           | Run the compiled server                     |
| `npm run format`      | Format everything with Prettier             |
| `npm run db:up`       | Start local Postgres (Docker Compose)       |
| `npm run db:down`     | Stop local Postgres                         |
| `npm run db:migrate`  | Apply migrations to `DATABASE_URL`          |
| `npm run db:generate` | Generate a migration from the schema        |
| `npm run db:custom`   | Create an empty hand-written migration      |
| `npm run db:studio`   | Open Drizzle Studio                         |

## Configuration

Environment variables are parsed with Zod in `src/config/env.ts`. The process exits at startup if any are invalid.

| Var            | Default                                          | Notes                                                              |
| -------------- | ------------------------------------------------ | ------------------------------------------------------------------ |
| `NODE_ENV`     | `development`                                    | `development` \| `test` \| `production`                            |
| `PORT`         | `8080`                                           | Cloud Run sets this                                                |
| `LOG_LEVEL`    | `info`                                           | `debug` \| `info` \| `warn` \| `error`                             |
| `DATABASE_URL` | `postgres://condor:condor@localhost:5432/condor` | Required in `production`; must be `postgres://` or `postgresql://` |

## Layout

```
src/
  app.ts          # Express app factory (used by server and tests)
  server.ts       # Entry point: env, listen, graceful shutdown
  config/         # Env parsing
  routes/         # HTTP routers
  services/       # Business logic
  middleware/     # Express middleware (errors, auth later)
  db/
    client.ts     # createDb(): Drizzle + node-postgres pool
    migrate.ts    # runMigrations() + `npm run db:migrate` entry point
    schema/       # Drizzle table definitions (one file per area) + relations
    zod.ts        # Zod schemas derived from the tables (drizzle-zod) for routes
migrations/       # SQL migrations (generated + hand-written) and drizzle-kit metadata
drizzle.config.ts # drizzle-kit config
test/             # Vitest + Supertest (helpers/db.ts: throwaway test DBs)
```

## Docker

```bash
docker build -t condor-api .
docker run --rm -p 8080:8080 condor-api
curl localhost:8080/healthz
```
