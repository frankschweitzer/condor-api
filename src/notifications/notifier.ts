import { aliasedTable, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { bookings, caddies, clubs, golfers } from '../db/schema/index.js';
import type { Logger } from '../logger.js';
import { dropDeviceTokens, tokensForUsers } from '../services/device-tokens.js';
import type { PushMessage, PushSender } from './push.js';

// Booking notifications (BE-23). Called from the booking hooks after the
// change is committed. A notification is best effort: it never throws into
// the request, and a slow send holds the response for at most `waitMs` before
// carrying on in the background.

/**
 * Booking events that notify someone, and who:
 *   requested → caddie (new request; respond within the club's window)
 *   accepted  → golfer
 *   declined  → golfer (pick another caddie)
 *   cancelled → caddie (the golfer withdrew or cancelled)
 *   expired   → golfer (BE-19: the caddie didn't answer in time)
 */
export const bookingEventRecipient = {
  requested: 'caddie',
  accepted: 'golfer',
  declined: 'golfer',
  cancelled: 'caddie',
  expired: 'golfer',
} as const satisfies Record<string, 'golfer' | 'caddie'>;
export type BookingEvent = keyof typeof bookingEventRecipient;

export interface Notifier {
  /**
   * Notify the right side of a committed booking event. Never rejects. Resolves
   * when the push is done or after the notifier's wait, whichever comes first;
   * a send still running then finishes in the background.
   */
  bookingEvent(event: BookingEvent, bookingId: string, log: Logger): Promise<void>;
  /** Resolves once every send started so far has settled (tests, shutdown). */
  idle(): Promise<void>;
}

/** Sends nothing: the default when an app is built without a notifier (most tests). */
export const noopNotifier: Notifier = {
  bookingEvent: async () => {},
  idle: async () => {},
};

/** What a booking notification needs to know. */
export interface BookingContext {
  bookingId: string;
  status: string;
  teeTime: Date;
  expiresAt: Date | null;
  club: { name: string; timezone: string };
  golfer: { name: string; userId: string };
  caddie: { name: string; userId: string };
}

const golfer = aliasedTable(golfers, 'notify_golfer');
const caddie = aliasedTable(caddies, 'notify_caddie');

async function loadContext(db: Db, bookingId: string): Promise<BookingContext | undefined> {
  const [row] = await db
    .select({
      bookingId: bookings.id,
      status: bookings.status,
      teeTime: bookings.teeTime,
      expiresAt: bookings.expiresAt,
      club: { name: clubs.name, timezone: clubs.timezone },
      golfer: { name: golfer.name, userId: golfer.userId },
      caddie: { name: caddie.name, userId: caddie.userId },
    })
    .from(bookings)
    .innerJoin(clubs, eq(clubs.id, bookings.clubId))
    .innerJoin(golfer, eq(golfer.id, bookings.golferId))
    .innerJoin(caddie, eq(caddie.id, bookings.caddieId))
    .where(eq(bookings.id, bookingId));
  return row;
}

/** "Sat, Mar 13, 8:00 AM" in the club's timezone. */
function clubTime(at: Date, timeZone: string, withDate = true): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    ...(withDate ? { weekday: 'short', month: 'short', day: 'numeric' } : {}),
    hour: 'numeric',
    minute: '2-digit',
  }).format(at);
}

/** The push for an event. Text is short enough for a lock screen. */
export function bookingMessage(event: BookingEvent, ctx: BookingContext): PushMessage {
  const tz = ctx.club.timezone;
  const round = `${clubTime(ctx.teeTime, tz)} at ${ctx.club.name}`;
  const data = { type: `booking.${event}`, bookingId: ctx.bookingId, status: ctx.status };
  switch (event) {
    case 'requested': {
      const by = ctx.expiresAt ? ` Respond by ${clubTime(ctx.expiresAt, tz, false)}.` : '';
      return {
        title: 'New loop request',
        body: `${ctx.golfer.name} requested you for ${round}.${by}`,
        data,
      };
    }
    case 'accepted':
      return {
        title: 'Caddie confirmed',
        body: `${ctx.caddie.name} accepted your round, ${round}.`,
        data,
      };
    case 'declined':
      return {
        title: 'Caddie unavailable',
        body: `${ctx.caddie.name} can’t make your round, ${round}. Pick another caddie.`,
        data,
      };
    case 'cancelled':
      return {
        title: 'Loop cancelled',
        body: `${ctx.golfer.name} cancelled the round, ${round}.`,
        data,
      };
    case 'expired':
      return {
        title: 'Request expired',
        body: `${ctx.caddie.name} didn’t respond in time for your round, ${round}. Pick another caddie.`,
        data,
      };
  }
}

export interface NotifierOptions {
  db: Db;
  sender: PushSender;
  /** Longest a request waits on a push before responding anyway. Default 2000 ms. */
  waitMs?: number;
}

export function createNotifier({ db, sender, waitMs = 2000 }: NotifierOptions): Notifier {
  const pending = new Set<Promise<void>>();

  async function send(event: BookingEvent, bookingId: string, log: Logger): Promise<void> {
    const ctx = await loadContext(db, bookingId);
    if (!ctx) return;
    const side = bookingEventRecipient[event];
    const tokens = await tokensForUsers(db, [ctx[side].userId]);
    const fields = { bookingId, event, recipient: side };
    if (!tokens.length) {
      log.info(fields, 'push skipped: recipient has no registered devices');
      return;
    }
    const result = await sender.send(tokens, bookingMessage(event, ctx));
    const dropped = await dropDeviceTokens(db, result.invalidTokens);
    log.info(
      { ...fields, sent: result.successCount, failed: result.failureCount, dropped },
      'push sent',
    );
  }

  return {
    async bookingEvent(event, bookingId, log) {
      const task = send(event, bookingId, log).catch((err: unknown) => {
        log.error({ err, bookingId, event }, 'push failed');
      });
      pending.add(task);
      void task.finally(() => pending.delete(task));

      let timer: NodeJS.Timeout | undefined;
      const waited = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), waitMs);
        timer.unref();
      });
      const outcome = await Promise.race([task, waited]);
      clearTimeout(timer);
      if (outcome === 'timeout') {
        log.warn({ bookingId, event, waitMs }, 'push still sending; responding without it');
      }
    },
    async idle() {
      while (pending.size) await Promise.allSettled([...pending]);
    },
  };
}
