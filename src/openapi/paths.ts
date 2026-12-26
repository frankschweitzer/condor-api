import type { OpenAPIRegistry, RouteConfig } from '@asteasolutions/zod-to-openapi';
import type { z } from 'zod';
import { idParams } from '../http/params.js';
import { expireBookingBody } from '../routes/booking-expiry-jobs.js';
import { caddieParams } from '../routes/me.js';
import {
  applyInput,
  listAffiliationsQuery,
  setRateInput,
  updateAffiliationInput,
} from '../services/affiliations.js';
import {
  createAvailabilityInput,
  listAvailabilityQuery,
  occurrencesQuery,
  updateAvailabilityInput,
} from '../services/availability.js';
import {
  lifecycleActions,
  responseActions,
  type BookingAction,
} from '../services/booking-transitions.js';
import { createBookingInput, listBookingsQuery } from '../services/bookings.js';
import {
  createCaddieInput,
  operatorUpdateCaddieInput,
  updateCaddieInput,
} from '../services/caddies.js';
import { clubBookingsQuery, reassignInput } from '../services/club-bookings.js';
import { createClubInput, searchClubsQuery, updateClubInput } from '../services/clubs.js';
import { deviceTokenParams, registerDeviceTokenInput } from '../services/device-tokens.js';
import { createGolferInput, updateGolferInput } from '../services/golfers.js';
import {
  createMembershipInput,
  listMembershipsQuery,
  updateMembershipInput,
} from '../services/memberships.js';
import { createReviewInput, listReviewsQuery } from '../services/reviews.js';
import { availableCaddiesQuery } from '../services/search.js';
import { lifecyclePaths } from '../routes/booking-lifecycle.js';
import * as r from './schemas.js';

// Every route createApp() mounts, described from the same Zod schemas its
// validate() uses (imported, never copied). test/openapi.test.ts walks the
// mounted Express routes and fails if this list and the app disagree.

export const FIREBASE = 'firebase';
export const GOOGLE_OIDC = 'googleOidc';

/** Error statuses a route documents; each is an `Error` body. */
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 422 | 500;

const errorText: Record<ErrorStatus, string> = {
  400: 'Invalid request (`validation_failed` lists each bad field in `details`)',
  401: 'Missing, malformed, invalid or expired bearer token',
  403: 'The caller lacks the role or relationship this needs',
  404: 'Not found, or not visible to the caller',
  409: 'Conflicts with the current state (see `code`)',
  422: 'Well-formed, but the values don’t make sense together (see `code`)',
  500: 'Internal error',
};

interface Ok {
  status: 200 | 201 | 204;
  description: string;
  schema?: z.ZodType;
}

interface Route {
  method: RouteConfig['method'];
  /** Express-style path, e.g. /bookings/:id. */
  path: string;
  tag: string;
  summary: string;
  description?: string;
  /** Default `firebase`. */
  auth?: 'firebase' | 'oidc' | 'none';
  params?: z.ZodObject;
  query?: z.ZodObject | z.ZodType;
  body?: z.ZodType;
  ok: Ok[];
  errors: ErrorStatus[];
}

const INTERNAL_TAG = 'Internal';

/** /bookings/:id → /bookings/{id} */
export const toOpenApiPath = (path: string) => path.replace(/:(\w+)/g, '{$1}');

function register(registry: OpenAPIRegistry, route: Route) {
  const auth = route.auth ?? 'firebase';
  const json = (schema: z.ZodType) => ({ 'application/json': { schema } });
  const responses: RouteConfig['responses'] = {};
  for (const ok of route.ok) {
    responses[ok.status] = {
      description: ok.description,
      ...(ok.schema ? { content: json(ok.schema) } : {}),
    };
  }
  for (const status of route.errors) {
    responses[status] = { description: errorText[status], content: json(r.errorResponse) };
  }
  const internal = route.path.startsWith('/internal');
  registry.registerPath({
    method: route.method,
    path: toOpenApiPath(route.path),
    tags: [route.tag],
    summary: route.summary,
    description: route.description,
    security:
      auth === 'firebase' ? [{ [FIREBASE]: [] }] : auth === 'oidc' ? [{ [GOOGLE_OIDC]: [] }] : [],
    request: {
      params: route.params,
      query: route.query as z.ZodObject | undefined,
      body: route.body ? { required: true, content: json(route.body) } : undefined,
    },
    responses,
    // Redocly, Scalar and others hide x-internal operations from public docs.
    ...(internal ? { 'x-internal': true } : {}),
  });
}

