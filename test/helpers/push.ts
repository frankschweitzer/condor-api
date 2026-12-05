import type { PushMessage, PushResult, PushSender } from '../../src/notifications/push.js';

export interface SentPush {
  tokens: string[];
  message: PushMessage;
}

/**
 * In-memory PushSender: records every send and never talks to FCM.
 *   invalid: tokens to report back as invalid (FCM "not registered").
 *   failNext: make the next send reject with this error.
 *   hangNext: make the next send wait until release() is called.
 */
export function fakePushSender() {
  const sent: SentPush[] = [];
  const invalid = new Set<string>();
  const state: { failNext?: Error; hangNext?: boolean; release?: () => void } = {};

  const sender: PushSender = {
    async send(tokens, message) {
      if (state.failNext) {
        const err = state.failNext;
        delete state.failNext;
        throw err;
      }
      if (state.hangNext) {
        delete state.hangNext;
        await new Promise<void>((resolve) => (state.release = resolve));
      }
      sent.push({ tokens: [...tokens].sort(), message });
      const bad = tokens.filter((t) => invalid.has(t));
      const result: PushResult = {
        successCount: tokens.length - bad.length,
        failureCount: bad.length,
        invalidTokens: bad,
      };
      return result;
    },
  };
  return { sender, sent, invalid, state };
}
