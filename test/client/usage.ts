// Proof that openapi/openapi.json yields a usable typed client (BE-25), the
// way condor-web consumes it: openapi-typescript types + openapi-fetch.
// `npm run openapi:client` generates ./schema.gen.d.ts and typechecks this file;
// nothing here runs. Each @ts-expect-error must stay an error, so a spec that
// loses its types (e.g. everything `unknown`) fails the check too.
import createClient from 'openapi-fetch';
import type { components, paths } from './schema.gen.js';

type Booking = components['schemas']['BookingView'];
type ApiError = components['schemas']['Error'];

const api = createClient<paths>({
  baseUrl: '/api',
  headers: { Authorization: 'Bearer <Firebase ID token>' },
});

export async function teeSheet(date: string): Promise<Booking[]> {
  const { data, error } = await api.GET('/clubs/me/bookings', {
    params: { query: { date, status: 'confirmed' } },
  });
  if (error) throw new Error((error satisfies ApiError).error.code);
  const first = data.items[0];
  if (first) {
    const club: string = first.club.name;
    const tee: string = first.teeTime; // ISO string, not Date
    void [club, tee];
  }
  return data.items;
}

export async function reassign(id: string, caddieId: string) {
  const { data } = await api.POST('/bookings/{id}/reassign', {
    params: { path: { id } },
    body: { caddieId },
  });
  const status: Booking['status'] | undefined = data?.status;
  return status;
}

export async function roster() {
  const { data } = await api.GET('/clubs/me/affiliations', {
    params: { query: { status: 'pending', limit: 50 } },
  });
  const next: number | null | undefined = data?.page.nextOffset;
  return { items: data?.items.map((a) => a.caddie.name), next };
}

export async function updateRules() {
  await api.PATCH('/clubs/me', { body: { defaultRoundMinutes: 270 } });
  await api.DELETE('/caddies/me/availability/{id}', { params: { path: { id: 'x' } } });
}

export async function mistakes() {
  // @ts-expect-error unknown path
  await api.GET('/clubs/me/bookingz');
  // @ts-expect-error `date` is required
  await api.GET('/clubs/me/bookings', { params: { query: {} } });
  // @ts-expect-error not a booking status
  await api.GET('/golfers/me/bookings', { params: { query: { status: 'pending' } } });
  // @ts-expect-error caddieId is required
  await api.POST('/bookings/{id}/reassign', { params: { path: { id: 'x' } }, body: {} });
  const { data } = await api.GET('/me');
  // @ts-expect-error no such field
  void data?.user.password;
}