const actionSummary: Record<BookingAction, string> = {
  accept: 'Caddie: accept a requested booking',
  decline: 'Caddie: decline a requested booking',
  cancel: 'Golfer: cancel a booking',
  check_in: 'Caddie: check in for the round',
  complete: 'Caddie or golfer: mark the round completed (credits one loop)',
  no_show: 'Golfer or club: mark the caddie a no-show',
};

/** URL segment of a booking action, as the routers mount it. */
const actionSegment = (action: BookingAction): string =>
  action in lifecyclePaths ? lifecyclePaths[action as keyof typeof lifecyclePaths] : action;

// Common error sets.
const AUTHED: ErrorStatus[] = [401];
const ROLE: ErrorStatus[] = [401, 403];
const INPUT_ROLE: ErrorStatus[] = [400, 401, 403];
const ACTION: ErrorStatus[] = [400, 401, 403, 404, 409];

const routes: Route[] = [
  // ---- Health ----
  {
    method: 'get',
    path: '/healthz',
    tag: 'Health',
    summary: 'Liveness check',
    auth: 'none',
    ok: [{ status: 200, description: 'Up', schema: r.healthResponse }],
    errors: [],
  },

  // ---- Me ----
  {
    method: 'get',
    path: '/me',
    tag: 'Me',
    summary: 'The caller and whichever profiles they hold',
    description: 'Creates the users row on a first call. Profile keys are null when not held.',
    ok: [{ status: 200, description: 'The caller', schema: r.meResponse }],
    errors: AUTHED,
  },
  {
    method: 'post',
    path: '/me/device-tokens',
    tag: 'Device tokens',
    summary: 'Register or refresh this device’s FCM token',
    body: registerDeviceTokenInput,
    ok: [
      { status: 201, description: 'Registered for this user', schema: r.deviceToken },
      { status: 200, description: 'Already registered; refreshed', schema: r.deviceToken },
    ],
    errors: [400, 401],
  },
  {
    method: 'get',
    path: '/me/device-tokens',
    tag: 'Device tokens',
    summary: 'The caller’s registered devices, most recently seen first',
    ok: [{ status: 200, description: 'Devices', schema: r.deviceTokenList }],
    errors: AUTHED,
  },
  {
    method: 'delete',
    path: '/me/device-tokens/:token',
    tag: 'Device tokens',
    summary: 'Unregister a token (on sign-out)',
    params: deviceTokenParams,
    ok: [{ status: 204, description: 'Gone, whether or not it was registered' }],
    errors: [400, 401],
  },

  // ---- Golfers ----
  {
    method: 'post',
    path: '/golfers/me',
    tag: 'Golfers',
    summary: 'Become a golfer',
    body: createGolferInput,
    ok: [{ status: 201, description: 'Golfer profile created', schema: r.golfer }],
    errors: [400, 401, 409],
  },
  {
    method: 'patch',
    path: '/golfers/me',
    tag: 'Golfers',
    summary: 'Update the caller’s golfer profile',
    body: updateGolferInput,
    ok: [{ status: 200, description: 'Updated profile', schema: r.golfer }],
    errors: INPUT_ROLE,
  },
  {
    method: 'put',
    path: '/golfers/me/favorites/:caddieId',
    tag: 'Golfers',
    summary: 'Add a favorite caddie (idempotent)',
    params: caddieParams,
    ok: [{ status: 200, description: 'The new list', schema: r.favoritesResponse }],
    errors: [400, 401, 403, 404],
  },
  {
    method: 'delete',
    path: '/golfers/me/favorites/:caddieId',
    tag: 'Golfers',
    summary: 'Remove a favorite caddie (idempotent)',
    params: caddieParams,
    ok: [{ status: 200, description: 'The new list', schema: r.favoritesResponse }],
    errors: INPUT_ROLE,
  },
  {
    method: 'get',
    path: '/golfers/me/memberships',
    tag: 'Memberships',
    summary: 'The golfer’s memberships at every club',
    query: listMembershipsQuery,
    ok: [{ status: 200, description: 'A page of memberships', schema: r.golferMembershipPage }],
    errors: INPUT_ROLE,
  },
  {
    method: 'get',
    path: '/golfers/me/bookings',
    tag: 'Bookings',
    summary: 'The golfer’s bookings, latest tee time first',
    query: listBookingsQuery,
    ok: [{ status: 200, description: 'A page of bookings', schema: r.bookingPage }],
    errors: INPUT_ROLE,
  },

  // ---- Caddies ----
  {
    method: 'post',
    path: '/caddies/me',
    tag: 'Caddies',
    summary: 'Create the caller’s caddie profile',
    body: createCaddieInput,
    ok: [{ status: 201, description: 'Caddie profile created', schema: r.caddie }],
    errors: [400, 401, 409],
  },
  {
    method: 'patch',
    path: '/caddies/me',
    tag: 'Caddies',
    summary: 'Update the caller’s caddie profile',
    body: updateCaddieInput,
    ok: [{ status: 200, description: 'Updated profile', schema: r.caddie }],
    errors: INPUT_ROLE,
  },
  {
    method: 'get',
    path: '/caddies/:id',
    tag: 'Caddies',
    summary: 'A caddie’s public profile',
    params: idParams,
    ok: [{ status: 200, description: 'Public profile', schema: r.publicCaddie }],
    errors: [400, 401, 404],
  },
  {
    method: 'get',
    path: '/caddies/:id/reviews',
    tag: 'Reviews',
    summary: 'Golfers’ reviews of a caddie, newest first',
    params: idParams,
    query: listReviewsQuery,
    ok: [{ status: 200, description: 'A page of reviews', schema: r.caddieReviewPage }],
    errors: [400, 401, 404],
  },
  {
    method: 'get',
    path: '/caddies/me/affiliations',
    tag: 'Affiliations',
    summary: 'The caddie’s clubs, optionally by status',
    query: listAffiliationsQuery,
    ok: [{ status: 200, description: 'A page of affiliations', schema: r.caddieAffiliationPage }],
    errors: INPUT_ROLE,
  },
  {
    method: 'put',
    path: '/caddies/me/clubs/:id/rate',
    tag: 'Affiliations',
    summary: 'Set or clear (null) the caddie’s suggested rate at a club',
    params: idParams,
    body: setRateInput,
    ok: [{ status: 200, description: 'The affiliation', schema: r.caddieAffiliationView }],
    errors: [400, 401, 403, 404],
  },
  {
    method: 'get',
    path: '/caddies/me/availability',
    tag: 'Availability',
    summary: 'The caddie’s availability windows as stored',
    query: listAvailabilityQuery,
    ok: [{ status: 200, description: 'A page of windows', schema: r.availabilityPage }],
    errors: INPUT_ROLE,
  },
  {
    method: 'get',
    path: '/caddies/me/availability/occurrences',
    tag: 'Availability',
    summary: 'The caddie’s windows expanded into occurrences in [from, to)',
    query: occurrencesQuery,
    ok: [{ status: 200, description: 'Occurrences', schema: r.occurrenceList }],
    errors: INPUT_ROLE,
  },
  {
    method: 'post',
    path: '/caddies/me/availability',
    tag: 'Availability',
    summary: 'Publish an availability window at a club',
    body: createAvailabilityInput,
    ok: [{ status: 201, description: 'The window', schema: r.availabilityView }],
    errors: [400, 401, 403, 404, 422],
  },
  {
    method: 'patch',
    path: '/caddies/me/availability/:id',
    tag: 'Availability',
    summary: 'Change a window’s times or recurrence',
    params: idParams,
    body: updateAvailabilityInput,
    ok: [{ status: 200, description: 'The window', schema: r.availabilityView }],
    errors: [400, 401, 403, 404, 422],
  },
  {
    method: 'delete',
    path: '/caddies/me/availability/:id',
    tag: 'Availability',
    summary: 'Delete a window',
    params: idParams,
    ok: [{ status: 204, description: 'Deleted' }],
    errors: [400, 401, 403, 404],
  },
  {
    method: 'get',
    path: '/caddies/me/bookings',
    tag: 'Bookings',
    summary: 'The caddie’s bookings, latest tee time first',
    query: listBookingsQuery,
    ok: [{ status: 200, description: 'A page of bookings', schema: r.bookingPage }],
    errors: INPUT_ROLE,
  },

  // ---- Clubs ----
  {
    method: 'get',
    path: '/clubs',
    tag: 'Clubs',
    summary: 'Search clubs by name or address',
    description:
      'Any signed-in user. Case-insensitive substring match on the club name or address ' +
      '(which holds the city and state), ordered by name.',
    query: searchClubsQuery,
    ok: [{ status: 200, description: 'A page of clubs', schema: r.clubSummaryPage }],
    errors: [400, 401],
  },
  {
    method: 'get',
    path: '/clubs/me',
    tag: 'Clubs',
    summary: 'The caller’s club: profile and booking rules',
    ok: [{ status: 200, description: 'The club', schema: r.club }],
    errors: ROLE,
  },
  {
    method: 'patch',
    path: '/clubs/me',
    tag: 'Clubs',
    summary: 'Update the club’s profile and/or booking rules',
    description:
      'Tee times run from `firstTeeMinutes` to `lastTeeMinutes` (minutes after local midnight) ' +
      'every `teeIntervalMinutes`. 422 `last_tee_before_first_tee` when the last would end up ' +
      'before the first. Existing bookings are never changed.',
    body: updateClubInput,
    ok: [{ status: 200, description: 'The club', schema: r.club }],
    errors: [...INPUT_ROLE, 422],
  },
  {
    method: 'get',
    path: '/clubs/:id',
    tag: 'Clubs',
    summary: 'Public club info',
    params: idParams,
    ok: [{ status: 200, description: 'The club', schema: r.publicClub }],
    errors: [400, 401, 404],
  },
  {
    method: 'get',
    path: '/clubs/me/memberships',
    tag: 'Memberships',
    summary: 'The club’s memberships, optionally by status',
    query: listMembershipsQuery,
    ok: [{ status: 200, description: 'A page of memberships', schema: r.clubMembershipPage }],
    errors: INPUT_ROLE,
  },
  {
    method: 'patch',
    path: '/clubs/me/memberships/:id',
    tag: 'Memberships',
    summary: 'Approve, revoke or edit one of the club’s memberships',
    params: idParams,
    body: updateMembershipInput,
    ok: [{ status: 200, description: 'The membership', schema: r.clubMembership }],
    errors: ACTION,
  },
  {
    method: 'post',
    path: '/clubs/:id/memberships',
    tag: 'Memberships',
    summary: 'Ask to join a club (starts `pending`)',
    params: idParams,
    body: createMembershipInput,
    ok: [{ status: 201, description: 'The membership', schema: r.clubMembership }],
    errors: ACTION,
  },
  {
    method: 'get',
    path: '/clubs/me/affiliations',
    tag: 'Affiliations',
    summary: 'The club’s caddie applications and roster, optionally by status',
    query: listAffiliationsQuery,
    ok: [{ status: 200, description: 'A page of affiliations', schema: r.clubAffiliationPage }],
    errors: INPUT_ROLE,
  },
  {
    method: 'patch',
    path: '/clubs/me/affiliations/:id',
    tag: 'Affiliations',
    summary: 'Approve, remove and/or set the level of one of the club’s caddies',
    params: idParams,
    body: updateAffiliationInput,
    ok: [{ status: 200, description: 'The affiliation', schema: r.clubAffiliationView }],
    errors: ACTION,
  },
  {
    method: 'post',
    path: '/clubs/:id/affiliations',
    tag: 'Affiliations',
    summary: 'Caddie: apply to a club',
    params: idParams,
    body: applyInput,
    ok: [{ status: 201, description: 'The affiliation', schema: r.caddieAffiliationView }],
    errors: ACTION,
  },
  {
    method: 'get',
    path: '/clubs/:id/caddies/available',
    tag: 'Search',
    summary: 'Caddies available at a club for a tee time',
    description: 'Golfers with an active membership at the club only.',
    params: idParams,
    query: availableCaddiesQuery,
    ok: [{ status: 200, description: 'A page of caddies', schema: r.availableCaddiesPage }],
    errors: [400, 401, 403, 404, 422],
  },
  {
    method: 'get',
    path: '/clubs/me/bookings',
    tag: 'Bookings',
    summary: 'The club’s tee sheet for one local day',
    query: clubBookingsQuery,
    ok: [{ status: 200, description: 'The day’s bookings', schema: r.clubDay }],
    errors: INPUT_ROLE,
  },

  // ---- Bookings ----
  {
    method: 'post',
    path: '/bookings',
    tag: 'Bookings',
    summary: 'Golfer: request a caddie for a tee time',
    description:
      '`teeTime` must be one of the club’s tee times in its timezone: `firstTeeMinutes` + n × ' +
      '`teeIntervalMinutes`, no later than `lastTeeMinutes`, on the whole minute. Otherwise 422 ' +
      '`tee_time_not_offered`.',
    body: createBookingInput,
    ok: [
      { status: 201, description: 'New `requested` booking', schema: r.booking },
      {
        status: 200,
        description: 'Repeat of the golfer’s own still-held request (safe retry)',
        schema: r.booking,
      },
    ],
    errors: [400, 401, 403, 404, 409, 422],
  },
  {
    method: 'get',
    path: '/bookings/:id',
    tag: 'Bookings',
    summary: 'A booking, for its golfer, caddie or club',
    params: idParams,
    ok: [{ status: 200, description: 'The booking', schema: r.bookingView }],
    errors: [400, 401, 404],
  },
  ...[...responseActions, ...lifecycleActions].map((action): Route => ({
    method: 'post',
    path: `/bookings/:id/${actionSegment(action)}`,
    tag: 'Bookings',
    summary: actionSummary[action],
    params: idParams,
    ok: [
      {
        status: 200,
        description: 'The booking (also when the action had already taken effect)',
        schema: r.bookingView,
      },
    ],
    errors: ACTION,
  })),
  {
    method: 'post',
    path: '/bookings/:id/reassign',
    tag: 'Bookings',
    summary: 'Club: move a booking to another caddie (back to `requested`)',
    params: idParams,
    body: reassignInput,
    ok: [{ status: 200, description: 'The booking', schema: r.bookingView }],
    errors: ACTION,
  },
  {
    method: 'post',
    path: '/bookings/:id/reviews',
    tag: 'Reviews',
    summary: 'Review the other side of a completed booking (once each)',
    params: idParams,
    body: createReviewInput,
    ok: [{ status: 201, description: 'The review', schema: r.reviewView }],
    errors: ACTION,
  },

  // ---- Internal (operators, Cloud Tasks, Cloud Scheduler) ----
  {
    method: 'post',
    path: '/internal/clubs',
    tag: INTERNAL_TAG,
    summary: 'Operator: create a club and its login',
    description: 'Needs a Firebase ID token with the custom claim `role: operator`.',
    body: createClubInput,
    ok: [{ status: 201, description: 'The club and its login', schema: r.createdClub }],
    errors: [400, 401, 403, 409, 422],
  },
  {
    method: 'patch',
    path: '/internal/caddies/:id',
    tag: INTERNAL_TAG,
    summary: 'Operator: set or clear (null) where a caddie was trained',
    description:
      'Needs a Firebase ID token with the custom claim `role: operator`. Part of Condor’s ' +
      'caddie verification; caddies and clubs cannot set `trainedAt`.',
    params: idParams,
    body: operatorUpdateCaddieInput,
    ok: [{ status: 200, description: 'The caddie’s full profile', schema: r.caddie }],
    errors: [400, 401, 403, 404],
  },
  {
    method: 'post',
    path: '/internal/jobs/expire-booking',
    tag: INTERNAL_TAG,
    summary: 'Cloud Tasks: expire one unanswered request',
    description:
      'Google OIDC token for the invoker service account. 200 for every final outcome; ' +
      '409 `booking_not_expired` if the task fired early (Cloud Tasks retries).',
    auth: 'oidc',
    body: expireBookingBody,
    ok: [{ status: 200, description: 'Outcome', schema: r.expireResult }],
    errors: [400, 401, 403, 409],
  },
  {
    method: 'post',
    path: '/internal/jobs/sweep',
    tag: INTERNAL_TAG,
    summary: 'Cloud Scheduler: periodic sweep (expire requests, auto-complete)',
    description: 'Google OIDC token for the invoker service account. Every step is idempotent.',
    auth: 'oidc',
    ok: [{ status: 204, description: 'Every step succeeded' }],
    errors: [401, 403, 500],
  },
];

export function registerPaths(registry: OpenAPIRegistry) {
  registry.registerComponent('securitySchemes', FIREBASE, {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
    description: 'Firebase Auth ID token: `Authorization: Bearer <ID token>`',
  });
  registry.registerComponent('securitySchemes', GOOGLE_OIDC, {
    type: 'openIdConnect',
    openIdConnectUrl: 'https://accounts.google.com/.well-known/openid-configuration',
    description:
      'Google-signed OIDC token minted by Cloud Tasks / Cloud Scheduler for the invoker ' +
      'service account, audience = the service URL. Not for clients.',
  });
  for (const route of routes) register(registry, route);
}
