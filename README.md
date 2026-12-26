# condor-api

Backend API for Condor — caddie matching for private clubs. TypeScript + Express, deployed to GCP Cloud Run.

## Requirements

- Node 22 (see `.nvmrc`)
- Docker (local Postgres and the Firebase Auth emulator via Docker Compose, and container builds)

## Getting started

```bash
npm install
cp .env.example .env   # optional; every var has a default outside production
npm run db:up          # start local Postgres + Auth emulator (docker compose up -d --wait)
npm run db:migrate     # apply migrations
npm run dev            # http://localhost:8080/healthz
npm test               # needs Postgres running (db:up); emulator tests run when FIREBASE_AUTH_EMULATOR_HOST is set
```

## Database

PostgreSQL via [Drizzle ORM](https://orm.drizzle.team). Locally it runs in Docker Compose (`docker-compose.yml`, Postgres 17 to match Cloud SQL) on `localhost:5432`, user/password/db `condor`. Set `POSTGRES_PORT` if 5432 is taken, and point `DATABASE_URL` at it.

```bash
npm run db:up          # start Postgres (and the Auth emulator) and wait until healthy
npm run db:migrate     # apply pending migrations to $DATABASE_URL
npm run db:down        # stop (data kept); `docker compose down -v` wipes it (and the emulator's accounts)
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
- **OpenAPI (BE-25):** the OpenAPI 3.1 spec is generated from the Zod schemas with `@asteasolutions/zod-to-openapi`. `src/openapi/paths.ts` lists every route with the same request schemas its `validate()` uses (imported, never copied); `src/openapi/schemas.ts` holds the response schemas, each pinned to its service's view type at compile time. A new or changed route needs an entry there and `npm run openapi`; `test/openapi.test.ts` fails if the spec and the mounted routes disagree, and CI fails if `openapi/openapi.json` is stale. Served at `GET /openapi.json` (always) and as a Scalar reference at `/docs` (not when `NODE_ENV=production`).
- **Pagination:** `?limit=&offset=` via `pageQuery` (limit 1–100, default 20; offset ≤ 10 000) in `src/http/pagination.ts`. Query `fetchLimit(q)` rows (one extra) ordered by a unique key, then `toPage(rows, q)` returns `{ items, page: { limit, offset, nextOffset } }`; `nextOffset` is `null` on the last page.

## Scripts

| Script                   | What it does                                |
| ------------------------ | ------------------------------------------- |
| `npm run dev`            | Run `src/server.ts` with reload (tsx watch) |
| `npm test`               | Vitest + Supertest                          |
| `npm run lint`           | ESLint, Prettier check, and `tsc --noEmit`  |
| `npm run build`          | Compile `src/` to `dist/`                   |
| `npm start`              | Run the compiled server                     |
| `npm run format`         | Format everything with Prettier             |
| `npm run db:up`          | Start Postgres + Auth emulator (Compose)    |
| `npm run db:down`        | Stop Postgres + Auth emulator               |
| `npm run db:migrate`     | Apply migrations to `DATABASE_URL`          |
| `npm run db:generate`    | Generate a migration from the schema        |
| `npm run db:custom`      | Create an empty hand-written migration      |
| `npm run db:studio`      | Open Drizzle Studio                         |
| `npm run create-club`    | Onboard a club and its login (see below)    |
| `npm run grant-operator` | Grant/revoke the operator custom claim      |
| `npm run seed:dev`       | Fill dev with test data (see below)         |
| `npm run openapi`        | Regenerate `openapi/openapi.json`           |
| `npm run openapi:check`  | Fail if `openapi/openapi.json` is stale     |
| `npm run openapi:client` | Generate client types and typecheck a usage |

## CI

GitHub Actions (`.github/workflows/ci.yml`) runs on every pull request and every push to `main`:

- **Lint, test, build:** Node from `.nvmrc`, `npm ci`, `npm run lint`, `npm run openapi:check`, `npm run openapi:client`, `npm run db:migrate`, `npm test`, `npm run build`, against a Postgres 17 service container matching `docker-compose.yml`.
- **Terraform fmt + validate:** `terraform fmt -check -recursive infra`, then `init -backend=false` and `validate` in `infra/bootstrap`, `infra/envs/dev` and `infra/envs/prod`. No GCP credentials are used.

Actions are pinned to commit SHAs, the token is read-only, and a newer push cancels the older run. Deploys (image to Artifact Registry, migrations, Cloud Run, Workload Identity Federation) are not set up yet; they wait on Cloud SQL, Cloud Run and Artifact Registry (INFRA-2/3/4). Requiring these checks before merge is a branch-protection setting in GitHub (Settings → Branches), not part of the repo.

## Configuration

Environment variables are parsed with Zod in `src/config/env.ts`. The process exits at startup if any are invalid.

| Var                           | Default                                             | Notes                                                                                                                                                                  |
| ----------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                    | `development`                                       | `development` \| `test` \| `production`                                                                                                                                |
| `PORT`                        | `8080`                                              | Cloud Run sets this                                                                                                                                                    |
| `LOG_LEVEL`                   | `info`                                              | `debug` \| `info` \| `warn` \| `error`                                                                                                                                 |
| `DATABASE_URL`                | `postgres://condor:condor@localhost:5432/condor`    | Required in `production`; must be `postgres://` or `postgresql://`                                                                                                     |
| `FIREBASE_PROJECT_ID`         | none                                                | Required except under `NODE_ENV=test`. Project whose ID tokens are accepted: `demo-condor` with the emulator, `condor-dev-0fa3` for dev                                |
| `FIREBASE_AUTH_EMULATOR_HOST` | none                                                | `host:port` of the Firebase Auth emulator, e.g. `127.0.0.1:9099`. Refused in `production`                                                                              |
| `PUSH_SENDER`                 | `log` for `demo-*` projects, else `fcm`             | How booking pushes go out: `fcm` (Firebase Cloud Messaging) or `log` (log only, nothing sent)                                                                          |
| `JOBS_ENQUEUER`               | `cloud-tasks` if `JOBS_QUEUE` is set, else `memory` | How booking expiry tasks are enqueued (BE-19): `cloud-tasks` (needs `JOBS_QUEUE` and `JOBS_OIDC_AUDIENCE`) or `memory` (logged only; the sweep still expires requests) |

## Auth (Firebase)

Clients sign in with Firebase Auth and send the Firebase **ID token** as `Authorization: Bearer <token>`. The API verifies it with `firebase-admin` (`src/middleware/auth.ts`, see [Protecting routes](#protecting-routes)). Firebase is set up by Terraform in `infra/` (see [infra/README.md](infra/README.md#firebase-auth)).

| Environment | Firebase project   | How the API gets credentials                                                       |
| ----------- | ------------------ | ---------------------------------------------------------------------------------- |
| Local       | `demo-condor`      | Auth emulator, no credentials (`FIREBASE_AUTH_EMULATOR_HOST`)                      |
| Local (dev) | `condor-dev-0fa3`  | Your own Application Default Credentials (`gcloud auth application-default login`) |
| Cloud Run   | `condor-<env>-...` | ADC from the Cloud Run service account (no key files)                              |

Never create or commit service-account key files. `verifyIdToken()` needs only the project ID: it checks the token signature against Google's public certificates. Credentials are needed only for admin calls (creating users, setting custom claims such as `role: operator`, e.g. `npm run create-club`).

### Protecting routes

```ts
import { authenticate, requireGolfer, requireOperator, profileOf } from './middleware/auth.js';
import { createFirebaseVerifier } from './auth/verifier.js';

const verifier = createFirebaseVerifier({
  projectId: env.FIREBASE_PROJECT_ID!,
  emulatorHost: env.FIREBASE_AUTH_EMULATOR_HOST,
});
router.use(authenticate({ verifier, db }));
router.post('/bookings', requireGolfer, (req, res) => {
  const golfer = profileOf(req, 'golfer'); // non-null after requireGolfer
});
router.post('/internal/clubs', requireOperator, handler);
```

- `authenticate()` returns **401** for a missing or malformed header (`token_missing` / `token_invalid`) and for an invalid or expired token (`token_invalid` / `token_expired`), in the usual `{ error: { code, message } }` format. A failure that is not the caller's fault (e.g. Google's keys can't be fetched) is a 500.
- On success it sets `req.auth`: `uid`, `claims` (all token claims), `user` (the `users` row), `golfer` / `caddie` / `club` (profile rows or `null`) and `roles`.
- **First request creates the `users` row** (from the token's uid, email and phone), so `req.auth.user` is never missing. A new account has no profiles and no roles until sign-up (BE-10) or club onboarding (BE-9) adds one.
- Guards return **403** (`forbidden`, `details.requiredRoles`): `requireGolfer`, `requireCaddie`, `requireClub` (a profile row exists), `requireOperator` (custom claim `role: 'operator'`), or `requireRole('golfer', 'caddie')` for any of several. A guard without `authenticate()` in front fails closed with 401.
- Tests pass a fake `TokenVerifier` and a fake `AuthAdmin` (admin calls: create/delete users, custom claims) instead of firebase-admin (`test/helpers/auth.ts`), so no test creates real Firebase users. `test/auth-emulator.test.ts` and `test/club-onboarding-emulator.test.ts` run against the emulator only when `FIREBASE_AUTH_EMULATOR_HOST` is set.

### Club onboarding (internal)

Clubs can't sign themselves up. A Condor operator creates each club and its single login in one step: the Firebase Auth account, the `users` row and the `clubs` row. Two ways in, one service (`src/services/clubs.ts`):

- `POST /internal/clubs` (operator only). Body: `email` (the club's login) plus the club fields `name`, `address`, `zipcode`, `timezone`, and optionally `logoUrl`, `caddieResponseWindowMinutes`, `defaultRoundMinutes`, `maxLoopsPerCaddiePerDay`. Returns **201** `{ club, login: { userId, firebaseUid, email }, passwordSetupLink }`.
- `npm run create-club -- --email ops@club.com --name "Pine Valley" --address "1 Main St" --zipcode 08021 --timezone America/New_York` (also `--logo-url`, `--response-window-minutes`, `--default-round-minutes`, `--max-loops-per-caddie-per-day`). Prints the same JSON.

The Firebase account has no password. Send the club the one-time `passwordSetupLink`; they set a password there and sign in with email + password. If the link is `null` (generation failed; the club was still created), send a reset from the Firebase console.

**All or nothing, safe to re-run.** The rows are written in one transaction and the Firebase account is created inside it, last: if Firebase refuses, nothing is written; if the commit fails afterwards, the Firebase account is deleted again. Club logins get uids starting with `club_`, so if the process dies mid-way, re-running with the same email adopts the leftover account and finishes. Errors: 409 `club_exists` (that email already has a club; `details.clubId`), 409 `email_in_use` (the email belongs to another, non-club Firebase account; it is never taken over), 400 `validation_failed`.

**Operators** are Firebase accounts with the custom claim `role: operator`, checked by `requireOperator`; a club login can never be one. The person signs in once (any method with an email), then:

```bash
npm run grant-operator -- alice@condor.example          # --revoke to remove
```

The claim reaches the API on their next ID token (sign in again or force a refresh). Both scripts print their target first and refuse to touch a real Firebase project (no `FIREBASE_AUTH_EMULATOR_HOST`) without `--yes`. Against a real project they need ADC with `roles/firebaseauth.admin` (see [Local against the real dev project](#local-against-the-real-dev-project)) and write to `DATABASE_URL`.

### Club profile and booking rules

Routes in `src/routes/clubs.ts`, all behind a Firebase ID token:

- `GET /clubs/me` (club login only): the caller's club row.
- `PATCH /clubs/me` (club login only): change any subset of `name`, `address`, `zipcode`, `timezone`, `logoUrl`, `caddieResponseWindowMinutes`, `defaultRoundMinutes`, `maxLoopsPerCaddiePerDay`, `firstTeeMinutes`, `lastTeeMinutes`, `teeIntervalMinutes`; returns the updated club. `logoUrl` and `maxLoopsPerCaddiePerDay` take `null` (no logo / no daily limit). Unknown keys (e.g. `userId`) and an empty body are a 400.
- `GET /clubs/:id` (any signed-in user): public info only (`id`, `name`, `address`, `zipcode`, `timezone`, `logoUrl`, `caddieResponseWindowMinutes`, `defaultRoundMinutes`, `firstTeeMinutes`, `lastTeeMinutes`, `teeIntervalMinutes`); 404 `club_not_found`.

Booking-rule bounds live in `clubRuleBounds` (`src/db/zod.ts`) and also apply to club onboarding: response window 5–2880 min, default round 60–480 min, max loops per caddie per day 1–4 or `null`, first and last tee 0–1439, tee interval 1–60 min.

**Tee times:** golfers can book `firstTeeMinutes` (default 480, 8:00 AM), then every `teeIntervalMinutes` (default 10) up to `lastTeeMinutes` (default 960, 4:00 PM), in minutes after local midnight by the club's wall clock, the same every day. The last tee need not land on the interval; the final slot is the last one at or before it. A last tee before the first, after merging a partial update with the stored values, is 422 `last_tee_before_first_tee`. The rules apply only when a booking is created (`src/services/tee-times.ts`): changing them never modifies, cancels or rechecks existing bookings.

### Golfer club memberships

A golfer can belong to several clubs, as `member` or `guest`. Clubs approve memberships: a new one is `pending`, the club sets it `active` or `revoked`. Only **active** members may search caddies or book at a club. Routes in `src/routes/memberships.ts`, all behind a Firebase ID token:

- `POST /clubs/:id/memberships` (golfer only): ask to join. Optional body `role` (`member` default, or `guest`) and `memberNumber`; anything else (e.g. `status`) is a 400. Returns **201** with the `pending` membership. 404 `club_not_found`; 409 `membership_exists` if the golfer already has one there, in any status (`details.membershipId`, `details.status`).
- `GET /golfers/me/memberships?status=&limit=&offset=` (golfer only): the caller's memberships, newest first, each with `club: { id, name, logoUrl }`.
- `GET /clubs/me/memberships?status=&limit=&offset=` (club login only): the club's memberships, newest first, each with `golfer: { id, name, handicap, photoUrl }`.
- `PATCH /clubs/me/memberships/:id` (club login only): any of `status` (`active` approves, `revoked` revokes), `role`, `memberNumber` (`null` clears it); at least one. Allowed status changes: pending → active, pending → revoked (decline), active → revoked, revoked → active (reinstate; the golfer can't re-apply). Setting the current status is a no-op; any other change is 409 `invalid_membership_transition`. A membership of another club is 404 `membership_not_found`, so only the owning club can approve or revoke.

Search and booking code checks membership with `isActiveMember(db, golferId, clubId)` or `assertActiveMember(...)` (403 `membership_required`, `details: { clubId, status }`) from `src/services/memberships.ts`.

### Caddie affiliations

A caddie applies to a club; the club approves or removes them and may set a club-defined `level` (e.g. A, B, honor). The caddie sets a suggested rate per club, which golfers see. Routes in `src/routes/affiliations.ts`, all behind a Firebase ID token:

- `POST /clubs/:id/affiliations` (caddie only): apply. Optional body `suggestedRateCents` (integer 0–100000 or `null`); anything else is a 400. Returns **201** with the `pending` affiliation and `club: { id, name, logoUrl, timezone }`. 404 `club_not_found`; 409 `affiliation_pending` or `affiliation_approved` (`details.affiliationId`). A `removed` caddie may apply again: the row goes back to `pending`, keeping its level and loop count.
- `GET /caddies/me/affiliations?status=&limit=&offset=` (caddie only): the caller's affiliations, oldest first.
- `PUT /caddies/me/clubs/:id/rate` (caddie only): body `{ suggestedRateCents }` (`null` clears it). Allowed while `pending` or `approved`. 404 `affiliation_not_found` if never applied; 409 `affiliation_removed`.
- `GET /clubs/me/affiliations?status=&limit=&offset=` (club login only): applications and roster, oldest first, each with `caddie: { id, name, photoUrl, bio, yearsExperience, ratingAvg, ratingCount, status }`.
- `PATCH /clubs/me/affiliations/:id` (club login only): any of `status` (`approved` or `removed`) and `level` (`null` clears it); at least one. Allowed status changes: pending → approved, pending → removed (reject), approved → removed. Setting the current status is a no-op. Approving a removed caddie is 409 `affiliation_removed`: they must apply again. An affiliation of another club is 404 `affiliation_not_found`.

### Booking requests

A golfer requests a caddie for a tee time; the booking starts `requested` and is confirmed only when the caddie accepts (BE-18). Routes in `src/routes/bookings.ts`, all behind a Firebase ID token:

- `POST /bookings` (golfer only): body `clubId`, `caddieId`, `teeTime` (ISO 8601 with an offset), optional `players` (1–4, default 1) and `notes` (≤ 1000 chars). The golfer is always the caller; `golferId` and server-owned fields are a 400. Returns **201** with the booking: `ends_at` = tee time + the club's `default_round_minutes` + `TRAVEL_BUFFER_MINUTES` (90), `suggestedRateCents` = the caddie's current rate at the club (snapshot, may be `null`), `expiresAt` = now + the club's `caddieResponseWindowMinutes`. Refusals, in order: 404 `club_not_found`; 403 `membership_required` (active members only); 422 `tee_time_in_past`; 422 `tee_time_not_offered` (not one of the club's tee times; `details` has the club's current settings); 422 `cannot_book_self`; then the same rules as the caddie search (`checkCaddieAvailability` in `src/services/search.ts`), each with `details.reason`: 422 `caddie_not_on_roster`, 409 `caddie_inactive`, 409 `caddie_not_available` (availability doesn't cover the round), 409 `caddie_unavailable` (overlapping booking, travel buffer included), 409 `caddie_daily_loop_cap`. A concurrent request that slips past the check hits `bookings_no_caddie_overlap` and is also 409 `caddie_unavailable`.
- **Retries:** repeating the same request (same golfer, caddie, club and `teeTime`) while the first booking is still `requested`/`confirmed`/`checked_in` returns that booking with **200** instead of creating a second one or a 409. No idempotency key is needed.
- `GET /bookings/:id`: the booking with `club: { id, name, timezone, logoUrl }`, `caddie` and `golfer` (`{ id, name, photoUrl }`), for the booking's golfer, caddie or club only; anyone else gets 404 `booking_not_found`.
- `GET /golfers/me/bookings?status=&limit=&offset=` (golfer only): the caller's bookings, latest tee time first, in the same shape.
- `GET /caddies/me/bookings?status=&limit=&offset=` (caddie only): the same, for the bookings the caller is caddie on.
- **Transitions** (`bookingTransitions` in `src/services/booking-transitions.ts`), each returning **200** with the booking:
  - `POST /bookings/:id/accept` (the booking's caddie): `requested` → `confirmed`. Refused with 409 `booking_expired` once past `expiresAt`, even before the timeout job has declined it.
  - `POST /bookings/:id/decline` (the booking's caddie): `requested` → `declined`, also after `expiresAt` (same end state as the timeout).
  - `POST /bookings/:id/cancel` (the booking's golfer): `requested` → `cancelled`, or `confirmed` → `cancelled` before the tee time (409 `tee_time_passed` after).
  - Refusals, in order: 403 without the acting profile; 404 `booking_not_found` if the caller isn't on the booking; 403 `booking_action_forbidden` if they are, but not as the acting side; 409 `invalid_transition` (`details: { action, status }`) from any other status. Repeating an action that already took effect returns 200 unchanged. Each change is one conditional `UPDATE … WHERE status IN (…)`, so of two racing actions only one applies and the other gets 409 `invalid_transition` with the status it found. `declined` and `cancelled` free the caddie for search and new requests.

### Request timeout (BE-19)

A `requested` booking the caddie hasn't answered by `expiresAt` is declined by the system (the `timeout` action in `systemTransitions`, `requested` → `declined`; the golfer gets the `expired` push). Code in `src/jobs/booking-expiry.ts`:

- **On create** (and on a club reassign, which sets a new `expiresAt`) a Cloud Task named `expire-booking-<id>-<expiresAt ms>` is enqueued on `JOBS_QUEUE` for `expiresAt`. The queue sets the host and the OIDC token; the task only has the path and body. A failed enqueue is logged and never fails the request.
- **`POST /internal/jobs/expire-booking`** `{ bookingId, expiresAt }` (invoker OIDC token only) runs the timeout through `transitionBooking()`. It answers **200** `{ bookingId, outcome, status }` for every final outcome, so Cloud Tasks doesn't retry: `declined`, `already_declined`, `skipped` (accepted, cancelled, …: untouched), `stale` (task for an older `expiresAt`), `not_found`. Only a task that fires before its own `expiresAt` gets 409 `booking_not_expired` and is retried.
- **Sweep:** every `/internal/jobs/sweep` (Cloud Scheduler, every 15 min) also declines expired `requested` bookings a task missed (`src/jobs/sweep/expire-requests.ts`).
- Accept / decline / cancel leave the queued task in place (the runtime service account may only create tasks); it no-ops when it fires.

### Local: Firebase Auth emulator

The emulator runs Firebase Auth on your machine with fake users. Nothing touches GCP and no SMS is sent (phone codes are printed in the emulator UI and log). A project ID starting with `demo-` tells Firebase tools there is no real project behind it.

It runs in Docker Compose next to Postgres (service `firebase`), so you don't need Java or firebase-tools installed:

```bash
docker compose up -d --wait       # or npm run db:up; just the emulator: docker compose up -d --wait firebase
docker compose logs -f firebase   # emulator log (phone verification codes show up here)
```

Auth runs at `127.0.0.1:9099`, the emulator UI at <http://127.0.0.1:4000>. The image (`docker/firebase-emulator/`) is Node 22 with a pinned `firebase-tools`; bump `FIREBASE_TOOLS_VERSION` in its Dockerfile to upgrade, then `docker compose build firebase`. It reads the repo's `firebase.json` (ports, single-project mode) and binds `0.0.0.0` only inside the container; Compose publishes the ports on `127.0.0.1`. Accounts are exported to the `firebase-data` volume on stop and imported on start, so they survive `docker compose down`/`restart`; `docker compose down -v` (or "Clear all data" in the UI) wipes them.

Alternative without Docker (needs Java 11+, `brew install openjdk`; ports from `firebase.json`; data is wiped on stop unless you add `--import ./.emulator-data --export-on-exit`). Stop the Compose emulator first, since both use the same ports:

```bash
npx firebase-tools@latest emulators:start --only auth --project demo-condor
```

Point the API at it (`firebase-admin` picks this up automatically):

```bash
FIREBASE_PROJECT_ID=demo-condor
FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099
```

Get an ID token for a test user from the emulator (the API key can be any string):

```bash
curl -s -X POST 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake' \
  -H 'Content-Type: application/json' \
  -d '{"email":"golfer@example.com","password":"secret123","returnSecureToken":true}' | jq -r .idToken
```

Use `accounts:signInWithPassword` with the same body to sign in again. Web clients call `connectAuthEmulator(auth, "http://127.0.0.1:9099")`.

### Push notifications

Booking events push to the other side's devices through Firebase Cloud Messaging (BE-23). The app registers its FCM token after sign-in and whenever FCM rotates it:

- `POST /me/device-tokens` (any signed-in user): body `{ token, platform: 'ios' | 'android' | 'web' }`. **201** when new for the user, **200** when refreshed. A token already registered by someone else moves to the caller (the device changed hands). At most 10 tokens per user; the least recently seen are dropped.
- `GET /me/device-tokens`: `{ items: [{ token, platform, lastSeenAt, createdAt }] }`, most recently seen first.
- `DELETE /me/device-tokens/:token` (on sign-out, URL-encoded): **204**, also when the token isn't the caller's or is unknown.

| Event                          | Push to         | Title              |
| ------------------------------ | --------------- | ------------------ |
| `POST /bookings` (new request) | caddie          | New loop request   |
| accept                         | golfer          | Caddie confirmed   |
| decline                        | golfer          | Caddie unavailable |
| cancel                         | caddie          | Loop cancelled     |
| timeout (BE-19, not wired yet) | golfer          | Request expired    |
| reassign (club)                | new caddie      | New loop request   |
| reassign (club)                | golfer          | Caddie changed     |
| reassign (club)                | previous caddie | Loop reassigned    |

Every push carries `data: { type: 'booking.<event>', bookingId, status }` for the app to open the booking. Pushes are sent after the booking change is committed and are best effort: a failure is logged (`push failed`) and never changes the response; a slow send holds the response for at most 2 s, then finishes in the background. Tokens FCM reports as unregistered or invalid are deleted. Senders live in `src/notifications/` behind the `PushSender` interface; tests use `fakePushSender()` (test/helpers/push.ts) and never send real pushes. Locally (`demo-condor`) pushes are only logged.

### Seeding dev

`npm run seed:dev` fills the dev club with test data so the web app's Roster, Members and Activity screens have something to show. It goes through the deployed API only (no database access, no Admin SDK, no service-account keys) and refuses any target other than `https://condor-api-hpgw2rr6aq-uc.a.run.app` or a localhost URL.

```bash
npm run seed:dev                                   # dev Cloud Run
npm run seed:dev -- --base-url http://localhost:8080 --club-id <uuid>
```

- **Users**: 4 caddies and 4 golfers, `seed-caddie-N@example.com` / `seed-golfer-N@example.com`, created with Firebase Auth's public REST API (`accounts:signUp`, or `accounts:signInWithPassword` when they exist). The web API key comes from `SEED_FIREBASE_API_KEY` or the dev site's public `/__/firebase/init.json`. Passwords are generated once and kept in the gitignored `.seed-dev.local.json` (mode 600); they are never printed. Lose that file and you need to delete the seed users in the Firebase console before rerunning. With `FIREBASE_AUTH_EMULATOR_HOST` set, users go to the emulator instead.
- **Profiles and applications**: caddie and golfer profiles (caddies with a birth date and handicap), each caddie applies to the club, each golfer asks for membership. With `SEED_OPERATOR_EMAIL` and `SEED_OPERATOR_PASSWORD` in `.env` (an email/password account granted the operator claim with `npm run grant-operator`), it also sets each caddie's `trainedAt` through `PATCH /internal/caddies/{id}`; without them `trainedAt` stays unset.
- **Club steps**: with `SEED_CLUB_EMAIL` and `SEED_CLUB_PASSWORD` in `.env` (the club login from `npm run create-club`), the script signs in as the club, approves three caddies and three golfers, leaves one of each pending, and sets levels A and B on two caddies. Without them it skips this and prints what is left to approve in the web app; approve there and rerun. It then needs the club ID from `--club-id`, `SEED_CLUB_ID`, or the previous run (saved in the state file).
- **Availability**: each approved caddie publishes one daily window, 05:30 to 21:00 club time.
- **Bookings** (need an approved caddie and an active member): one round at the club tee time nearest 45 minutes out that is accepted, checked in, completed and reviewed by both sides (check-in opens 60 minutes before the tee time; skipped with a note when no club tee time falls in that window, e.g. outside the club's hours); then over the next four days one `confirmed`, two `requested`, one `declined`, one `cancelled` and, with the club login, one `reassigned` (accepted, then moved to another caddie by the club, so back to `requested`). Tee times are picked with `GET /clubs/{id}/caddies/available`, so they respect the club's round length, the travel buffer and any daily loop cap. Requested bookings auto-decline after the club's response window.

Reruns reuse users, profiles, applications and windows; each run adds a new set of bookings. It ends with a summary of what exists and what was created, without secrets.

### Local against the real dev project

```bash
gcloud auth application-default login
gcloud auth application-default set-quota-project condor-dev-0fa3   # Firebase admin APIs need a quota project with user credentials
FIREBASE_PROJECT_ID=condor-dev-0fa3
```

Leave `FIREBASE_AUTH_EMULATOR_HOST` unset. To get a real dev ID token, sign in through the REST API with the dev web app's API key (`terraform -chdir=infra/envs/dev output firebase_web_config`), as in [infra/README.md](infra/README.md#getting-an-id-token-in-dev).

### Cloud Run

Do not set `GOOGLE_APPLICATION_CREDENTIALS`. `firebase-admin`'s `applicationDefault()` uses the service's runtime service account. Verifying tokens needs no IAM role; admin calls (create users, custom claims) need `roles/firebaseauth.admin` on the project, to be granted when the Cloud Run service account is created (INFRA-3/4). Sending pushes needs `roles/firebasecloudmessaging.admin` (permission `cloudmessaging.messages.create`) and the FCM API (`fcm.googleapis.com`) enabled. Pushes finish after the response when FCM is slow, so run the service with CPU always allocated (`--no-cpu-throttling`) or accept that a late push may be delayed until the next request.

## Layout

```
src/
  app.ts          # Express app factory (used by server and tests)
  server.ts       # Entry point: env, listen, graceful shutdown
  config/         # Env parsing
  auth/           # firebase-admin: token verifier + admin client (AuthAdmin)
  routes/         # HTTP routers (/internal: operator-only)
  services/       # Business logic
  scripts/        # Operator CLIs (create-club, grant-operator, seed-dev)
  middleware/     # Express middleware (errors, validation, auth)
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
