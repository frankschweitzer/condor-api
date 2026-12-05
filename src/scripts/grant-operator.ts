// npm run grant-operator -- <email> [--revoke] [--yes]
//
// Sets (or removes) the custom claim `role: operator` on an existing Firebase
// account, which is what POST /internal/clubs checks. The person must sign in
// again (or refresh their ID token) before the API sees the change.
import { parseArgs } from 'node:util';
import { setOperator } from '../services/operators.js';
import { operatorContext, runCli } from './cli.js';

runCli(async () => {
  const { values, positionals } = parseArgs({
    options: {
      revoke: { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
    },
    allowPositionals: true,
    strict: true,
  });
  const [email] = positionals;
  if (!email || positionals.length > 1) {
    throw new Error('Usage: npm run grant-operator -- <email> [--revoke] [--yes]');
  }

  const { admin } = operatorContext(values.yes);
  const result = await setOperator(admin, email, !values.revoke);
  const state = values.revoke ? 'is no longer an operator' : 'is an operator';
  console.log(
    result.changed
      ? `${email} (${result.uid}) ${state}. Takes effect on their next ID token.`
      : `${email} (${result.uid}) already ${state}; nothing changed.`,
  );
});
