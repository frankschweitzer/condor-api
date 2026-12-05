// npm run create-club -- --email ops@club.com --name "Pine Valley" --address "1 Main St" \
//   --zipcode 08021 --timezone America/New_York [--yes]
//
// Creates the club's Firebase login, users row and clubs row (same service as
// POST /internal/clubs) and prints the result as JSON, including the one-time
// password setup link to send to the club. Safe to re-run with the same email.
import { parseArgs } from 'node:util';
import { createDb } from '../db/client.js';
import { createClubInput, createClubWithLogin } from '../services/clubs.js';
import { operatorContext, runCli } from './cli.js';

const flags = {
  email: { type: 'string' },
  name: { type: 'string' },
  address: { type: 'string' },
  zipcode: { type: 'string' },
  timezone: { type: 'string' },
  'logo-url': { type: 'string' },
  'response-window-minutes': { type: 'string' },
  'default-round-minutes': { type: 'string' },
  'max-loops-per-caddie-per-day': { type: 'string' },
  yes: { type: 'boolean', default: false },
} as const;

const num = (v: string | undefined) => (v === undefined ? undefined : Number(v));

runCli(async () => {
  const { values: v } = parseArgs({ options: flags, strict: true });
  const input = createClubInput.parse({
    email: v.email,
    name: v.name,
    address: v.address,
    zipcode: v.zipcode,
    timezone: v.timezone,
    logoUrl: v['logo-url'],
    caddieResponseWindowMinutes: num(v['response-window-minutes']),
    defaultRoundMinutes: num(v['default-round-minutes']),
    maxLoopsPerCaddiePerDay: num(v['max-loops-per-caddie-per-day']),
  });

  const { env, admin } = operatorContext(v.yes);
  const { db, close } = createDb(env.DATABASE_URL);
  try {
    const created = await createClubWithLogin({ db, admin }, input);
    console.log(JSON.stringify(created, null, 2));
    if (!created.passwordSetupLink) {
      console.error('No password setup link: send one from the Firebase console (Reset password).');
    }
  } finally {
    await close();
  }
});
