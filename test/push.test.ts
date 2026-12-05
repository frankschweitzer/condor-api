import type { BatchResponse, MulticastMessage } from 'firebase-admin/messaging';
import { describe, expect, it } from 'vitest';
import { loadEnv, pushSenderKind } from '../src/config/env.js';
import { createFcmSender, FCM_MULTICAST_LIMIT } from '../src/notifications/push.js';

/** A stand-in for firebase-admin Messaging that fails tokens by prefix. */
function fakeMessaging() {
  const calls: MulticastMessage[] = [];
  const errorFor = (token: string) => {
    if (token.startsWith('gone')) {
      return { code: 'messaging/registration-token-not-registered', message: 'gone' };
    }
    if (token.startsWith('bogus')) {
      return { code: 'messaging/invalid-registration-token', message: 'bogus' };
    }
    if (token.startsWith('badarg')) {
      return {
        code: 'messaging/invalid-argument',
        message: 'The registration token is not a valid FCM registration token',
      };
    }
    if (token.startsWith('payload')) {
      return { code: 'messaging/invalid-argument', message: 'data must only contain strings' };
    }
    if (token.startsWith('busy')) {
      return { code: 'messaging/server-unavailable', message: 'try later' };
    }
    return undefined;
  };
  return {
    calls,
    messaging: {
      async sendEachForMulticast(message: MulticastMessage): Promise<BatchResponse> {
        calls.push(message);
        const responses = message.tokens.map((t) => {
          const error = errorFor(t);
          return error
            ? { success: false, error: error as never }
            : { success: true, messageId: `m-${t}` };
        });
        const failureCount = responses.filter((r) => !r.success).length;
        return { responses, successCount: responses.length - failureCount, failureCount };
      },
    },
  };
}

const message = { title: 'T', body: 'B', data: { type: 'booking.requested', bookingId: 'b1' } };

describe('createFcmSender', () => {
  it('sends notification + data with high priority, and reports dead tokens only', async () => {
    const { messaging, calls } = fakeMessaging();
    const result = await createFcmSender(messaging).send(
      ['ok1', 'gone1', 'bogus1', 'badarg1', 'payload1', 'busy1', 'ok2'],
      message,
    );
    expect(result).toEqual({
      successCount: 2,
      failureCount: 5,
      invalidTokens: ['gone1', 'bogus1', 'badarg1'],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      notification: { title: 'T', body: 'B' },
      data: message.data,
      android: { priority: 'high' },
      apns: { payload: { aps: { sound: 'default' } } },
    });
  });

  it(`splits more than ${FCM_MULTICAST_LIMIT} tokens into batches`, async () => {
    const { messaging, calls } = fakeMessaging();
    const tokens = Array.from({ length: FCM_MULTICAST_LIMIT + 3 }, (_, i) =>
      i === FCM_MULTICAST_LIMIT + 1 ? `gone${i}` : `ok${i}`,
    );
    const result = await createFcmSender(messaging).send(tokens, message);
    expect(calls.map((c) => c.tokens.length)).toEqual([FCM_MULTICAST_LIMIT, 3]);
    expect(result.invalidTokens).toEqual([`gone${FCM_MULTICAST_LIMIT + 1}`]);
    expect(result.successCount).toBe(FCM_MULTICAST_LIMIT + 2);
  });
});

describe('pushSenderKind', () => {
  it('logs for demo-* (emulator) projects and sends through FCM otherwise', () => {
    expect(pushSenderKind({ FIREBASE_PROJECT_ID: 'demo-condor' })).toBe('log');
    expect(pushSenderKind({ FIREBASE_PROJECT_ID: undefined })).toBe('log');
    expect(pushSenderKind({ FIREBASE_PROJECT_ID: 'condor-dev-0fa3' })).toBe('fcm');
    expect(pushSenderKind({ FIREBASE_PROJECT_ID: 'condor-dev-0fa3', PUSH_SENDER: 'log' })).toBe(
      'log',
    );
  });

  it('PUSH_SENDER must be fcm or log', () => {
    expect(loadEnv({ NODE_ENV: 'test', PUSH_SENDER: 'fcm' }).PUSH_SENDER).toBe('fcm');
    expect(() => loadEnv({ NODE_ENV: 'test', PUSH_SENDER: 'sms' })).toThrow(/PUSH_SENDER/);
  });
});
