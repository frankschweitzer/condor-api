import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';

export interface FirebaseOptions {
  projectId: string;
  /** host:port of the Auth emulator; firebase-admin then talks to it instead of Google. */
  emulatorHost?: string;
}

/**
 * The firebase-admin Auth client for a project. Uses Application Default
 * Credentials (never key files). Token verification needs only the project ID;
 * admin calls (create users, custom claims) need ADC with
 * roles/firebaseauth.admin, or the emulator, which needs no credentials.
 */
export function firebaseAuth({ projectId, emulatorHost }: FirebaseOptions): Auth {
  // firebase-admin only reads the emulator host from the environment.
  if (emulatorHost) process.env.FIREBASE_AUTH_EMULATOR_HOST = emulatorHost;

  // A named app per project, so this can be called more than once (tests).
  const name = `condor-api:${projectId}`;
  const app =
    getApps().find((a) => a.name === name) ??
    initializeApp({ projectId, credential: applicationDefault() }, name);
  return getAuth(app);
}
