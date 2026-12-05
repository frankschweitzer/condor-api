import { getMessaging, type BatchResponse, type MulticastMessage } from 'firebase-admin/messaging';
import { firebaseApp } from '../auth/firebase.js';
import type { Logger } from '../logger.js';

// Push delivery (BE-23). The notifier depends on PushSender, not on
// firebase-admin, so tests pass a fake (test/helpers/push.ts) and never send
// real pushes.

export interface PushMessage {
  title: string;
  body: string;
  /** Delivered to the app alongside the notification (FCM data must be strings). */
  data: Record<string, string>;
}

export interface PushResult {
  successCount: number;
  failureCount: number;
  /** Tokens FCM says will never work again; the caller drops them. */
  invalidTokens: string[];
}

export interface PushSender {
  /** Send one message to each token. Rejects only if nothing could be attempted. */
  send(tokens: string[], message: PushMessage): Promise<PushResult>;
}

/** FCM's per-call limit for sendEachForMulticast. */
export const FCM_MULTICAST_LIMIT = 500;

/**
 * Error codes meaning the token itself is dead: the app was uninstalled, the
 * token rotated, or it was never a real token. Anything else (quota, outage,
 * auth) is transient or ours, and the token is kept.
 */
function isInvalidToken(error: { code?: string; message?: string } | undefined): boolean {
  switch (error?.code) {
    case 'messaging/registration-token-not-registered':
    case 'messaging/invalid-registration-token':
      return true;
    // FCM also answers INVALID_ARGUMENT for a well-formed but bogus token. Our
    // payloads are fixed, so only count it when it's about the token, never a
    // payload bug that would otherwise wipe every token.
    case 'messaging/invalid-argument':
      return /registration token/i.test(error.message ?? '');
    default:
      return false;
  }
}

/** The one firebase-admin Messaging call the sender uses (tests pass a stand-in). */
export interface MulticastClient {
  sendEachForMulticast(message: MulticastMessage): Promise<BatchResponse>;
}

/** PushSender over a firebase-admin Messaging client. */
export function createFcmSender(messaging: MulticastClient): PushSender {
  return {
    async send(tokens, { title, body, data }) {
      const result: PushResult = { successCount: 0, failureCount: 0, invalidTokens: [] };
      for (let i = 0; i < tokens.length; i += FCM_MULTICAST_LIMIT) {
        const chunk = tokens.slice(i, i + FCM_MULTICAST_LIMIT);
        const batch = await messaging.sendEachForMulticast({
          tokens: chunk,
          notification: { title, body },
          data,
          // Booking requests are time-sensitive (the caddie has a response window).
          android: { priority: 'high', notification: { sound: 'default' } },
          apns: { payload: { aps: { sound: 'default' } } },
        });
        result.successCount += batch.successCount;
        result.failureCount += batch.failureCount;
        batch.responses.forEach((r, j) => {
          if (!r.success && isInvalidToken(r.error)) result.invalidTokens.push(chunk[j]!);
        });
      }
      return result;
    },
  };
}

/**
 * FCM through the app's shared firebase-admin app (the same one Auth uses).
 * Needs Application Default Credentials allowed to send FCM messages
 * (roles/firebasecloudmessaging.admin on the project).
 */
export function createFirebasePushSender(projectId: string): PushSender {
  return createFcmSender(getMessaging(firebaseApp(projectId)));
}

/**
 * Logs instead of sending: for local runs against the emulator project
 * (demo-*), which has no FCM. Reports every token as delivered.
 */
export function logPushSender(log: Logger): PushSender {
  return {
    async send(tokens, message) {
      log.info({ tokens: tokens.length, push: message }, 'push (log only, not sent)');
      return { successCount: tokens.length, failureCount: 0, invalidTokens: [] };
    },
  };
}
