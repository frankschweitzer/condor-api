import { applicationDefault, getApps, initializeApp, type App } from 'firebase-admin/app';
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
  return getAuth(firebaseApp(projectId));
}

/**
 * The one firebase-admin app for a project, shared by Auth and Messaging
 * (BE-23). A named app per project, so this can be called more than once (tests).
 */
export function firebaseApp(projectId: string): App {
  const name = `condor-api:${projectId}`;
  return (
    getApps().find((a) => a.name === name) ??
    initializeApp({ projectId, credential: applicationDefault() }, name)
  );
}
