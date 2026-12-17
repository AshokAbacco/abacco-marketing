// campaignMailer.service.js
//
// Campaign sending engine. Runs ONLY in the worker process (worker.js).
// The API process just sets Campaign.status = "sending"; the worker's
// resume tick picks it up within a few seconds.

import nodemailer from "nodemailer";
import prisma, { isDbUnavailableError } from "../prismaClient.js";
import { Prisma } from "@prisma/client";
import { resolveSecret } from "../utils/crypto.js";
import { delByPrefix } from "../utils/cache.js";
import dns from "dns/promises";
import pLimit from "p-limit";
import { convert as htmlToText } from "html-to-text";
import {
  FEATURES,
  getSuppression,
  skipSuppressedRecipients,
  buildUnsubscribeParts,
} from "./suppression.service.js";

// Printed once when the worker starts — if you DON'T see this line in the
// worker log, the worker is still running old code.
console.log("✉️  Email body: NO unsubscribe link (build 2026-09-24)");
import {
  pauseAccount,
  onAccountPauseChange,
} from "./inboundProcessor.service.js";
import {
  hasMergeFields,
  renderMergeFields,
  mergeVarsFor,
} from "./automation.service.js";
import {
  getSendingDayStart,
  msUntilNextSendingDay,
  getAccountSentToday,
  getAccountCap,
  tryReserveAccountSend,
  releaseAccountSend,
  flushAccountSends,
} from "./sendingLimits.service.js";

/* ═══════════════════════════════════════════════════════════════════════════
   ACCOUNT STATE MANAGEMENT (Lightweight Cooldowns)
   Replaces rigid DB pauses for temporary provider quotas.
═══════════════════════════════════════════════════════════════════════════ */
const ACCOUNT_STATES = {
  AVAILABLE: "AVAILABLE",
  COOLDOWN: "COOLDOWN",
  QUOTA_EXHAUSTED: "QUOTA_EXHAUSTED",
  AUTH_ERROR: "AUTH_ERROR",
};

const accountStateCache = new Map(); // accountId -> { status, until, reason }

function getAccountState(accountId) {
  const state = accountStateCache.get(Number(accountId));
  if (state && state.until && Date.now() > state.until) {
    accountStateCache.delete(Number(accountId));
    return { status: ACCOUNT_STATES.AVAILABLE };
  }
  return state || { status: ACCOUNT_STATES.AVAILABLE };
}

/**
 * Put a mailbox into a TEMPORARY waiting state. Every state now expires on
 * its own (there is no permanent / manual-resume state any more), and the
 * state is written to EmailAccount.sendingCooldownUntil/Reason so that:
 *   • the CRM can show WHY a mailbox is waiting and WHEN it resumes, and
 *   • a worker restart keeps honouring the cooldown.
 */
function setAccountState(accountId, status, durationMs, reason) {
  const id = Number(accountId);
  const ms = Math.max(60_000, Number(durationMs) || 0);
  const until = Date.now() + ms;
  accountStateCache.set(id, { status, until, reason });
  pauseCache.delete(id);
  prisma.emailAccount
    .update({
      where: { id },
      data: {
        sendingCooldownUntil: new Date(until),
        sendingCooldownReason: `${status}: ${String(reason || "").slice(0, 250)}`,
      },
      select: { id: true },
    })
    .catch((err) =>
      console.error(
        `⚠️ Could not save cooldown for account ${id}:`,
        err.message,
      ),
    );
}

/* ── Per-mailbox hourly pacing (shared by every campaign) ─────────────────
   Each mailbox sends at most `limit` emails per hour, SPREAD EVENLY across
   the hour — never in a burst:

       interval = 60 min ÷ limit
         30/hr → 1 email every 2 min      20/hr → every 3 min
         10/hr → 1 email every 6 min       5/hr → every 12 min

   BUG FIXED: this used to be a pure "rolling window" limiter — it let a
   mailbox send its whole hourly allowance immediately (only MIN_GAP_MS =
   3 s apart, so 30/hr went out in ~90 seconds) and then sat idle for the
   rest of the hour. That is the "emails are sent all at once" symptom.
   Now two rules apply to every send from a mailbox:
     1. at least `interval` since that mailbox's previous send, and
     2. never more than `limit` sends in any rolling 60 minutes
        (a safety net, e.g. after a worker restart).
   Campaigns sharing a mailbox share its timeline, so together they still
   send one email per interval from that mailbox.

   MAILBOX_MIN_GAP_SEC (default 3 s) remains an absolute floor for very
   high limits.                                                           */
const HOUR_MS = 60 * 60_000;
const MIN_GAP_MS =
  Math.max(0, Number(process.env.MAILBOX_MIN_GAP_SEC ?? 3)) * 1000;
/* Send mode for campaigns with several mailboxes:
     "together"  (default) — all mailboxes send in the SAME round:
                 0:00 → acc1, acc2, acc3 · 1:30 → acc1, acc2, acc3 · …
     "staggered" — mailboxes take turns, spread across the interval:
                 0:00 acc1 · 0:30 acc2 · 1:00 acc3 · 1:30 acc1 · …
   Each mailbox still sends exactly 1 email per interval either way.
   Switch with CAMPAIGN_SEND_MODE=staggered.                              */
// DEFAULT CHANGED to "staggered": in "together" mode every mailbox of a
// campaign fired in the same second each round (3 mailboxes → 3 emails
// at once). Staggered keeps each mailbox at exactly 1 email per interval
// and spreads the campaign's mailboxes evenly between them.
export const SEND_MODE =
  String(process.env.CAMPAIGN_SEND_MODE || "staggered").toLowerCase() ===
  "together"
    ? "together"
    : "staggered";

const STILL_WANTED_EVERY_MS =
  Number(process.env.STILL_WANTED_CHECK_MS) || 60_000;
// accountId → {
//   times:     number[]  actual send times in the last hour (rule 2),
//   nextDue:   number    epoch ms the mailbox's next paced send is DUE (rule 1),
//                        mirrored from EmailAccount.nextSendAt — 0 = unknown,
//   waiters:   Set       campaign processors waiting for this mailbox,
//   lastServed: Map      campaignId → when it last got this mailbox's slot,
//   seeded, seeding }
const mailboxWindow = new Map();

/** Even spacing between two emails from one mailbox at `limit`/hour. */
export function getSendIntervalMs(limit) {
  const n = Math.max(Number(limit) || 1, 1);
  return Math.max(MIN_GAP_MS, Math.ceil(HOUR_MS / n));
}

/* BUG FIXED — "sends again at 8:40 … 8:42 … 8:44": the resume time kept
   moving forward and mailboxes sent slower than their hourly limit.

   The next send used to be planned from the moment the previous email was
   ACTUALLY reserved (`last + interval`, and in the database
   `nextSendAt = NOW() + interval`). Every bit of lateness — the timer firing
   late, the database round-trip, waiting behind another mailbox of the same
   campaign, a refused reservation re-tried 50 ms later — was therefore added
   to every later send as well. The schedule crept forward a little on every
   email and never caught up, so the "next send" time kept slipping.

   Now each mailbox keeps a fixed schedule: the next send is due exactly one
   interval after the previous DUE time (not after the actual send). Small
   lateness (up to PACING_TOLERANCE_MS) is absorbed instead of carried
   forward; only a real gap (mailbox idle, cooldown, hourly ceiling) starts a
   fresh schedule from "now". The hourly ceiling (rule 2) is unchanged, so a
   mailbox still never sends more than its limit in any 60 minutes.        */
export function pacingToleranceMs(intervalMs) {
  return Math.min(60_000, Math.floor(intervalMs / 4));
}

/** Due time of the send after one due at `prevDue`, taken at `now`. */
export function nextDueAfter(prevDue, now, intervalMs) {
  const anchored =
    prevDue && prevDue <= now && prevDue > now - pacingToleranceMs(intervalMs);
  return (anchored ? prevDue : now) + intervalMs;
}

async function getWindow(accountId) {
  let w = mailboxWindow.get(accountId);
  if (!w) {
    w = {
      times: [],
      nextDue: 0,
      waiters: new Set(),
      lastServed: new Map(),
      seeded: false,
      seeding: null,
    };
    mailboxWindow.set(accountId, w);
  }
  if (!w.seeded) {
    // After a worker restart, load what this mailbox already sent in the
    // last hour so both the spacing and the hourly limit carry on correctly.
    // One shared promise: two campaigns starting on the same mailbox at the
    // same moment must not both see an empty (unseeded) history.
    if (!w.seeding) {
      w.seeding = (async () => {
        try {
          const rows = await prisma.campaignRecipient.findMany({
            where: {
              accountId,
              status: "sent",
              sentAt: { gte: new Date(Date.now() - HOUR_MS) },
            },
            select: { sentAt: true },
            orderBy: { sentAt: "asc" },
            take: 1000,
          });
          const seeded = rows.map((r) => r.sentAt.getTime());
          w.times = [...seeded, ...w.times].sort((x, y) => x - y);
          // Carry on with the mailbox's existing schedule (shared slot in
          // the database), measured on the database clock.
          if (sharedPacingAvailable && !w.nextDue) {
            const due = await prisma.$queryRaw`
              SELECT (EXTRACT(EPOCH FROM ("nextSendAt" - ${NOW_UTC})) * 1000)::float8 AS ms
              FROM "EmailAccount" WHERE "id" = ${accountId}`.catch(() => []);
            const ms = Number(due[0]?.ms);
            if (Number.isFinite(ms) && ms > -HOUR_MS) w.nextDue = Date.now() + ms;
          }
          w.seeded = true;
        } catch {
          /* try again next time */
        } finally {
          w.seeding = null;
        }
      })();
    }
    await w.seeding;
  }
  return w;
}

/* ── Cross-process pacing (the authoritative gate) ─────────────────────────
   The in-memory timeline above only knows about sends made by THIS process.
   BUG FIXED: with two worker processes running (e.g. the Render worker and
   a local `npm run start:worker` pointed at the same database) each one
   allowed a mailbox its full hourly limit, so 30/hr became 60/hr —
   "1 email every minute" instead of every 2. SKIP LOCKED stopped duplicate
   emails but not the doubled speed.

   Now every send also reserves the mailbox's next slot in the database:

     UPDATE "EmailAccount" SET "nextSendAt" = now + interval
     WHERE id = ? AND ("nextSendAt" IS NULL OR "nextSendAt" <= now)

   The row lock makes this atomic across processes and campaigns, and the
   DATABASE clock is used (not each machine's clock), so two real sends
   from one mailbox are always at least `interval` apart.               */
const NOW_UTC = Prisma.sql`(NOW() AT TIME ZONE 'UTC')`;

/**
 * Create EmailAccount.nextSendAt if the migration hasn't been run yet.
 * BUG FIXED: previously a missing column only logged an error and fell
 * back to per-process pacing — so with two workers the speed doubled
 * again (2 emails per mailbox per interval). The worker calls this at
 * startup; ADD COLUMN IF NOT EXISTS is safe to run every time.
 */
export async function ensurePacingColumn() {
  try {
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "EmailAccount" ADD COLUMN IF NOT EXISTS "nextSendAt" TIMESTAMP(3)`,
    );
    sharedPacingAvailable = true;
    return true;
  } catch (err) {
    console.error(
      "🚨 Could not create EmailAccount.nextSendAt (run the migration):",
      err.message,
    );
    return false;
  }
}

/* ── Single sender (lease) ────────────────────────────────────────────────
   Only ONE worker process sends campaign email at a time. It holds a lease
   row (CrmSetting "worker.sendLease") that it renews every 15 s; the lease
   expires 60 s after the last renewal. Any other worker stays on standby
   (it still does IMAP sync etc.) and takes over only if the sender stops.
   Together with EmailAccount.nextSendAt this makes a second worker
   harmless: it can never add a second email to an interval.           */
const SEND_LEASE_KEY = "worker.sendLease";
const SEND_LEASE_MS = Number(process.env.SEND_LEASE_MS) || 60_000;
export const SENDER_INSTANCE = `${process.env.RENDER_INSTANCE_ID || ""}${
  process.env.HOSTNAME || "host"
}:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
let sendLeader = false;
let leaseConfirmedAt = 0;
let leaseHolder = null;
let lastStandbyLogAt = 0;

/** Leader only while the lease was confirmed recently — it lapses here
 *  well BEFORE it can expire in the database and be taken by another. */
export function isSendLeader() {
  return sendLeader && Date.now() - leaseConfirmedAt < SEND_LEASE_MS * 0.66;
}

/* BUG FIXED — campaigns sent at ~1/3 of their hourly limit whenever a second
   worker was running (e.g. `npm run start:worker` on an office PC pointed at
   the production database — the "Two sending workers are running … on
   DESKTOP-…" warning).

   Whichever worker grabbed the lease first became THE sender, even a PC
   worker: every database query then crossed the internet, the PC's IMAP sync
   shared the same small connection pool, and its sends crawled. Every
   mailbox of every campaign was slowed equally — 80/hr mailboxes sent ~13/hr.
   When the PC slept or its network blinked, the lease flipped back and forth
   and every campaign's send loop stopped and restarted.

   Now the SERVER worker is the preferred sender:
     • a preferred worker (on Render — RENDER is set there automatically — or
       SEND_LEADER_PREFERRED=true) takes the lease over from a non-preferred
       holder at once;
     • a non-preferred worker (a PC) only takes the lease after it has been
       expired for NON_PREFERRED_GRACE_SEC (default 5 min), i.e. only if no
       server worker is running at all.
   Works even if the PC still runs OLD code: the server simply takes over.   */
const flagEnv = (name) => {
  const v = process.env[name];
  if (v === undefined || v === "") return null;
  return !["false", "0", "off", "no"].includes(String(v).toLowerCase());
};
export const SENDER_PREFERRED =
  flagEnv("SEND_LEADER_PREFERRED") ?? Boolean(process.env.RENDER);
const NON_PREFERRED_GRACE_SEC =
  Number(process.env.NON_PREFERRED_GRACE_SEC) || 300;

/** Who is sending, for the heartbeat / status page. */
export function getSenderInfo() {
  return {
    leader: isSendLeader(),
    preferred: SENDER_PREFERRED,
    holder: isSendLeader() ? SENDER_INSTANCE : leaseHolder,
  };
}

/** Take or renew the lease. Returns true if THIS process may send. */
export async function renewSendLease() {
  try {
    const value = JSON.stringify({
      instance: SENDER_INSTANCE,
      preferred: SENDER_PREFERRED,
    });
    const graceSecs = SENDER_PREFERRED ? 0 : NON_PREFERRED_GRACE_SEC;
    const rows = await prisma.$queryRaw`
      INSERT INTO "CrmSetting" ("key", "value", "updatedAt")
      VALUES (${SEND_LEASE_KEY},
              ${value}::jsonb || jsonb_build_object('until', NOW() + make_interval(secs => ${SEND_LEASE_MS / 1000}::float8)),
              NOW())
      ON CONFLICT ("key") DO UPDATE
        SET "value" = EXCLUDED."value", "updatedAt" = NOW()
        WHERE "CrmSetting"."value"->>'instance' = ${SENDER_INSTANCE}
           OR ("CrmSetting"."value"->>'until')::timestamptz
                < NOW() - make_interval(secs => ${graceSecs}::float8)
           OR (${SENDER_PREFERRED}::boolean
               AND COALESCE(("CrmSetting"."value"->>'preferred')::boolean, false) = false)
      RETURNING "value"->>'instance' AS instance`;
    const won = rows.length > 0;
    if (won) leaseConfirmedAt = Date.now();
    if (won && !sendLeader)
      console.log(`👑 This worker (${SENDER_INSTANCE}) is now the campaign sender.`);
    if (!won) {
      const cur = await prisma.crmSetting
        .findUnique({ where: { key: SEND_LEASE_KEY } })
        .catch(() => null);
      leaseHolder = cur?.value?.instance || null;
      if (sendLeader) {
        sendStats.leaseLost += 1;
        console.warn(`⚠️ Lost the sender lease to ${leaseHolder} — stopping sends.`);
      }
      if (Date.now() - lastStandbyLogAt > 10 * 60_000) {
        lastStandbyLogAt = Date.now();
        console.warn(
          `🚨 STANDBY: another worker (${leaseHolder}) is sending campaigns. ` +
            `This one won't send. Run only ONE worker.` +
            (SENDER_PREFERRED
              ? ""
              : " (This worker is not on the server, so it only sends if no server worker is running.)"),
        );
      }
    }
    sendLeader = won;
  } catch (err) {
    // Database blip: keep the current role. (If it lasts past the lease,
    // sending can't work anyway — every claim needs the database.)
    console.error("⚠️ Sender lease check failed:", err.message);
  }
  return sendLeader;
}

/** Give the lease up on shutdown so a replacement starts at once. */
export async function releaseSendLease() {
  sendLeader = false;
  await prisma.$executeRaw`
    DELETE FROM "CrmSetting"
    WHERE "key" = ${SEND_LEASE_KEY}
      AND "value"->>'instance' = ${SENDER_INSTANCE}`.catch(() => {});
}
let sharedPacingAvailable = true;
const sharedSlots = new Map(); // `${accountId}|${slot}` → { prev, next }

const pendingReleases = new Map(); // accountId → Promise (release in flight)

async function reserveSharedSlot(accountId, intervalMs, { force = false } = {}) {
  if (!sharedPacingAvailable) return { ok: true, token: null };
  // A slot just given back must land first, or this reservation would be
  // refused and the mailbox would lose a whole interval.
  await pendingReleases.get(accountId);
  try {
    // force: the first email of a NEW campaign on an otherwise idle mailbox
    // (see waitForMailboxSlot) — take the slot now; the rolling-hour ceiling
    // was already checked.
    //
    // The next slot is one interval after the slot just used (its DUE time),
    // not after NOW(): lateness is not carried forward (see nextDueAfter).
    const tolSecs = pacingToleranceMs(intervalMs) / 1000;
    const rows = await prisma.$queryRaw`
      UPDATE "EmailAccount" AS a
      SET "nextSendAt" =
            (CASE WHEN NOT ${force}::boolean
                       AND o.old IS NOT NULL
                       AND o.old <= ${NOW_UTC}
                       AND o.old > ${NOW_UTC} - make_interval(secs => ${tolSecs}::float8)
                  THEN o.old ELSE ${NOW_UTC} END)
            + make_interval(secs => ${intervalMs / 1000}::float8)
      FROM (
        SELECT "id", "nextSendAt" AS old
        FROM "EmailAccount" WHERE "id" = ${accountId}
        FOR UPDATE
      ) AS o
      WHERE a."id" = o."id"
        AND (${force}::boolean OR o.old IS NULL OR o.old <= ${NOW_UTC})
      RETURNING o.old::text AS prev, a."nextSendAt"::text AS next,
        GREATEST(0, EXTRACT(EPOCH FROM (a."nextSendAt" - ${NOW_UTC})) * 1000)::float8 AS "nextInMs"`;
    if (rows.length) {
      const { prev, next, nextInMs } = rows[0];
      return { ok: true, token: { prev, next }, nextInMs: Number(nextInMs) };
    }

    const w = await prisma.$queryRaw`
      SELECT GREATEST(0, EXTRACT(EPOCH FROM ("nextSendAt" - ${NOW_UTC})) * 1000)::float8 AS ms
      FROM "EmailAccount" WHERE "id" = ${accountId}`;
    return { ok: false, waitMs: Math.ceil(Number(w[0]?.ms) || 1000) };
  } catch (err) {
    if (/nextSendAt|42703|does not exist/i.test(String(err?.message))) {
      // Column missing: create it and try again shortly. If that fails,
      // the sender lease still guarantees a single sending process.
      if (!(await ensurePacingColumn())) {
        sharedPacingAvailable = false;
        return { ok: true, token: null };
      }
      return { ok: false, waitMs: 1000 };
    }
    // Database blip: don't send blind — try again shortly.
    return { ok: false, waitMs: 5000 };
  }
}

/** Nothing was sent with this reservation: give the slot back. */
function releaseSharedSlot(accountId, token) {
  if (!token) return;
  const p = prisma.$executeRaw`
    UPDATE "EmailAccount"
    SET "nextSendAt" = ${token.prev}::timestamp(3)
    WHERE "id" = ${accountId}
      AND "nextSendAt" = ${token.next}::timestamp(3)`
    .catch((err) =>
      console.error(
        `⚠️ Could not release pacing slot for mailbox ${accountId}:`,
        err.message,
      ),
    )
    .finally(() => {
      if (pendingReleases.get(accountId) === p) pendingReleases.delete(accountId);
    });
  pendingReleases.set(accountId, p);
}

/**
 * Wait until this mailbox may send one more email, then reserve it.
 * @param {number} accountId
 * @param {number} limit          emails per hour for this mailbox
 * @param {() => Promise<boolean>} [isStillWanted]
 * @param {number} [notBefore]    epoch ms — don't send earlier (start stagger)
 * @param {number} [gridOrigin]   epoch ms — "together" mode: sends only on
 *                                round ticks gridOrigin + k × interval, so
 *                                every mailbox of the campaign fires in the
 *                                same round and they never drift apart.
 * @returns {Promise<number|false>} slot id, or false if no longer wanted
 */
// Campaign-level spacing: two mailboxes of the same campaign never send in
// the same moment. gap ≈ 60 min ÷ (sum of the campaign's hourly limits),
// so the total speed is unchanged — the sends are just spread out.
// In-memory is enough: only the lease holder sends.
const campaignGates = new Map(); // campaignId → { last, gapMs }

/* ── Sending diagnostics ───────────────────────────────────────────────────
   Counters the worker logs every few minutes ("📊 Sending …"), so a slow
   campaign shows WHERE the time goes: waiting for a free global slot, a slow
   send (SMTP + database), or mailboxes waiting for a reason (cooldown, cap,
   database trouble, not the sender …).                                      */
const newSendStats = () => ({
  since: Date.now(),
  attempts: 0,
  slotWaitMs: 0,
  slotWaitMax: 0,
  holdMs: 0,
  holdMax: 0,
  ops: 0,
  waits: {},
  stops: {},
  restarts: 0,
  leaseLost: 0,
});
let sendStats = newSendStats();
const bump = (obj, key) => {
  obj[key] = (obj[key] || 0) + 1;
};

/** Counters since the last call (and reset them). */
export function takeSendStats() {
  const s = sendStats;
  sendStats = newSendStats();
  return { ...s, until: Date.now(), activeCampaigns: activeCampaigns.size };
}

/* ── Campaigns sharing one mailbox take turns ──────────────────────────────
   BUG FIXED: when several sending campaigns (e.g. a campaign and its
   follow-ups) used the same mailbox, every free slot went to whichever
   processor's timer happened to fire first. A campaign could lose the race
   again and again: its mailboxes showed "Hourly limit used — sends again at
   8:40", then 8:42, 8:44 … while the slot kept going to another campaign.
   Now, when a slot is free, the campaign that was served LEAST recently gets
   it (the others yield for a moment), so each campaign gets its fair share
   of the mailbox's hourly limit and its next send actually happens.        */
const YIELD_LOOKAHEAD_MS = 2_000; // a rival ready this soon gets the turn
const YIELD_STEP_MS = 250;
const MAX_YIELD_MS = 15_000; // never wait on a rival that isn't taking it

const mailboxUsers = new Map(); // accountId → Map(campaignId → processors)

function addMailboxUser(accountId, campaignId) {
  let m = mailboxUsers.get(accountId);
  if (!m) mailboxUsers.set(accountId, (m = new Map()));
  m.set(campaignId, (m.get(campaignId) || 0) + 1);
}
function removeMailboxUser(accountId, campaignId) {
  const m = mailboxUsers.get(accountId);
  if (!m) return;
  const n = (m.get(campaignId) || 0) - 1;
  if (n > 0) m.set(campaignId, n);
  else m.delete(campaignId);
  if (!m.size) mailboxUsers.delete(accountId);
}
/** Another campaign in this process is sending from this mailbox. */
function mailboxBusyElsewhere(accountId, campaignId) {
  const m = mailboxUsers.get(accountId);
  if (!m) return false;
  for (const id of m.keys()) if (id !== campaignId) return true;
  return false;
}

/** Should `me` let a rival campaign take this mailbox's free slot first? */
function rivalHasTurn(w, me, now) {
  const mine = w.lastServed.get(me.key) || 0;
  for (const o of w.waiters) {
    if (o === me || o.key === me.key) continue;
    if (!(o.earliest <= now + YIELD_LOOKAHEAD_MS)) continue;
    const theirs = w.lastServed.get(o.key) || 0;
    if (theirs < mine || (theirs === mine && String(o.key) < String(me.key)))
      return true;
  }
  return false;
}

async function waitForMailboxSlot(
  accountId,
  limit,
  isStillWanted,
  notBefore = 0,
  gridOrigin = 0,
  campaignGate = null,
  firstSend = false,
  campaignId = 0,
) {
  const w = await getWindow(accountId);
  const intervalMs = getSendIntervalMs(limit);
  let lastWantedCheck = Date.now();
  // The first email of a new campaign may skip the spacing rule only when no
  // other campaign is sending from this mailbox — otherwise it would jump
  // ahead of that campaign's scheduled slot and send earlier than the rate.
  const skipSpacing = firstSend && !mailboxBusyElsewhere(accountId, campaignId);
  const me = { key: campaignId, earliest: Infinity };
  w.waiters.add(me);
  let yieldedMs = 0;
  try {
    for (;;) {
      const now = Date.now();
      while (w.times.length && w.times[0] <= now - HOUR_MS) w.times.shift();
      const last = w.times[w.times.length - 1] || 0;

      // Earliest moment the next email may go (independent of `now`).
      let earliest = 0;
      // Rule 1 — even spacing on a FIXED schedule: the mailbox's next due
      // time (one interval after the previous due time). Before anything is
      // known (fresh start), one interval after its last send.
      // (A brand-new campaign on an idle mailbox sends its first email at
      // once — see skipSpacing; rule 2 still caps the hour.)
      if (!skipSpacing) {
        if (w.nextDue) earliest = Math.max(earliest, w.nextDue);
        else if (last) earliest = Math.max(earliest, last + intervalMs);
      }
      // Rule 2 — hard hourly ceiling (rolling 60 minutes).
      if (w.times.length >= limit)
        earliest = Math.max(earliest, w.times[w.times.length - limit] + HOUR_MS);
      // Staggered mode: offset of this mailbox's first send.
      if (notBefore) earliest = Math.max(earliest, notBefore);
      // Together mode: snap UP to the next round tick.
      if (gridOrigin) {
        earliest =
          earliest <= gridOrigin
            ? gridOrigin
            : gridOrigin +
              Math.ceil((earliest - gridOrigin) / intervalMs) * intervalMs;
      }

      // Campaign spacing (see campaignGates).
      if (campaignGate && campaignGate.last) {
        earliest = Math.max(earliest, campaignGate.last + campaignGate.gapMs);
      }
      me.earliest = earliest;

      const waitMs = earliest - now;
      if (waitMs <= 0) {
        // Shared mailbox: the campaign served least recently goes first.
        if (yieldedMs < MAX_YIELD_MS && rivalHasTurn(w, me, now)) {
          yieldedMs += YIELD_STEP_MS;
          await sleep(YIELD_STEP_MS);
          continue;
        }
        yieldedMs = 0;

        // Reserve synchronously (no double booking). In together mode the
        // reservation is stamped with the current round tick (not the exact
        // wake-up ms), so the next round is exactly one interval later and
        // a few ms of timer lateness can't push this mailbox a round behind.
        const slot = gridOrigin
          ? gridOrigin +
            Math.floor((now - gridOrigin) / intervalMs) * intervalMs
          : now;
        w.times.push(slot); // sync: other campaigns in this process see it
        w.times.sort((x, y) => x - y);
        const prevDue = w.nextDue;
        // Sync estimate (other campaigns in this process wait for it); the
        // database's answer below replaces it.
        w.nextDue = skipSpacing ? now + intervalMs : nextDueAfter(prevDue, now, intervalMs);
        const prevServed = w.lastServed.get(campaignId);
        w.lastServed.set(campaignId, now);
        const prevGate = campaignGate ? campaignGate.last : 0;
        if (campaignGate) campaignGate.last = now; // sync: sibling mailboxes wait

        // Authoritative, cross-process check (see reserveSharedSlot).
        const shared = await reserveSharedSlot(accountId, intervalMs, {
          force: skipSpacing,
        });
        if (shared.ok) {
          if (shared.token && Number.isFinite(shared.nextInMs))
            w.nextDue = Date.now() + shared.nextInMs;
          sharedSlots.set(`${accountId}|${slot}`, {
            token: shared.token,
            gate: campaignGate,
            gatePrev: prevGate,
            gateAt: now,
            duePrev: prevDue,
            dueSet: w.nextDue,
            campaignId,
            servedPrev: prevServed,
            servedAt: now,
          });
          return slot; // slot id
        }
        // Another worker/campaign holds the slot: follow the database's
        // schedule (on its clock) instead of guessing.
        if (campaignGate && campaignGate.last === now) campaignGate.last = prevGate;
        if (w.lastServed.get(campaignId) === now) {
          if (prevServed === undefined) w.lastServed.delete(campaignId);
          else w.lastServed.set(campaignId, prevServed);
        }
        const i = w.times.lastIndexOf(slot);
        if (i >= 0) w.times.splice(i, 1);
        w.nextDue = Date.now() + shared.waitMs + 20;
        await sleep(Math.min(shared.waitMs + 20, 30_000));
        if (
          isStillWanted &&
          Date.now() - lastWantedCheck >= STILL_WANTED_EVERY_MS
        ) {
          lastWantedCheck = Date.now();
          if (!(await isStillWanted())) return false;
        }
        continue;
      }
      await sleep(Math.min(waitMs, 30_000));
      // A Stop/Pause is noticed within a minute while waiting; checking on
      // every 30 s wake-up of every mailbox was needless database load.
      if (isStillWanted && Date.now() - lastWantedCheck >= STILL_WANTED_EVERY_MS) {
        lastWantedCheck = Date.now();
        if (!(await isStillWanted())) return false;
      }
    }
  } finally {
    w.waiters.delete(me);
  }
}

/** Give a reserved slot back (nothing was sent with it). */
function releaseMailboxSlot(accountId, slot) {
  const w = mailboxWindow.get(accountId);
  const i = w ? w.times.lastIndexOf(slot) : -1;
  if (i >= 0) w.times.splice(i, 1);
  const key = `${accountId}|${slot}`;
  const held = sharedSlots.get(key);
  sharedSlots.delete(key);
  if (!held) return;
  releaseSharedSlot(accountId, held.token);
  // Nothing was sent: the mailbox keeps its schedule (the slot is free
  // again at its original due time) and the campaign keeps its turn.
  if (w && w.nextDue === held.dueSet) w.nextDue = held.duePrev;
  if (w && w.lastServed.get(held.campaignId) === held.servedAt) {
    if (held.servedPrev === undefined) w.lastServed.delete(held.campaignId);
    else w.lastServed.set(held.campaignId, held.servedPrev);
  }
  // Nothing was sent: the campaign's spacing isn't used up either.
  if (held.gate && held.gate.last === held.gateAt) held.gate.last = held.gatePrev;
}

/** The slot was used for a real send: forget its release token. */
function commitMailboxSlot(accountId, slot) {
  sharedSlots.delete(`${accountId}|${slot}`);
}

// Long waits are chopped into chunks so a deleted campaign / raised cap /
// fixed password is noticed quickly.
const MAX_WAIT_CHUNK_MS = Number(process.env.MAX_WAIT_CHUNK_MS) || 5 * 60_000;
const capWait = (ms) => Math.max(5_000, Math.min(ms, MAX_WAIT_CHUNK_MS));

/**
 * Take one of this mailbox's daily sends (atomic, shared by every campaign
 * and worker). At the limit it throws an account-level error, so the
 * recipient goes back to "pending" — never "failed" — and is sent after
 * the daily reset.
 */
async function reserveDailySend(account) {
  const { cap, providerLabel } = await getAccountCap(Number(account.id));
  const r = await tryReserveAccountSend(Number(account.id), cap);
  if (!r.ok) {
    throw Object.assign(
      new Error(
        `Daily limit reached for ${account.email} (${providerLabel}: ` +
          `${cap}/day) — resumes after the daily reset`,
      ),
      { accountPaused: true, dailyLimitReached: true, accountId: account.id },
    );
  }
  return r;
}

/* ═══════════════════════════════════════════════════════════════════════════
   SECTION 1 — GLOBAL DAILY LIMIT HELPERS
   ─────────────────────────────────────────────────────────────────────────
   Business rules:
   • Max 5 000 emails per user per "day"
   • A "day" starts at 17:00 (5 PM) and ends at 16:59:59 the following day
   • Emails are only delivered between 17:00 → 04:59 (5 PM → 5 AM)
   • Outside that window the sender pauses and polls until 17:00 resumes
═══════════════════════════════════════════════════════════════════════════ */

export const DAILY_LIMIT = Number(process.env.DAILY_SEND_LIMIT) || 6500;

/**
 * Returns a stable Redis key for the current "day bucket".
 * The bucket starts at 17:00 local time.
 * @param {number|string} userId
 * @returns {string}
 */
export function getTodayKey(userId) {
  // Same (time-zone-independent) window as every other daily count.
  const dateLabel = getSendingDayStart().toISOString().split("T")[0];
  return `mail_limit:${userId}:${dateLabel}`;
}

// The 5 PM → 5 PM sending window (shared with the per-mailbox caps, so
// company totals and mailbox totals always refer to the same day).
const getTodayStart = getSendingDayStart;

/* ── Daily-count cache ─────────────────────────────────────────────────────
   getDailyCount() used to run a SUM aggregate for every batch of every
   account, plus on every create/send request and every 5-second banner
   poll. The value only needs to be approximately current (the limit is
   5 000/day), so it is cached per process for a few seconds and bumped
   locally as this process records sends.                                  */
const DAILY_COUNT_TTL_MS = Number(process.env.DAILY_COUNT_TTL_MS) || 10_000;
const dailyCountCache = new Map(); // userId → { bucket, count, at }
const dailyCountInflight = new Map();

/**
 * How many emails this user has sent in the current 5 PM → 5 PM bucket.
 * @param {string} userId
 * @param {{ fresh?: boolean }} [opts]  fresh=true bypasses the cache
 * @returns {Promise<number>}
 */
export async function getDailyCount(userId, { fresh = false } = {}) {
  const start = getTodayStart();
  const bucket = start.getTime();
  const cached = dailyCountCache.get(userId);

  if (
    !fresh &&
    cached &&
    cached.bucket === bucket &&
    Date.now() - cached.at < DAILY_COUNT_TTL_MS
  ) {
    return cached.count;
  }

  const key = `${userId}|${bucket}`;
  if (dailyCountInflight.has(key)) return dailyCountInflight.get(key);

  const p = (async () => {
    try {
      const result = await prisma.dailyEmailLog.aggregate({
        _sum: { count: true },
        where: { userId, sentAt: { gte: start } },
      });
      // Include sends buffered in this process but not flushed yet.
      const count = (result._sum.count || 0) + pendingDailyFor(userId, bucket);
      dailyCountCache.set(userId, { bucket, count, at: Date.now() });
      return count;
    } finally {
      dailyCountInflight.delete(key);
    }
  })();

  dailyCountInflight.set(key, p);
  return p;
}

/* ── Buffered DailyEmailLog writes ─────────────────────────────────────────
   Every successful send used to UPSERT the same (userId, bucket) row. With
   many accounts sending for one user, that single row was the most
   contended row in the database. Sends are now counted in memory and
   flushed as ONE upsert per user every few seconds (and on shutdown).    */
const DAILY_FLUSH_MS = Number(process.env.DAILY_LOG_FLUSH_MS) || 5_000;
const dailyBuffer = new Map(); // `${userId}|${bucketMs}` → { userId, bucketStart, userName, empId, count }
let dailyFlushTimer = null;
let dailyFlushing = null;

function pendingDailyFor(userId, bucket) {
  const entry = dailyBuffer.get(`${userId}|${bucket}`);
  return entry ? entry.count : 0;
}

function recordDailySend(campaign) {
  const bucketStart = getTodayStart();
  const bucket = bucketStart.getTime();
  const key = `${campaign.userId}|${bucket}`;

  const entry = dailyBuffer.get(key) || {
    userId: campaign.userId,
    bucketStart,
    userName: campaign.user?.name || "Unknown",
    empId: campaign.user?.empId || "N/A",
    count: 0,
  };
  entry.count += 1;
  dailyBuffer.set(key, entry);

  const cached = dailyCountCache.get(campaign.userId);
  if (cached && cached.bucket === bucket) cached.count += 1;

  if (!dailyFlushTimer) {
    dailyFlushTimer = setTimeout(() => {
      dailyFlushTimer = null;
      flushDailyLog().catch((err) =>
        console.error("⚠️ Daily log flush failed (will retry):", err.message),
      );
    }, DAILY_FLUSH_MS);
    dailyFlushTimer.unref?.();
  }
}

/**
 * Write buffered send counts to DailyEmailLog. Safe to call any time;
 * failed entries are put back into the buffer and retried on the next flush.
 * Exported so worker.js can flush on shutdown.
 */
export async function flushDailyLog() {
  if (dailyFlushing) return dailyFlushing;
  if (dailyBuffer.size === 0) return;

  const entries = [...dailyBuffer.values()];
  dailyBuffer.clear();

  dailyFlushing = (async () => {
    for (const e of entries) {
      try {
        await prisma.dailyEmailLog.upsert({
          where: { userId_sentAt: { userId: e.userId, sentAt: e.bucketStart } },
          update: { count: { increment: e.count } },
          create: {
            userId: e.userId,
            userName: e.userName,
            empId: e.empId,
            count: e.count,
            sentAt: e.bucketStart,
          },
          select: { id: true },
        });
      } catch (err) {
        // Put it back so the count isn't lost.
        const key = `${e.userId}|${e.bucketStart.getTime()}`;
        const cur = dailyBuffer.get(key);
        if (cur) cur.count += e.count;
        else dailyBuffer.set(key, e);
        if (!dailyFlushTimer) {
          dailyFlushTimer = setTimeout(() => {
            dailyFlushTimer = null;
            flushDailyLog().catch(() => {});
          }, DAILY_FLUSH_MS * 2);
          dailyFlushTimer.unref?.();
        }
        throw err;
      }
    }
  })();

  try {
    await dailyFlushing;
  } finally {
    dailyFlushing = null;
  }
}

/**
 * Returns milliseconds until the next 17:00 (5 PM) reset.
 * @returns {number}
 */
export function msUntilNextWindow() {
  return msUntilNextSendingDay();
}

/* ═══════════════════════════════════════════════════════════════════════════
   SECTION 2 — UTILITY HELPERS
═══════════════════════════════════════════════════════════════════════════ */

// DNS lookups were repeated for every follow-up email. Cache per host.
const smtpIpCache = new Map(); // host → { ip, at }
const SMTP_IP_TTL_MS = 10 * 60 * 1000;

async function getSmtpIp(host) {
  if (!host) return "unknown";
  const hit = smtpIpCache.get(host);
  if (hit && Date.now() - hit.at < SMTP_IP_TTL_MS) return hit.ip;
  let ip = "unknown";
  try {
    ip = (await dns.lookup(host)).address;
  } catch {
    /* keep "unknown" */
  }
  smtpIpCache.set(host, { ip, at: Date.now() });
  return ip;
}

/**
 * Deterministic RFC 5322 Message-ID for a campaign recipient.
 *   • Lets the IMAP sync recognise (and skip) the Sent-folder copy of a
 *     campaign email instead of downloading and storing it a second time.
 *   • Gives follow-ups a real In-Reply-To target so mail clients thread them.
 *   • Keeps EmailMessage.upsert idempotent across retries.
 */
function buildCampaignMessageId(campaignId, recipientId, fromEmail) {
  const domain =
    String(fromEmail || "")
      .split("@")[1]
      ?.toLowerCase() || "abacco.local";
  return `<campaign-${campaignId}-${recipientId}@${domain}>`;
}

const CAMPAIGN_HEADER = "X-Abacco-Campaign";

function shuffle(arr) {
  return [...arr].sort(() => Math.random() - 0.5);
}

function distribute(items, total) {
  const result = [];
  let index = 0;
  for (let i = 0; i < total; i++) {
    result.push(items[index % items.length]);
    index++;
  }
  return shuffle(result);
}

function buildFollowupHtml({
  followUpBody,
  originalBody,
  from,
  to,
  sentAt,
  subject,
  baseColor,
}) {
  return `
<div style="font-family: Calibri, sans-serif;">
      <div>
        ${followUpBody}
      </div>

      <br />
      <hr style="border:none;border-top:1px solid #ccc;margin:16px 0;" />

      <div style="font-size:14px; line-height:1.5; color:#000000;">
        <b>From:</b> ${from}<br/>
        <b>Sent:</b> ${sentAt}<br/>
        <b>To:</b> ${to}<br/>
        <b>Subject:</b> ${subject}
      </div>

      <br />

      <div style="margin:0; padding-left:10px; border-left:3px solid #cccccc; color:#000000; font-family:Calibri,sans-serif; font-size:14px; line-height:1.6;">
        ${originalBody || ""}
      </div>

    </div>
  `;
}

function buildSignature(account, senderRole, baseStyles = {}) {
  const name = account.senderName || account.email?.split("@")[0] || "Sender";

  const role = senderRole?.trim() || "Marketing Analyst";
  const sigColor = baseStyles.color || "#000000";
  const sigFont = baseStyles.fontFamily || "Calibri, sans-serif";
  const sigSize = baseStyles.fontSize || "16px";

  return `
    <div style="margin-top:16px; font-family:${sigFont}; font-size:${sigSize}; line-height:1.6; color:${sigColor};">
      <span style="color:${sigColor}; font-weight:bold;">Regards,</span>
      <br/>
      <span style="color:${sigColor}; font-weight:bold;">${name} - ${role}</span>
    </div>
  `;
}

function extractBodyContent(fullHtml) {
  if (!fullHtml) return "";

  try {
    let html = fullHtml
      .replace(/<!--\[if[^\]]*\]>[\s\S]*?<!\[endif\]-->/gi, "")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "");

    const bodyMatch = html.match(/<body[^>]*>([\s\S]*)<\/body>/i);
    const bodyContent = bodyMatch ? bodyMatch[1] : html;

    const wrapperRegex =
      /<div[^>]+style\s*=\s*["'][^"']*font-family[^"']*["'][^>]*>/i;
    const wrapperMatch = bodyContent.match(wrapperRegex);

    if (wrapperMatch) {
      const openTag = wrapperMatch[0];
      const startIdx = bodyContent.indexOf(openTag);
      const innerStart = startIdx + openTag.length;

      let depth = 1;
      let pos = innerStart;
      while (pos < bodyContent.length && depth > 0) {
        const nextOpen = bodyContent.indexOf("<div", pos);
        const nextClose = bodyContent.indexOf("</div>", pos);
        if (nextClose === -1) break;
        if (nextOpen !== -1 && nextOpen < nextClose) {
          depth++;
          pos = nextOpen + 4;
        } else {
          depth--;
          if (depth === 0) {
            const inner = bodyContent.substring(innerStart, nextClose).trim();
            return inner || bodyContent.substring(innerStart, nextClose).trim();
          }
          pos = nextClose + 6;
        }
      }
    }

    return bodyContent.trim();
  } catch (err) {
    console.error("extractBodyContent error:", err.message);
    try {
      return fullHtml
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s{2,}/g, " ")
        .trim();
    } catch {
      return "";
    }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
const sleepMs = sleep;

// Emails per HOUR per mailbox, by provider. This is the only per-mailbox
// limit: it refills every hour and never stops a campaign. The only daily
// limit is the company-wide DAILY_LIMIT (6 500). A limit picked on the
// Create Campaign screen overrides these for that campaign.
export const PROVIDER_HOURLY_LIMITS = Object.freeze({
  gmail: 40,
  gsuite: 150,
  rediff: 30,
  yahoo: 10,
});
// Any provider not listed above (override with DEFAULT_HOURLY_LIMIT).
export const DEFAULT_HOURLY_LIMIT =
  Number(process.env.DEFAULT_HOURLY_LIMIT) || 10;

export function getDefaultHourlyLimit(provider = "") {
  const p = String(provider || "")
    .toLowerCase()
    .trim();
  if (PROVIDER_HOURLY_LIMITS[p]) return PROVIDER_HOURLY_LIMITS[p];
  if (p.includes("workspace") || p.includes("gsuite") || p.includes("g-suite"))
    return PROVIDER_HOURLY_LIMITS.gsuite;
  if (p.includes("gmail")) return PROVIDER_HOURLY_LIMITS.gmail;
  if (p.includes("rediff")) return PROVIDER_HOURLY_LIMITS.rediff;
  if (p.includes("yahoo")) return PROVIDER_HOURLY_LIMITS.yahoo;
  return DEFAULT_HOURLY_LIMIT;
}

function getLimit(provider = "", accountId = null, customLimits = {}) {
  const custom = Number(accountId && customLimits?.[accountId]);
  if (Number.isFinite(custom) && custom > 0) return custom;
  return getDefaultHourlyLimit(provider);
}

function getDomainLabel(email = "") {
  const domain = email.split("@")[1]?.toLowerCase() || "";
  if (domain.includes("gmail")) return "gmail";
  if (domain.includes("yahoo")) return "yahoo";
  if (domain.includes("outlook") || domain.includes("hotmail"))
    return "outlook";
  return domain.split(".")[0] || "client";
}

function normalizeHtmlForEmail(html) {
  if (!html) return html;

  let cleaned = html.trim();

  cleaned = cleaned.replace(/font-size:\s*(\d+)pt/gi, (match, size) => {
    const pxSize = Math.round(parseFloat(size) * 1.333);
    return `font-size:${pxSize}px`;
  });

  cleaned = cleaned.replace(/<font([^>]*)>/gi, (match, attributes) => {
    const colorMatch = attributes.match(/color="([^"]*)"/i);
    const color = colorMatch ? `color:${colorMatch[1]};` : "";
    const otherAttrs = attributes.replace(/color="([^"]*)"/gi, "");
    return `<span style="${color}${otherAttrs}">`;
  });
  cleaned = cleaned.replace(/<\/font>/gi, "</span>");

  cleaned = cleaned.replace(/<div>\s*<\/div>/gi, "");
  cleaned = cleaned.replace(/<div><br><\/div>/gi, "<br>");
  cleaned = cleaned.replace(/(<br\s*\/?>\s*){2,}/gi, "<br>");

  cleaned = cleaned.replace(
    /<p([^>]*)>/gi,
    '<p$1 style="margin:0; padding:0; mso-margin-top-alt:0; mso-margin-bottom-alt:0; line-height:1.4;">',
  );

  return cleaned;
}

function extractBaseStyles(html) {
  const fontFamilyMatch = html.match(/font-family:\s*([^;}"']+)/i);
  const fontSizeMatch = html.match(/font-size:\s*([^;}"']+)/i);

  const UNSAFE = new Set([
    "#fff",
    "#ffffff",
    "white",
    "transparent",
    "inherit",
    "",
  ]);
  let color = "#000000";

  const wrapperDivMatch = html.match(/^\s*<div[^>]*style="([^"]*)"/i);
  if (wrapperDivMatch) {
    const styleStr = wrapperDivMatch[1];
    const colorInDiv = styleStr.match(/\bcolor:\s*(#[0-9a-fA-F]{3,6})/i);
    if (colorInDiv) {
      const c = colorInDiv[1].trim();
      if (!UNSAFE.has(c.toLowerCase())) color = c;
    }
  }

  if (color === "#000000") {
    const fontTagColor = html.match(/<font[^>]*\bcolor="(#[0-9a-fA-F]{3,6})"/i);
    if (fontTagColor) {
      const c = fontTagColor[1].trim();
      if (!UNSAFE.has(c.toLowerCase())) color = c;
    }
  }

  if (color === "#000000") {
    const spanColor = html.match(
      /<span[^>]*style="[^"]*\bcolor:\s*(#[0-9a-fA-F]{3,6})/i,
    );
    if (spanColor) {
      const c = spanColor[1].trim();
      if (!UNSAFE.has(c.toLowerCase())) color = c;
    }
  }

  return {
    fontFamily: fontFamilyMatch
      ? fontFamilyMatch[1].trim()
      : "Calibri, sans-serif",
    fontSize: fontSizeMatch ? fontSizeMatch[1].trim() : "15px",
    color,
  };
}

const MAX_BATCH_SIZE = 10;
// Claim only as many rows as will be sent within about this window. Rows
// sit in "processing" until they are sent, and worker.js's recovery sweep
// resets rows that have been "processing" for 3 minutes — so a batch must
// never wait longer than that. At 180 s/email this claims 1 row at a time.
const CLAIM_WINDOW_MS = 60_000;
const EMAIL_FORMAT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/* ═══════════════════════════════════════════════════════════════════════════
   GLOBAL CONCURRENCY CAP

   One module-level limiter shared by every account of every campaign in
   this process. A slot is held ONLY while doing database/SMTP work:

     • claiming the next batch         (a few queries)
     • sending ONE email + its writes  (one SMTP call + ~3 queries)

   The pacing sleep between emails (up to several minutes per email at
   safe Gmail rates) happens OUTSIDE the slot. Previously the sleep ran
   inside the slot, so 6 slots × 10 emails × 180 s meant every other
   account sat idle for up to 30 minutes waiting for a turn.

   Tune with ACCOUNT_CONCURRENCY. Each slot uses at most one DB connection
   at a time, so keep it ≤ PRISMA_POOL_SIZE - 2.
═══════════════════════════════════════════════════════════════════════════ */
// How many mailboxes may be inside a DB/SMTP step at the same time.
// 4 was too few (mailboxes queued); 50 was too many for the worker's small
// DB pool — sends grabbed every connection, the IMAP reply sync timed out
// waiting for one, and the worker paused ALL background jobs (so replies
// and their notifications stopped arriving). 12 keeps every mailbox moving
// (~6 emails/second, far above the 5 000/day limit) and leaves connections
// free for reply sync.
const ACCOUNT_CONCURRENCY = Number(process.env.ACCOUNT_CONCURRENCY) || 12;
const globalAccountLimit = pLimit(ACCOUNT_CONCURRENCY);
if (process.env.PROCESS_ROLE === "worker") {
  console.log(`🎛️  Global send concurrency cap: ${ACCOUNT_CONCURRENCY}`);
}

function createTransporter(account, smtpPassword) {
  const domain = (account.email.split("@")[1] || "localhost").toLowerCase();
  const port = Number(account.smtpPort);
  return nodemailer.createTransport({
    host: account.smtpHost,
    port,
    secure: port === 465,
    name: domain,
    pool: true,
    // One connection per account: emails from one account are sent strictly
    // one after another with a pacing delay in between.
    maxConnections: 1,
    maxMessages: 50,
    auth: {
      user: account.smtpUser || account.email,
      pass: smtpPassword,
    },
    requireTLS: port === 587,
    connectionTimeout: 20_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
    tls: {
      rejectUnauthorized: false,
      minVersion: "TLSv1.2",
    },
  });
}

/**
 * Per-account-loop cache of SMTP transporters and account rows.
 * Follow-ups can send from the ORIGINAL sender account (not the one the
 * row is assigned to); previously every follow-up email loaded that
 * account from the DB and opened a brand-new pooled transporter that was
 * never closed — leaking one SMTP connection per email.
 */
function createSenderCache() {
  const accounts = new Map(); // accountId → account row
  const transporters = new Map(); // accountId → transporter

  return {
    seed(account, transporter) {
      accounts.set(account.id, account);
      transporters.set(account.id, transporter);
    },
    async get(accountId) {
      const id = Number(accountId);
      let account = accounts.get(id);
      if (account === undefined) {
        account = await prisma.emailAccount.findUnique({ where: { id } });
        accounts.set(id, account || null);
      }
      if (!account || !account.smtpHost) return null;

      let transporter = transporters.get(id);
      if (!transporter) {
        transporter = createTransporter(account, decryptPassword(account));
        transporters.set(id, transporter);
      }
      return {
        account,
        transporter,
        fromEmail: account.smtpUser || account.email,
      };
    },
    /**
     * Throw away this mailbox's transporter; the next get() builds a fresh one.
     *
     * BUG FIXED (main cause of campaigns running far past their expected
     * completion): after an SMTP timeout the old code called
     * transporter.close() but KEPT USING the same transporter. A closed
     * nodemailer pool silently ignores every later sendMail() — the promise
     * never settles — so EVERY following email from that mailbox "timed out"
     * after 20 s, used up its hourly slot, and went back to the queue
     * (eventually "Max retries (5) exceeded"). One slow connection disabled
     * the mailbox for the rest of the campaign, and the hung sends held the
     * shared concurrency slots, which slowed every other campaign and left
     * rows stuck in "processing".
     */
    invalidate(accountId) {
      const id = Number(accountId);
      const t = transporters.get(id);
      transporters.delete(id);
      if (t) {
        try {
          t.close();
        } catch {
          /* already closed */
        }
      }
    },
    closeAll() {
      for (const t of transporters.values()) {
        try {
          t.close();
        } catch {
          /* already closed */
        }
      }
      transporters.clear();
      accounts.clear();
    },
  };
}

function decryptPassword(account) {
  return resolveSecret(account.encryptedPass);
}

export async function resolveOriginalCampaignId(startId) {
  let currentId = startId;
  const MAX_LEVELS = 10;

  for (let level = 0; level < MAX_LEVELS; level++) {
    const ancestor = await prisma.campaign.findUnique({
      where: { id: currentId },
      select: { id: true, sendType: true, parentCampaignId: true },
    });

    if (!ancestor) break;
    if (ancestor.sendType !== "followup" || !ancestor.parentCampaignId) break;

    currentId = ancestor.parentCampaignId;
  }

  return currentId;
}

function buildNormalEmailHtml(body, signature, baseStyles, footerHtml = "") {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <style>
    body { margin:0; padding:0; }
    table { border-collapse: collapse; }
    p { margin:0 !important; padding:0 !important; line-height:1.6 !important; }
    div { margin:0; padding:0; }
    .ExternalClass p { margin:0 !important; }
  </style>
  <!--[if mso]>
  <style>
    p { margin:0 !important; line-height:1.6 !important; }
  </style>
  <![endif]-->
</head>
<body style="margin:0; padding:0; background-color:#ffffff;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"
    style="border-collapse:collapse; background-color:#ffffff;">
    <tr>
      <td style="padding-top:15px; background-color:#ffffff;">
        <div style="
          font-family:${baseStyles.fontFamily};
          font-size:${baseStyles.fontSize};
          color:${baseStyles.color};
          line-height:1.4;
          mso-line-height-rule:exactly;
        ">
          ${body}
          ${signature}
          ${footerHtml}
        </div>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/* ═══════════════════════════════════════════════════════════════════════════
   SECTION 3 — RETRY / ERROR HELPERS
═══════════════════════════════════════════════════════════════════════════ */

// Max number of times a single recipient may be bounced back to "pending"
// after a temporary/unclassified error before we give up and mark it failed.
// Exported so server.js's stuck-email recovery job uses the same budget
// instead of a separate, inconsistent cap on the same retryCount field.
export const MAX_TRANSIENT_RETRIES = 5;

/**
 * Permanent (non-retryable) failures: invalid/nonexistent recipients, hard
 * bounces, and auth/config problems. These should be marked "failed"
 * immediately — retrying them just wastes time and SMTP connections.
 */
function isPermanentError(err) {
  const msg = (err.message || "").toLowerCase();
  const code = err.responseCode || err.code;

  // Any SMTP 5xx reply is a hard bounce / permanent rejection by definition.
  if (typeof code === "number" && code >= 500 && code < 600) return true;

  return (
    /\b55[0-9]\b/.test(msg) || // 550, 551, 553, 554...
    msg.includes("no such user") ||
    msg.includes("user unknown") ||
    msg.includes("user not found") ||
    msg.includes("mailbox not found") ||
    msg.includes("mailbox unavailable") ||
    msg.includes("recipient address rejected") ||
    msg.includes("address rejected") ||
    msg.includes("recipient rejected") ||
    msg.includes("does not exist") ||
    msg.includes("invalid recipient") ||
    msg.includes("invalid mailbox") ||
    msg.includes("no mailbox") ||
    msg.includes("relay access denied") ||
    msg.includes("authentication failed") ||
    msg.includes("invalid login") ||
    msg.includes("invalid credentials") ||
    msg.includes("bad credentials") ||
    msg.includes("eauth") ||
    msg.includes("invalid address") ||
    msg.includes("daily user sending limit exceeded")
  );
}

/**
 * Temporary / transient failures: worth retrying (timeouts, rate limiting,
 * dropped connections, SMTP 4xx soft bounces). Anything that is neither
 * clearly permanent nor clearly temporary is treated as temporary by default
 * — an unrecognized error is far more likely to be a transient blip than an
 * invalid address, and MAX_TRANSIENT_RETRIES keeps it from retrying forever.
 */
function isTemporaryError(err) {
  if (isPermanentError(err)) return false;

  const msg = (err.message || "").toLowerCase();
  const code = err.responseCode || err.code;

  if (typeof code === "number" && code >= 400 && code < 500) return true;

  // Recognized transient patterns (kept mainly for logging/clarity — see
  // the docstring above: anything NOT matched by isPermanentError already
  // falls through to `true` below, since an unrecognized error is far more
  // likely to be a transient blip than a bad address).
  void msg; // msg still useful if extending the pattern list below
  return true;
}

/**
 * Sends via sendFn, retrying transient failures with exponential backoff.
 * Each attempt gets its own timeout (rather than one timeout wrapped around
 * every retry), so a slow attempt doesn't eat the whole retry budget.
 * Permanent errors (bad recipient, auth failure, etc.) fail fast — no point
 * retrying those.
 */
/**
 * The PROVIDER refused because this ACCOUNT hit a sending limit (e.g. Gmail
 * "550 5.4.5 Daily user sending quota exceeded"). The recipient is fine —
 * the account must rest. Checked before isPermanentError(), which would
 * otherwise fail every remaining recipient with a 5xx.
 */
const QUOTA_RE =
  /(5\.4\.5|sending (quota|limit)|user sending quota|daily (user )?sending|too many (messages|emails|recipients)|message rate limit|rate[- ]limit(ed)?|4\.7\.28|exceeded (the )?(daily|hourly|sending) (limit|quota))/i;

export function isQuotaError(err) {
  const text = `${err?.response || ""} ${err?.message || ""}`;
  return QUOTA_RE.test(text);
}

/** The account's own login/config is broken — no recipient can succeed. */
export function isAccountAuthError(err) {
  const text =
    `${err?.code || ""} ${err?.response || ""} ${err?.message || ""}`.toLowerCase();
  return (
    err?.code === "EAUTH" ||
    /\b(eauth|authentication failed|invalid login|invalid credentials|bad credentials|username and password not accepted|application-specific password required|535[ -]5\.7\.8)\b/.test(
      text,
    ) ||
    text.includes("stored password uses the v2 format")
  );
}

const QUOTA_PAUSE_HOURS = Number(process.env.QUOTA_PAUSE_HOURS) || 24; // legacy, unused
// Provider said "slow down" (421 / 4.7.28 / rate limited): short rest.
// Every mailbox problem (provider limit, "daily limit exceeded", login
// failure, connection trouble) is retried after RETRY_EVERY_MIN minutes.
// The only long wait in the system is the company-wide 5 000/day limit.
const RETRY_EVERY_MS = (Number(process.env.RETRY_EVERY_MIN) || 2) * 60_000;
const RATE_LIMIT_COOLDOWN_MS = RETRY_EVERY_MS;
// Provider said the mailbox's quota is used up: retry after this (max 1 h).
const QUOTA_COOLDOWN_MS = RETRY_EVERY_MS;
// Login failed: retry this often (so a fixed password resumes by itself).
// Not shorter: "Too many bad auth attempts" gets worse with fast retries.
const AUTH_RETRY_MS = RETRY_EVERY_MS;
/* ── Provider refusals: wait longer after each refusal in a row ────────────
   BUG FIXED — "Waiting … slowed down by the provider. Next mailbox resumes
   at 10:31 pm" → 10:34 → 10:37 …: when Gmail/Outlook refused a mailbox
   ("421 4.7.28 unusual rate", "550 5.4.5 daily user sending limit
   exceeded" …), the worker rested it for only 2 minutes, tried again, was
   refused again, rested 2 more minutes — forever. Every refusal pushed the
   resume time 2–3 minutes forward, nothing was sent, and hammering the
   provider every few minutes keeps its block in place (Google explicitly
   says to slow down after 4.7.28).
   Now each further refusal in a row waits longer, and a "daily limit" refusal
   starts with a long wait. The streak resets as soon as the mailbox sends
   successfully, so a one-off "slow down" still only costs 2 minutes.     */
const minutesList = (env, dflt) =>
  String(process.env[env] || dflt)
    .split(",")
    .map((m) => Number(m.trim()) * 60_000)
    .filter((ms) => ms > 0);
const RATE_LIMIT_BACKOFF_MS = minutesList(
  "PROVIDER_RETRY_BACKOFF_MIN",
  `${RETRY_EVERY_MS / 60_000},5,10,20,40,60`,
);
const DAILY_QUOTA_BACKOFF_MS = minutesList(
  "DAILY_QUOTA_RETRY_BACKOFF_MIN",
  "30,60,120,180",
);
const STREAK_FORGET_MS = 6 * 60 * 60_000; // an old streak no longer counts
const refusalStreaks = new Map(); // accountId → { count, firstAt, lastAt }

const fmtIst = (ms) =>
  new Date(ms).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "numeric",
    minute: "2-digit",
  });

/** Count one more provider refusal; returns { waitMs, count, firstAt }. */
function nextProviderBackoff(accountId, daily) {
  const id = Number(accountId);
  const now = Date.now();
  let s = refusalStreaks.get(id);
  if (!s || now - s.lastAt > STREAK_FORGET_MS) s = { count: 0, firstAt: now };
  s.count += 1;
  s.lastAt = now;
  refusalStreaks.set(id, s);
  const steps = daily ? DAILY_QUOTA_BACKOFF_MS : RATE_LIMIT_BACKOFF_MS;
  const waitMs = steps[Math.min(s.count - 1, steps.length - 1)] || RETRY_EVERY_MS;
  return { waitMs, count: s.count, firstAt: s.firstAt };
}

/** The mailbox sent successfully: the provider accepts it again. */
function clearRefusalStreak(accountId) {
  refusalStreaks.delete(Number(accountId));
}

/** After a restart, pick the streak back up from the saved reason. */
function restoreRefusalStreak(accountId, reason, untilMs) {
  const id = Number(accountId);
  if (refusalStreaks.has(id)) return;
  const m = /refused (\d+)× in a row/.exec(String(reason || ""));
  if (!m || !untilMs || Date.now() - untilMs > STREAK_FORGET_MS) return;
  refusalStreaks.set(id, { count: Number(m[1]), firstAt: untilMs, lastAt: untilMs });
}

// A single recipient refused this many times while its mailbox keeps
// sending other emails is skipped (marked failed) — see processRecipient.
const ROW_REFUSAL_LIMIT = Number(process.env.ROW_REFUSAL_LIMIT) || 3;

/** Refusal count/start of a row from its "Waiting (refused N× since …)" error. */
export function nextRowRefusal(error) {
  const m = /^Waiting \(refused (\d+)× since ([^)]+)\)/.exec(String(error || ""));
  const since = m ? Date.parse(m[2]) : NaN;
  return m && Number.isFinite(since)
    ? { count: Number(m[1]) + 1, since }
    : { count: 1, since: Date.now() };
}

// Only these mean the mailbox is done for the whole day.
const DAILY_QUOTA_RE =
  /(5\.4\.5|user sending quota|daily (user )?sending|exceeded (the )?daily (limit|quota))/i;
// How often a loop waiting on a paused account re-checks it.
const PAUSED_RECHECK_MS =
  Number(process.env.PAUSED_ACCOUNT_RECHECK_MS) || 60_000;
// How often a mailbox that hit its daily cap re-checks (in case an admin
// raises the cap before the window resets).
const CAP_RECHECK_MS = Number(process.env.CAP_RECHECK_MS) || 15 * 60_000;

/* ── Account pause cache ──────────────────────────────────────────────── */
const PAUSE_TTL_MS = Number(process.env.ACCOUNT_PAUSE_CACHE_MS) || 15_000;
const pauseCache = new Map(); // accountId → { paused, reason, at }
onAccountPauseChange((accountId) => {
  if (accountId === null || accountId === undefined) pauseCache.clear();
  else pauseCache.delete(Number(accountId));
});

async function getAccountPause(accountId) {
  const hit = pauseCache.get(accountId);
  if (hit && Date.now() - hit.at < PAUSE_TTL_MS) return hit;
  const row = await prisma.emailAccount.findUnique({
    where: { id: accountId },
    select: {
      sendingPausedAt: true,
      sendingPausedReason: true,
      sendingPausedUntil: true,
      sendingCooldownUntil: true,
      sendingCooldownReason: true,
    },
  });
  const expired =
    row?.sendingPausedUntil && row.sendingPausedUntil <= new Date();
  // Mailbox "pauses" are no longer used: a mailbox is never paused, only
  // given a short automatic cooldown (below). Old pause flags are ignored.
  void expired;
  const value = { paused: false, reason: null, at: Date.now() };
  pauseCache.set(accountId, value);

  // A cooldown saved by a previous worker run is honoured after a restart.
  const cd = row?.sendingCooldownUntil;
  if (cd && String(row.sendingCooldownReason || "").startsWith("QUOTA_EXHAUSTED"))
    restoreRefusalStreak(accountId, row.sendingCooldownReason, cd.getTime());
  if (cd && cd > new Date() && !accountStateCache.has(Number(accountId))) {
    const [kind] = String(row.sendingCooldownReason || "COOLDOWN").split(":");
    accountStateCache.set(Number(accountId), {
      status: ACCOUNT_STATES[kind] || ACCOUNT_STATES.COOLDOWN,
      until: cd.getTime(),
      reason: row.sendingCooldownReason,
    });
  }
  return value;
}

async function pauseForAccountError(accountId, err) {
  const detail = String(err?.response || err?.message || "").slice(0, 160);
  if (isAccountAuthError(err)) {
    // No automatic resume: the password has to be fixed first.
    await pauseAccount(accountId, `Login failed: ${detail}`, 0).catch(() => {});
  } else {
    await pauseAccount(
      accountId,
      `Provider sending limit: ${detail}`,
      QUOTA_PAUSE_HOURS,
    ).catch(() => {});
  }
  pauseCache.set(accountId, {
    paused: true,
    reason: "account",
    at: Date.now(),
  });
}

/** Plain-text alternative part (improves deliverability). */
function toPlainText(html) {
  if (!FEATURES.textAlternative) return undefined;
  try {
    return htmlToText(html, {
      wordwrap: 100,
      selectors: [
        { selector: "img", format: "skip" },
        { selector: "style", format: "skip" },
        { selector: "a", options: { hideLinkHrefIfSameAsText: true } },
      ],
    });
  } catch {
    return undefined;
  }
}

// One SMTP attempt (connect + TLS + auth + DATA). A brand-new Gmail
// connection can take several seconds; 30 s avoids false timeouts while the
// whole send (3 attempts) still stays well inside the 3-minute stuck sweep.
const SMTP_ATTEMPT_TIMEOUT_MS =
  Number(process.env.SMTP_ATTEMPT_TIMEOUT_MS) || 30_000;

async function sendWithRetry(
  sendFn,
  {
    retries = 3,
    attemptTimeoutMs = 20000,
    transporter = null,
    onTimeout = null,
  } = {},
) {
  let lastError;

  for (let i = 1; i <= retries; i++) {
    let timer;
    let timedOut = false;

    try {
      const sendPromise = Promise.resolve().then(() => sendFn());

      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;

          const timeoutError = new Error(
            `SMTP attempt timed out after ${attemptTimeoutMs}ms`,
          );

          timeoutError.code = "ETIMEDOUT";
          timeoutError.smtpTimeout = true;

          reject(timeoutError);
        }, attemptTimeoutMs);
      });

      return await Promise.race([sendPromise, timeoutPromise]);
    } catch (err) {
      lastError = err;

      console.warn(`⚠️ SMTP attempt ${i}/${retries} failed: ${err.message}`);

      /*
       * If the timeout won the race, sendMail() itself may still be
       * running in the background because Promise.race() cannot cancel
       * an already-running promise.
       *
       * Do not immediately start another SMTP attempt on the same
       * potentially stuck pooled connection.
       */
      if (timedOut) {
        console.error(
          `⏱️ SMTP attempt ${i}/${retries} timed out — ` +
            `connection may still be busy`,
        );

        /*
         * Replace the transporter so the NEXT email gets a fresh
         * connection. (Only closing it was the bug: a closed pool never
         * sends again — see createSenderCache().invalidate.)
         */
        if (onTimeout) {
          try {
            onTimeout();
          } catch (e) {
            console.warn(`⚠️ Could not reset SMTP transporter: ${e.message}`);
          }
        } else if (transporter) {
          try {
            transporter.close();
          } catch (closeErr) {
            console.warn(
              `⚠️ Failed to close SMTP transporter after timeout: ` +
                `${closeErr.message}`,
            );
          }
        }
        // BUG FIXED: retrying here could send a SECOND real email in the
        // same pacing slot (the timed-out sendMail may still deliver).
        // Give up this attempt; the recipient goes back to the queue and
        // is retried in a later slot, so the interval is still respected.
        throw err;
      }

      /*
       * These errors should not be retried because they indicate an
       * account/quota/permanent recipient problem.
       */
      if (
        isQuotaError(err) ||
        isAccountAuthError(err) ||
        isPermanentError(err)
      ) {
        throw err;
      }

      /*
       * No more attempts.
       */
      if (i >= retries) {
        break;
      }

      /*
       * Exponential backoff:
       * attempt 1 → 2s
       * attempt 2 → 4s
       * attempt 3 → stop
       */
      const backoff = Math.min(2000 * 2 ** (i - 1), 15000);

      console.log(
        `🔄 SMTP retry ${i + 1}/${retries} in ` +
          `${Math.ceil(backoff / 1000)}s`,
      );

      await sleep(backoff);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  throw lastError;
}

/* ═══════════════════════════════════════════════════════════════════════════
   SECTION 4 — PER-ACCOUNT SEND LOOP

   For each account:
     loop
       [slot] check campaign status + daily limit, count pending,
              atomically CLAIM the next few rows (pending → processing)
       for each claimed row
         [slot] heartbeat → send one email → mark sent/failed
         sleep pacing delay (outside the slot)
═══════════════════════════════════════════════════════════════════════════ */

const CAMPAIGN_VERBOSE = process.env.CAMPAIGN_VERBOSE === "true";

function getControlledDelay({ limit }) {
  // The hourly limit is a HARD ceiling per mailbox.
  //
  // BUG FIXED: this used to "catch up" towards estimatedCompletion using
  // remainingTime / remainingEmails — but remainingEmails is the WHOLE
  // campaign's queue, and every mailbox applied that delay on its own. With
  // 10 mailboxes at 10/hr each mailbox actually sent ~100/hr. Providers then
  // answered with rate-limit errors, the engine locked the mailbox for 24 h,
  // and the per-mailbox daily cap was burnt in the first hour — which is
  // exactly the "campaign paused and never starts again" symptom.
  return getSendIntervalMs(limit);
}

function claimSizeFor(delayMs) {
  return Math.max(
    1,
    Math.min(
      MAX_BATCH_SIZE,
      Math.floor(CLAIM_WINDOW_MS / Math.max(delayMs, 1)),
    ),
  );
}

/* ── Campaign status cache ────────────────────────────────────────────────
   Every account of a campaign checks "is this campaign still sending?".
   One cached lookup per campaign every few seconds is plenty — a Stop
   click is honoured within STATUS_TTL_MS.                                */
const STATUS_TTL_MS = 3_000;
// After a failed lookup, don't query again for this long — serve the last
// known status instead. Without this, every waiting mailbox of every
// campaign re-queried on each wake-up during a database blip, filled the
// whole pool with `campaign.findUnique` calls, and starved the real sends
// ("Timed out fetching a new connection … heartbeat failed").
const STATUS_ERROR_BACKOFF_MS =
  Number(process.env.STATUS_ERROR_BACKOFF_MS) || 15_000;
const statusCache = new Map(); // campaignId → { status, at, failedAt }
const statusInflight = new Map(); // campaignId → Promise<status>

async function getCampaignStatus(campaignId) {
  const hit = statusCache.get(campaignId);
  const now = Date.now();
  if (hit && now - hit.at < STATUS_TTL_MS) return hit.status;
  // Recent failure: use the last known status (or re-throw if none).
  if (hit?.failedAt && now - hit.failedAt < STATUS_ERROR_BACKOFF_MS) {
    if (hit.status !== undefined) return hit.status;
    throw new Error("Campaign status unavailable (database backoff)");
  }

  // Many mailboxes asking at the same moment share ONE query.
  if (statusInflight.has(campaignId)) return statusInflight.get(campaignId);

  const p = (async () => {
    try {
      const row = await prisma.campaign.findUnique({
        where: { id: campaignId },
        select: { status: true },
      });
      const status = row?.status ?? null;
      statusCache.set(campaignId, { status, at: Date.now() });
      return status;
    } catch (err) {
      const prev = statusCache.get(campaignId);
      statusCache.set(campaignId, {
        status: prev?.status,
        at: prev?.at ?? 0,
        failedAt: Date.now(),
      });
      if (prev?.status !== undefined && isDbUnavailableError(err)) {
        return prev.status; // keep going on the last known status
      }
      throw err;
    } finally {
      statusInflight.delete(campaignId);
    }
  })();

  statusInflight.set(campaignId, p);
  return p;
}

/**
 * Claim the next rows for one account. Runs inside a global slot.
 * Determines shared-queue access based on campaign type.
 */
async function claimNextBatch({ campaignId, accountId, userId, ctx }) {
  const { account, campaign } = ctx;
  const isFollowup = campaign.sendType === "followup";

  // [0] Only the worker holding the sender lease sends (one sender total).
  if (!isSendLeader()) {
    return { reason: "not the sender", action: "stop" };
  }

  // [1] Campaign still sending?
  let status;
  try {
    status = await getCampaignStatus(campaignId);
  } catch (err) {
    return { reason: "db: campaign status", action: "wait", ms: 5000 };
  }

  if (status !== "sending") {
    return { reason: "campaign not sending", action: "stop" };
  }

  // [2] Check actually pending recipients FIRST
  let remaining = 0;
  try {
    if (isFollowup) {
      const res = await prisma.$queryRaw`
        SELECT COUNT(*)::int AS count FROM "CampaignRecipient" 
        WHERE "campaignId" = ${campaignId} AND "accountId" = ${accountId} AND "status" = 'pending'
      `;
      remaining = res[0]?.count || 0;
    } else {
      const res = await prisma.$queryRaw`
        SELECT COUNT(*)::int AS count FROM "CampaignRecipient" 
        WHERE "campaignId" = ${campaignId} AND "status" = 'pending'
      `;
      remaining = res[0]?.count || 0;
    }
  } catch (err) {
    return { reason: "db: pending count", action: "wait", ms: 5000 };
  }

  // [3] If zero remaining, stop this processor cleanly.
  if (remaining === 0) {
    return { action: "done" };
  }

  // [4] Mailbox availability. Every problem is TEMPORARY: the processor
  //     waits and retries by itself. Nothing ever needs a manual "resume".
  //     (Other mailboxes keep draining the shared queue meanwhile.)
  let pause;
  try {
    pause = await getAccountPause(accountId); // also restores saved cooldowns
  } catch (err) {
    return { reason: "db: mailbox state", action: "wait", ms: 5000 };
  }

  const state = getAccountState(accountId);
  if (state.status !== ACCOUNT_STATES.AVAILABLE) {
    if (!ctx.stateLogged) {
      console.warn(
        `⏳ [${account.email}] ${state.status} (${state.reason || "N/A"}) — ` +
          `waiting until ${new Date(state.until).toISOString()}, will retry automatically.`,
      );
      ctx.stateLogged = true;
    }
    return { reason: "mailbox cooldown", action: "wait", ms: capWait((state.until || 0) - Date.now()) };
  }
  ctx.stateLogged = false;

  if (pause.paused) {
    // Only an admin can set this (Deliverability page). Wait, don't exit.
    if (!ctx.pauseLogged) {
      console.warn(
        `⏳ [${account.email}] paused by admin (${pause.reason || "no reason"}) — waiting.`,
      );
      ctx.pauseLogged = true;
    }
    return { reason: "admin pause", action: "wait", ms: capWait(PAUSED_RECHECK_MS) };
  }
  ctx.pauseLogged = false;

  // [5] Global daily limit
  let dailyCount;
  try {
    dailyCount = await getDailyCount(userId);
  } catch (err) {
    return { reason: "db: company count", action: "wait", ms: 5000 };
  }

  if (dailyCount >= DAILY_LIMIT) {
    if (!ctx.dailyLogged) {
      console.log(
        `🚫 Company daily limit reached for user ${userId} (${dailyCount}/${DAILY_LIMIT}). ` +
          `${account.email} waits for the 5 PM reset.`,
      );
      ctx.dailyLogged = true;
    }
    return { reason: "company daily limit", action: "wait", ms: capWait(msUntilNextWindow()) };
  }
  ctx.dailyLogged = false;

  // [6] This mailbox's own daily cap
  let capRoom = Infinity;
  try {
    const [{ cap, providerLabel }, sentToday] = await Promise.all([
      getAccountCap(accountId),
      getAccountSentToday(accountId),
    ]);
    capRoom = cap - sentToday;

    if (capRoom <= 0) {
      if (!ctx.capLogged) {
        console.log(
          `📵 ${account.email} reached its daily limit ` +
            `(${providerLabel}: ${sentToday}/${cap}). Remaining emails stay ` +
            `queued and resume after the daily reset` +
            (isFollowup ? "." : " (other mailboxes keep sending)."),
        );
        ctx.capLogged = true;
      }
      return {
        reason: "mailbox daily limit",
        action: "wait",
        ms: capWait(Math.min(msUntilNextSendingDay(), CAP_RECHECK_MS)),
      };
    }
    ctx.capLogged = false;
  } catch (err) {
    return { reason: "db: mailbox cap", action: "wait", ms: 5000 };
  }

  // [7] Atomic claim (Dynamic reassignment for normal campaigns)
  try {
    ctx.delayPerEmail = getControlledDelay({ limit: ctx.limit });

    // One row per reserved hourly slot (the slot was reserved just before).
    const take = 1;
    void capRoom;

    /* BUG FIXED — one refused email blocked the whole queue: rows were
       always claimed in id order, and a row the provider refused went back
       to "pending" with the same id, so the SAME email was retried first
       every time and the others never got a turn. Now rows waiting after a
       provider refusal ("Waiting…" error) are claimed only when no fresh
       row is left — the next attempt uses a different recipient.        */
    const claimRows = (fresh) =>
      isFollowup
        ? prisma.$queryRaw`
          UPDATE "CampaignRecipient"
          SET "status" = 'processing', "updatedAt" = NOW()
          WHERE "id" IN (
            SELECT "id" FROM "CampaignRecipient"
            WHERE "campaignId" = ${campaignId} 
              AND "accountId" = ${accountId} 
              AND "status" = 'pending'
              AND (NOT ${fresh}::boolean OR "error" IS NULL OR "error" NOT LIKE 'Waiting%')
            ORDER BY "id" LIMIT ${take}
            FOR UPDATE SKIP LOCKED
          ) RETURNING "id", "email", "retryCount", "error"
        `
        : prisma.$queryRaw`
          UPDATE "CampaignRecipient"
          SET "status" = 'processing', "updatedAt" = NOW(), "accountId" = ${accountId}
          WHERE "id" IN (
            SELECT "id" FROM "CampaignRecipient"
            WHERE "campaignId" = ${campaignId} 
              AND "status" = 'pending'
              AND (NOT ${fresh}::boolean OR "error" IS NULL OR "error" NOT LIKE 'Waiting%')
            ORDER BY "id" LIMIT ${take}
            FOR UPDATE SKIP LOCKED
          ) RETURNING "id", "email", "retryCount", "error"
        `;
    let claimed = await claimRows(true);
    if (claimed.length === 0) claimed = await claimRows(false);

    if (claimed.length === 0) {
      return { reason: "no free row", action: "wait", ms: 2000 };
    }

    claimed.sort((a, b) => a.id - b.id);

    if (CAMPAIGN_VERBOSE || take > 1) {
      console.log(
        `[${account.email}] remaining=${remaining} ` +
          `delay=${(ctx.delayPerEmail / 1000).toFixed(1)}s ` +
          `claimed=${claimed.length}`,
      );
    }

    return { action: "send", batch: claimed };
  } catch (err) {
    console.error(`⚠️ [${account.email}] claim failed: ${err.message}`);
    return { reason: "db: claim failed", action: "wait", ms: 5000 };
  }
}

/** Retry a critical status write so a DB blip can't cause a re-send. */
async function writeWithRetry(fn, label, attempts = 6) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isDbUnavailableError(err)) throw err;
      await sleep(Math.min(1000 * 2 ** i, 15_000));
    }
  }
  console.error(
    `❌ ${label} failed after ${attempts} attempts:`,
    lastErr?.message,
  );
  throw lastErr;
}

/**
 * Send one claimed row. Runs inside a global slot.
 * @returns {Promise<{ outcome: "sent"|"failed"|"retry"|"skipped"|"stop"|"account_error", retryDelayMs?: number }>}
 */
async function processRecipient(recipient, ctx) {
  const { campaign } = ctx;

  // Stop honoured between emails, not only between batches.
  // Unsent rows go back to "pending" so Resume can pick them up.
  let status;

  try {
    status = await getCampaignStatus(campaign.id);
  } catch {
    // Transient DB problem. Keep processing state for now; the recovery
    // sweep can safely return the row to pending if necessary.
    status = "sending";
  }

  if (status !== "sending") {
    await prisma.campaignRecipient
      .updateMany({
        where: {
          id: recipient.id,
          status: "processing",
        },
        data: {
          status: "pending",
          updatedAt: new Date(),
        },
      })
      .catch(() => {});

    return { outcome: "stop" };
  }

  /*
   * HEARTBEAT + OWNERSHIP CHECK
   *
   * If the recovery worker already changed this row from "processing"
   * back to "pending", this processor no longer owns it.
   *
   * Do not send it again.
   */
  let own;

  try {
    own = await prisma.campaignRecipient.updateMany({
      where: {
        id: recipient.id,
        status: "processing",
      },
      data: {
        updatedAt: new Date(),
      },
    });
  } catch (err) {
    console.error(
      `⚠️ [${ctx.account.email}] heartbeat failed for ` +
        `${recipient.email}: ${err.message}`,
    );

    // Leave the row as processing. The recovery sweep will handle it.
    throw err;
  }

  if (own.count === 0) {
    return { outcome: "skipped" };
  }

  const assignment = ctx.assign(recipient.id);

  /*
   * INVALID EMAIL
   *
   * This is a recipient problem, not an SMTP/account problem.
   */
  if (!EMAIL_FORMAT_RE.test(recipient.email || "")) {
    await prisma.campaignRecipient
      .update({
        where: {
          id: recipient.id,
        },
        data: {
          status: "failed",
          error: "Invalid email address format",
          updatedAt: new Date(),
        },
      })
      .catch(() => {});

    return { outcome: "failed" };
  }

  /*
   * SUPPRESSION / DO-NOT-CONTACT CHECK
   */
  const suppression = await getSuppression(recipient.email);

  if (suppression.suppressed) {
    await markSkipped(recipient.id, `Suppressed: ${suppression.reason}`);

    return { outcome: "suppressed" };
  }

  try {
    const sent =
      campaign.sendType === "followup"
        ? await sendOneFollowup({
            recipient,
            ctx,
            assignment,
          })
        : await sendOneNormal({
            recipient,
            ctx,
            assignment,
          });

    if (sent === "skipped") {
      return { outcome: "suppressed" };
    }

    return {
      outcome: sent ? "sent" : "failed",
    };
  } catch (err) {
    /*
     * IMPORTANT:
     *
     * SMTP may have accepted the message but the subsequent DB update
     * may have failed. Never retry a message when the send operation
     * explicitly tells us that it was already accepted.
     */
    if (err?.alreadySent) {
      return { outcome: "sent" };
    }

    /*
     * ACCOUNT-LEVEL FAILURE
     * The recipient itself is NOT failed. Put it back into pending.
     */
    if (err?.accountPaused || isQuotaError(err) || isAccountAuthError(err)) {
      const targetAccountId = err?.accountId || ctx.account.id;
      const refusal = nextRowRefusal(recipient.error);

      /* One recipient the provider keeps refusing must not hold up the
         campaign. After ROW_REFUSAL_LIMIT refusals of THIS row, if the same
         mailbox has sent other emails since its first refusal (so the
         mailbox itself works), the row is marked failed and skipped. If the
         mailbox sent nothing since, the mailbox is what's blocked: keep the
         row and wait (no recipient is thrown away for a mailbox problem). */
      if (
        refusal.count >= ROW_REFUSAL_LIMIT &&
        isQuotaError(err) &&
        !err?.dailyLimitReached &&
        !err?.accountPaused &&
        !isAccountAuthError(err)
      ) {
        const sentSince = await prisma.campaignRecipient
          .count({
            where: {
              accountId: Number(targetAccountId),
              status: "sent",
              sentAt: { gt: new Date(refusal.since) },
            },
          })
          .catch(() => 0);
        if (sentSince > 0) {
          console.warn(
            `⏭️ ${recipient.email} skipped — provider refused it ${refusal.count}× ` +
              `while mailbox ${targetAccountId} sent ${sentSince} other email(s): ${err.message}`,
          );
          await prisma.campaignRecipient
            .updateMany({
              where: { id: recipient.id, status: "processing" },
              data: {
                status: "failed",
                lastTriedAt: new Date(),
                updatedAt: new Date(),
                error:
                  `Skipped: the provider refused this recipient ${refusal.count} times ` +
                  `while the mailbox sent other emails normally — ` +
                  String(err.message || "").slice(0, 300),
              },
            })
            .catch(() => {});
          // The mailbox is fine: no cooldown for it.
          return { outcome: "failed" };
        }
      }

      if (err?.dailyLimitReached) {
        // Mailbox used its daily limit. Nothing to cool down: the row goes
        // back to pending and claimNextBatch() waits for the daily reset
        // (the pre-check now sees the mailbox as full).
      } else if (err?.accountPaused) {
        // Admin pause on another mailbox — claimNextBatch handles the wait.
      } else if (isAccountAuthError(err)) {
        // Retried automatically — once the password is fixed, sending
        // continues on the next attempt without anyone clicking anything.
        setAccountState(
          targetAccountId,
          ACCOUNT_STATES.AUTH_ERROR,
          AUTH_RETRY_MS,
          err.message,
        );
      } else if (isQuotaError(err)) {
        // A real DAILY quota (5.4.5 …) rests until the next sending day;
        // a plain "slow down / rate limited" only needs a short cooldown.
        // Limits refill hourly: rest this mailbox for at most one hour,
        // never a whole day. Other mailboxes keep sending meanwhile.
        const daily = DAILY_QUOTA_RE.test(
          `${err?.response || ""} ${err?.message || ""}`,
        );
        // Each refusal in a row waits longer (see nextProviderBackoff).
        const b = nextProviderBackoff(targetAccountId, daily);
        const streak =
          b.count > 1
            ? `refused ${b.count}× in a row since ${fmtIst(b.firstAt)} IST — `
            : "";
        setAccountState(
          targetAccountId,
          ACCOUNT_STATES.QUOTA_EXHAUSTED,
          b.waitMs,
          `${streak}${err.message}`,
        );
      } else {
        setAccountState(
          targetAccountId,
          ACCOUNT_STATES.COOLDOWN,
          RETRY_EVERY_MS,
          err.message,
        );
      }

      console.warn(
        `⏸️ ${recipient.email} requeued — account ${targetAccountId} unavailable: ${err.message}`,
      );

      // Release recipient safely
      await prisma.campaignRecipient
        .updateMany({
          where: { id: recipient.id, status: "processing" },
          data: {
            status: "pending",
            updatedAt: new Date(),
            // "Waiting (refused N× since <ISO>): …" — read by nextRowRefusal
            // and by the claim order (refused rows go to the back).
            error: `Waiting (refused ${refusal.count}× since ${new Date(refusal.since).toISOString()}): ${String(err.message || "Account cannot send").slice(0, 200)}`,
          },
        })
        .catch((releaseErr) => {
          console.error(
            `⚠️ [${ctx.account.email}] failed to requeue ${recipient.email}: ${releaseErr.message}`,
          );
        });

      return { outcome: "account_error" };
    }

    /*
     * RECIPIENT-LEVEL / NORMAL SEND FAILURE
     */
    console.error(`❌ Failed → ${recipient.email}: ${err.message}`);

    const permanent = isPermanentError(err);
    const nextRetryCount = (recipient.retryCount || 0) + 1;
    const errMsg = err.message?.slice(0, 500) || "Unknown error";

    /*
     * TRANSIENT ERROR
     *
     * Return the recipient to pending and retry it later.
     */
    if (!permanent && nextRetryCount <= MAX_TRANSIENT_RETRIES) {
      await prisma.campaignRecipient
        .update({
          where: {
            id: recipient.id,
          },
          data: {
            status: "pending",
            retryCount: nextRetryCount,
            lastTriedAt: new Date(),
            updatedAt: new Date(),
            error:
              `Retry ${nextRetryCount}/${MAX_TRANSIENT_RETRIES} ` +
              `scheduled: ${errMsg}`,
          },
        })
        .catch(() => {});

      return {
        outcome: "retry",
        retryDelayMs: Math.min(2000 * nextRetryCount, 10_000),
      };
    }

    /*
     * PERMANENT ERROR OR MAX RETRIES EXCEEDED
     */
    await prisma.campaignRecipient
      .update({
        where: {
          id: recipient.id,
        },
        data: {
          status: "failed",
          retryCount: nextRetryCount,
          lastTriedAt: new Date(),
          updatedAt: new Date(),
          error: permanent
            ? errMsg
            : `Max retries (${MAX_TRANSIENT_RETRIES}) exceeded: ${errMsg}`,
        },
      })
      .catch(() => {});

    return {
      outcome: "failed",
    };
  }
}

/**
 * Send a claimed batch one email at a time. Each send takes a global slot;
 * the pacing sleep does not.
 * @returns {Promise<"continue"|"stop">}
 */
async function runBatch(batch, ctx, { inSlot = false } = {}) {
  // inSlot: the caller already holds a global concurrency slot (the claim
  // and the send run in ONE slot). p-limit is not re-entrant, so don't take
  // another one, and don't sleep while holding it — hand the wait back.
  const step = inSlot ? (fn) => fn() : (fn) => globalAccountLimit(fn);
  const sleep = inSlot
    ? async (ms) => {
        ctx.deferredSleepMs = Math.max(ctx.deferredSleepMs || 0, ms);
      }
    : sleepMs;
  for (let i = 0; i < batch.length; i++) {
    const recipient = batch[i];

    let result;

    try {
      result = await step(() => processRecipient(recipient, ctx));
    } catch (err) {
      /*
       * DB outage / unexpected error during heartbeat or assignment.
       *
       * Do NOT immediately mark the recipient failed.
       * Leave it as "processing" so the worker's recovery sweep can
       * safely return it to "pending".
       */
      console.error(
        `⚠️ [${ctx.account.email}] send step failed (${err.message}) ` +
          `— leaving row for recovery and pausing 10s`,
      );

      await sleep(10_000);
      continue;
    }

    /*
     * STOP
     *
     * Campaign was stopped/completed, or another condition explicitly
     * requested the account processor to stop.
     */
    if (result.outcome === "stop") {
      const rest = batch.slice(i + 1).map((r) => r.id);

      if (rest.length) {
        await prisma.campaignRecipient
          .updateMany({
            where: {
              id: { in: rest },
              status: "processing",
            },
            data: {
              status: "pending",
              updatedAt: new Date(),
            },
          })
          .catch((err) => {
            console.error(
              `⚠️ [${ctx.account.email}] failed to release remaining ` +
                `batch rows: ${err.message}`,
            );
          });
      }

      console.log(
        `⏹ [${ctx.account.email}] batch stopped — ` +
          `${rest.length} remaining recipient(s) returned to pending`,
      );

      return "stop";
    }

    /*
     * ACCOUNT ERROR / PAUSE
     * Stop processing so `processAccountBatched` exits and the queue unlocks.
     */
    if (
      result.outcome === "account_error" ||
      result.outcome === "account_paused"
    ) {
      const rest = batch.slice(i + 1).map((r) => r.id);
      if (rest.length) {
        await prisma.campaignRecipient
          .updateMany({
            where: { id: { in: rest }, status: "processing" },
            data: { status: "pending", updatedAt: new Date() },
          })
          .catch((err) => {
            console.error(
              `⚠️ [${ctx.account.email}] failed to release rows: ${err.message}`,
            );
          });
      }
      console.warn(
        `⏳ [${ctx.account.email}] mailbox temporarily unavailable — released ${rest.length} row(s) to pending; ` +
          `will retry automatically.`,
      );
      return "continue";
    }

    /*
     * Retry delay requested by processRecipient().
     */
    if (result.retryDelayMs) {
      await sleep(result.retryDelayMs);
    }

    /*
     * Pacing only after a real send attempt.
     *
     * Skipped/suppressed recipients should not consume the normal
     * sending delay.
     */
    if (["skipped", "suppressed"].includes(result.outcome)) {
      // Nothing was sent: hand the reserved slot back so a skipped row
      // doesn't cost the mailbox a whole interval.
      if (ctx.currentSlot) {
        releaseMailboxSlot(Number(ctx.account.id), ctx.currentSlot);
        ctx.currentSlot = null;
      }
    }
    // No pacing sleep here: waitForMailboxSlot() spaces the sends.
  }

  return "continue";
}

/**
 * Process all pending recipients assigned to one account.
 */
async function processAccountBatched({
  campaignId,
  accountId,
  campaign,
  assign,
  originalCampaignId,
  customLimits,
  userId,
  startOffsetMs = 0,
  gridOrigin = 0,
  campaignStarting = false,
}) {
  const senders = createSenderCache();
  const campaignGate = campaignGates.get(campaignId) || null;
  // Lets other campaigns on this mailbox know it is shared (turn-taking and
  // the first-send rule in waitForMailboxSlot).
  addMailboxUser(Number(accountId), campaignId);

  try {
    const primary = await senders.get(accountId);

    if (!primary) {
      console.error(
        `❌ Campaign ${campaignId}: invalid or missing SMTP account ${accountId}`,
      );
      return;
    }

    const { account, transporter, fromEmail } = primary;

    const limit = getLimit(account.provider || "", account.id, customLimits);

    const ctx = {
      account,
      transporter,
      fromEmail,
      smtpIp: await getSmtpIp(account.smtpHost),
      campaign,
      assign,
      originalCampaignId,
      senders,
      limit,
      delayPerEmail: getSendIntervalMs(limit),
      currentSlot: null,

      // Runtime flags used by claimNextBatch().
      pauseLogged: false,
      capLogged: false,
      stateLogged: false,
    };

    const numericAccountId = Number(accountId);

    console.log(
      `▶️ Campaign ${campaignId}: starting account processor ` +
        `${account.email} (accountId=${numericAccountId}, limit=${limit}/hr, ` +
        `1 email every ${(getSendIntervalMs(limit) / 60_000).toFixed(1)} min, ` +
        `mode=${gridOrigin ? "together" : "staggered"}` +
        (startOffsetMs > 0
          ? `, first send in ${Math.round(startOffsetMs / 1000)}s`
          : "") +
        `)`,
    );

    // Only the first send is staggered; after that the interval rules.
    let notBefore = startOffsetMs > 0 ? Date.now() + startOffsetMs : 0;
    // A brand-new campaign sends its first email right away (see Rule 1).
    let firstSend = Boolean(campaignStarting);

    while (true) {
      let next;

      // Shared hourly pacing across every campaign using this mailbox.
      const stillSending = async () =>
        isSendLeader() &&
        (await getCampaignStatus(campaignId).catch(() => "sending")) ===
          "sending";
      const slot = await waitForMailboxSlot(
        numericAccountId,
        ctx.limit,
        stillSending,
        notBefore,
        gridOrigin,
        campaignGate,
        firstSend,
        campaignId,
      );
      notBefore = 0;
      if (!slot) {
        console.log(
          `⏹ Campaign ${campaignId}: no longer sending — ${account.email} exits`,
        );
        return;
      }

      // Claim AND send inside ONE global slot. Previously the row was claimed
      // ("processing") in one slot and then had to queue for a SECOND slot
      // before it was sent; under load it sat there past the 3-minute stuck
      // sweep, was reset to pending, retried, and finally failed with
      // "Max retries (5) exceeded after persistent timeout".
      ctx.deferredSleepMs = 0;
      const queuedAt = Date.now();
      try {
        next = await globalAccountLimit(async () => {
          const startedAt = Date.now();
          const waited = startedAt - queuedAt;
          sendStats.slotWaitMs += waited;
          sendStats.slotWaitMax = Math.max(sendStats.slotWaitMax, waited);
          sendStats.ops += 1;
          try {
            const claim = await claimNextBatch({
              campaignId,
              accountId: numericAccountId,
              userId,
              ctx,
            });
            if (
              claim.action === "send" &&
              Array.isArray(claim.batch) &&
              claim.batch.length
            ) {
              ctx.currentSlot = slot;
              sendStats.attempts += claim.batch.length;
              try {
                claim.result = await runBatch(claim.batch, ctx, {
                  inSlot: true,
                });
              } catch (err) {
                claim.batchError = err;
              }
            } else if (claim.action === "wait") {
              bump(sendStats.waits, claim.reason || "other");
            } else if (claim.action === "stop") {
              bump(sendStats.stops, claim.reason || "other");
            }
            return claim;
          } finally {
            const held = Date.now() - startedAt;
            sendStats.holdMs += held;
            sendStats.holdMax = Math.max(sendStats.holdMax, held);
          }
        });
      } catch (err) {
        console.error(
          `❌ Campaign ${campaignId} [${account.email}] ` +
            `claim processor error: ${err.message}`,
        );
        releaseMailboxSlot(numericAccountId, slot); // nothing sent with it

        // Do not kill the entire worker because one account's claim failed.
        await sleep(5000);
        continue;
      }

      // Campaign stopped / completed / account paused.
      //
      // claimNextBatch() returns "stop" when:
      //   - campaign is no longer sending, OR
      //   - this sending account has been paused.
      //
      // IMPORTANT:
      // Do not wait forever here. Exit this account processor so that
      // a paused/problematic account cannot hold the campaign open.
      if (next.action === "stop") {
        releaseMailboxSlot(numericAccountId, slot); // nothing sent with it
        console.log(
          `⏹ Campaign ${campaignId}: stopping account processor ` +
            `${account.email}`,
        );
        return;
      }

      // No pending recipients remain for this account.
      if (next.action === "done") {
        releaseMailboxSlot(numericAccountId, slot); // nothing sent with it
        console.log(
          `✅ Campaign ${campaignId}: account ${account.email} ` +
            `has no pending recipients`,
        );
        return;
      }

      // Temporary condition:
      // database check failed, another worker currently owns rows,
      // daily limit reached, etc.
      if (next.action === "wait") {
        releaseMailboxSlot(numericAccountId, slot); // nothing sent with it
        await sleep(next.ms);
        continue;
      }

      // We received a batch to send.
      if (next.action === "send") {
        if (!Array.isArray(next.batch) || next.batch.length === 0) {
          console.warn(
            `⚠️ Campaign ${campaignId} [${account.email}] ` +
              `received an empty send batch — retrying`,
          );

          releaseMailboxSlot(numericAccountId, slot); // nothing sent with it
          await sleep(2000);
          continue;
        }

        const result = next.result;
        // An email was attempted with this slot (a skipped row already gave
        // it back): from now on normal spacing applies.
        if (ctx.currentSlot) firstSend = false;

        if (next.batchError) {
          const err = next.batchError;
          // Unknown whether it went out: keep the slot used (safe side).
          if (ctx.currentSlot) commitMailboxSlot(numericAccountId, slot);
          ctx.currentSlot = null;
          console.error(
            `❌ Campaign ${campaignId} [${account.email}] ` +
              `batch failed: ${err.message}`,
          );

          // runBatch() should normally handle individual recipient
          // failures itself. If an unexpected batch-level error occurs,
          // wait briefly and allow the next worker iteration to recover
          // processing rows through the stuck-row recovery mechanism.
          await sleep(5000);
          continue;
        }

        // Slot still held → an email was attempted with it (sent, failed
        // at SMTP, or refused by the provider): it stays used. Skipped rows
        // already gave it back inside runBatch(); a Stop sent nothing.
        if (ctx.currentSlot) {
          if (result === "stop")
            releaseMailboxSlot(numericAccountId, ctx.currentSlot);
          else commitMailboxSlot(numericAccountId, ctx.currentSlot);
          ctx.currentSlot = null;
        }

        // runBatch() can explicitly tell this account processor to stop.
        if (result === "stop") {
          console.log(
            `⏹ Campaign ${campaignId}: runBatch requested stop for ` +
              `${account.email}`,
          );
          return;
        }

        // A retry back-off / error pause requested inside the slot is
        // waited out here, without holding the shared slot.
        if (ctx.deferredSleepMs > 0) {
          const ms = ctx.deferredSleepMs;
          ctx.deferredSleepMs = 0;
          await sleep(ms);
        }
      }
    }
  } finally {
    removeMailboxUser(Number(accountId), campaignId);
    // Always close/release sender resources for this account processor.
    try {
      senders.closeAll();
    } catch (err) {
      console.error(
        `⚠️ Campaign ${campaignId}: failed to close sender cache ` +
          `for account ${accountId}: ${err.message}`,
      );
    }
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
   SECTION 5 — sendOneNormal
═══════════════════════════════════════════════════════════════════════════ */

/**
 * Best-effort write of the Sent-folder record. A failure here is logged and
 * ignored — it must never cause the email to be sent again.
 */
async function logSentMessage({
  account,
  fromEmail,
  recipientEmail,
  subject,
  html,
  messageId,
}) {
  const conversationId = `${account.id}_sent_${recipientEmail}`;
  try {
    await prisma.conversation.upsert({
      where: { id: conversationId },
      update: { lastMessageAt: new Date() },
      create: {
        id: conversationId,
        emailAccountId: account.id,
        subject,
        participants: `${fromEmail}, ${recipientEmail}`,
        toRecipients: recipientEmail,
        initiatorEmail: fromEmail,
        lastMessageAt: new Date(),
        messageCount: 1,
        unreadCount: 0,
      },
      select: { id: true },
    });

    await prisma.emailMessage.upsert({
      where: {
        emailAccountId_messageId: { emailAccountId: account.id, messageId },
      },
      update: { subject, body: html, sentAt: new Date() },
      create: {
        emailAccountId: account.id,
        messageId,
        conversationId,
        subject,
        fromEmail,
        fromName: account.senderName || null,
        toEmail: recipientEmail,
        body: html,
        direction: "sent",
        folder: "sent",
        sentAt: new Date(),
        isRead: true,
      },
      select: { id: true },
    });
  } catch (e) {
    console.error(
      `⚠️ Sent-record write failed for ${recipientEmail} (ignored): ${e.message}`,
    );
  }
}

async function markSkipped(recipientId, reason) {
  await prisma.campaignRecipient.updateMany({
    where: { id: recipientId, status: { in: ["processing", "pending"] } },
    data: {
      status: "skipped",
      error: String(reason).slice(0, 300),
      updatedAt: new Date(),
    },
  });
}

async function markSent(recipientId, data) {
  try {
    await writeWithRetry(
      () =>
        prisma.campaignRecipient.update({
          where: { id: recipientId },
          data: {
            status: "sent",
            sentAt: new Date(),
            updatedAt: new Date(),
            error: null,
            ...data,
          },
          select: { id: true },
        }),
      `markSent(${recipientId})`,
    );
  } catch (err) {
    err.alreadySent = true;
    throw err;
  }
}

async function sendOneNormal({ recipient, ctx, assignment }) {
  const { account, fromEmail, campaign, smtpIp } = ctx;
  // Always the CURRENT transporter (a timed-out one is replaced).
  const transporter =
    (await ctx.senders.get(account.id))?.transporter || ctx.transporter;
  const { subject: rawSubject, pitchBody: rawBody } = assignment;

  // Personalisation: {{firstName}}, {{company|your team}} … (Phase 3)
  const needsVars = hasMergeFields(rawSubject) || hasMergeFields(rawBody);
  const vars = needsVars ? await mergeVarsFor(recipient.email) : null;

  const personalSubject = needsVars
    ? renderMergeFields(rawSubject || "", vars, { html: false })
    : rawSubject;

  const label = getDomainLabel(recipient.email);
  const subject = `${label} - ${personalSubject}`;

  let body = normalizeHtmlForEmail(
    needsVars ? renderMergeFields(rawBody || "", vars) : rawBody || "",
  );

  const baseStyles = extractBaseStyles(body);

  const unsafeColors = ["#fff", "#ffffff", "white", "transparent"];

  if (
    !baseStyles.color ||
    unsafeColors.includes(baseStyles.color.toLowerCase())
  ) {
    baseStyles.color = "#000000";
  }

  const signature = buildSignature(account, campaign.senderRole, baseStyles);

  if (!body.includes("color:") && baseStyles.color !== "#000000") {
    body = `<span style="color:${baseStyles.color};">${body}</span>`;
  }

  const unsub = buildUnsubscribeParts({
    email: recipient.email,
    campaignId: campaign.id,
    recipientId: recipient.id,
    fromEmail,
  });

  // No visible "Not interested? Unsubscribe" link in the email body.
  // (The hidden List-Unsubscribe header in unsub.headers is still sent.)
  const html = buildNormalEmailHtml(body, signature, baseStyles);

  const text = toPlainText(html);

  const messageId = buildCampaignMessageId(
    campaign.id,
    recipient.id,
    fromEmail,
  );

  // Daily limit: reserve before sending, give it back if nothing went out.
  const reservation = await reserveDailySend(account);
  try {
  await sendWithRetry(
    () =>
      transporter.sendMail({
        from: account.senderName
          ? `"${account.senderName}" <${fromEmail}>`
          : fromEmail,
        to: recipient.email,
        subject,
        html,
        ...(text ? { text } : {}),
        messageId,
        headers: {
          [CAMPAIGN_HEADER]: `${campaign.id}-${recipient.id}`,
          ...unsub.headers,
        },
      }),
    {
      retries: 3,
      attemptTimeoutMs: SMTP_ATTEMPT_TIMEOUT_MS,
      transporter,
      onTimeout: () => ctx.senders.invalidate(account.id),
    },
  );
  } catch (err) {
    await releaseAccountSend(reservation);
    throw err;
  }

  /*
   * The SMTP server accepted the email (already counted by the
   * reservation above). If markSent() fails, it throws alreadySent=true
   * so the recipient will not be sent again.
   */

  clearRefusalStreak(account.id);
  await markSent(recipient.id, {
    accountId: account.id,
    sentBodyHtml: html,
    sentSubject: personalSubject,
    sentFromEmail: fromEmail,
    sendingIp: smtpIp,
  });

  recordDailySend(campaign);

  await logSentMessage({
    account,
    fromEmail,
    recipientEmail: recipient.email,
    subject,
    html,
    messageId,
  });

  return true;
}

/* ═══════════════════════════════════════════════════════════════════════════
   SECTION 6 — sendOneFollowup
═══════════════════════════════════════════════════════════════════════════ */

async function findThreadParentId({
  accountId,
  originalCampaignId,
  originalRecipientId,
  fromEmail,
  recipientEmail,
}) {
  // New-style sends have a deterministic, real Message-ID.
  const expected = buildCampaignMessageId(
    originalCampaignId,
    originalRecipientId,
    fromEmail,
  );
  const exact = await prisma.emailMessage.findUnique({
    where: {
      emailAccountId_messageId: {
        emailAccountId: accountId,
        messageId: expected,
      },
    },
    select: { messageId: true },
  });
  if (exact) return exact.messageId;

  // Older sends: earliest message from this account to this person
  // (served by the (emailAccountId, toEmail, sentAt) index).
  const prev = await prisma.emailMessage.findFirst({
    where: { emailAccountId: accountId, toEmail: recipientEmail },
    orderBy: { sentAt: "asc" },
    select: { messageId: true },
  });
  // Old rows stored ids like "campaign-1-5" (not a real Message-ID).
  // Only a bracketed id is a valid threading target.
  return prev?.messageId?.startsWith("<") ? prev.messageId : null;
}

async function sendOneFollowup({ recipient, ctx, assignment }) {
  const { account, campaign, originalCampaignId } = ctx;
  const { subject: fallbackSubject, pitchBody: rawFollowupBody } = assignment;

  const followupVars = hasMergeFields(rawFollowupBody)
    ? await mergeVarsFor(recipient.email)
    : null;
  const followupBody = normalizeHtmlForEmail(
    followupVars
      ? renderMergeFields(rawFollowupBody || "", followupVars)
      : rawFollowupBody || "",
  );
  if (!followupBody || followupBody.trim() === "") {
    throw Object.assign(new Error("Follow-up body is empty"), {
      responseCode: 550,
    });
  }

  // ONE query for everything we need from the original send (was two).
  // Served by the unique (campaignId, email) index.
  const prevEmail = originalCampaignId
    ? await prisma.campaignRecipient.findFirst({
        where: {
          campaignId: originalCampaignId,
          email: recipient.email,
          status: "sent",
        },
        select: {
          id: true,
          accountId: true,
          sentBodyHtml: true,
          sentSubject: true,
          sentFromEmail: true,
          sentAt: true,
          repliedAt: true,
          bounceType: true,
        },
      })
    : null;

  if (!prevEmail) {
    await prisma.campaignRecipient.update({
      where: { id: recipient.id },
      data: {
        status: "failed",
        error: "No original email found",
        updatedAt: new Date(),
      },
    });
    return false;
  }

  // Never follow up with someone who already answered, or whose address
  // hard-bounced.
  if (prevEmail.repliedAt) {
    await markSkipped(recipient.id, "Replied");
    return "skipped";
  }
  if (prevEmail.bounceType === "hard") {
    await markSkipped(recipient.id, "Original email bounced");
    return "skipped";
  }
  if (FEATURES.replyDetection && prevEmail.sentAt) {
    const replied = await prisma.replyEvent.findFirst({
      where: {
        email: recipient.email.toLowerCase(),
        receivedAt: { gte: prevEmail.sentAt },
      },
      select: { id: true },
    });
    if (replied) {
      await markSkipped(recipient.id, "Replied");
      return "skipped";
    }
  }

  // Follow-ups go out from the account that sent the original.
  const senderAccountId = prevEmail.accountId || account.id;
  const sender = await ctx.senders.get(senderAccountId);
  if (!sender) {
    await prisma.campaignRecipient.update({
      where: { id: recipient.id },
      data: {
        status: "failed",
        error: `SMTP account ${senderAccountId} not found`,
        updatedAt: new Date(),
      },
    });
    return false;
  }
  const {
    account: actualAccount,
    transporter: actualTransporter,
    fromEmail: actualFromEmail,
  } = sender;

  if (
    actualAccount.id !== account.id &&
    (await getAccountPause(actualAccount.id)).paused
  ) {
    throw Object.assign(new Error(`Sender ${actualAccount.email} is paused`), {
      accountPaused: true,
      accountId: actualAccount.id,
    });
  }

  const unsub = buildUnsubscribeParts({
    email: recipient.email,
    campaignId: campaign.id,
    recipientId: recipient.id,
    fromEmail: actualFromEmail,
  });

  const baseStyles = extractBaseStyles(followupBody);
  const signature = buildSignature(
    actualAccount,
    campaign.senderRole,
    baseStyles,
  );
  // No visible unsubscribe link in follow-ups either.
  const followupWithSignature = followupBody + signature;

  let originalBody = extractBodyContent(prevEmail.sentBodyHtml);
  if (!originalBody && prevEmail.sentBodyHtml) {
    originalBody = prevEmail.sentBodyHtml
      .replace(/<!DOCTYPE[^>]*>/gi, "")
      .replace(/<html[^>]*>/gi, "")
      .replace(/<\/html>/gi, "")
      .replace(/<head[^>]*>[\s\S]*?<\/head>/gi, "")
      .replace(/<body[^>]*>/gi, "")
      .replace(/<\/body>/gi, "")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<!--\[if[^\]]*\]>[\s\S]*?<!\[endif\]-->/gi, "")
      .trim();
  }

  const originalSubject = prevEmail.sentSubject || fallbackSubject || "";
  const originalFrom = prevEmail.sentFromEmail || actualFromEmail;
  const sentAt = new Date(prevEmail.sentAt || Date.now()).toLocaleString();

  const threadedHtml = buildFollowupHtml({
    followUpBody: followupWithSignature,
    originalBody,
    from: originalFrom,
    to: recipient.email,
    sentAt,
    subject: originalSubject,
    baseColor: baseStyles.color || "#000",
  });

  const html = `<html>
      <body style="font-family:Calibri,sans-serif">
        ${threadedHtml}
      </body>
    </html>`;

  const subject = originalSubject
    ? `Re: ${originalSubject}`
    : `Re: ${fallbackSubject || ""}`;

  const parentId = await findThreadParentId({
    accountId: actualAccount.id,
    originalCampaignId,
    originalRecipientId: prevEmail.id,
    fromEmail: actualFromEmail,
    recipientEmail: recipient.email,
  });

  const messageId = buildCampaignMessageId(
    campaign.id,
    recipient.id,
    actualFromEmail,
  );
  const text = toPlainText(html);
  const headers = {
    [CAMPAIGN_HEADER]: `${campaign.id}-${recipient.id}`,
    ...unsub.headers,
  };
  if (parentId) {
    headers["In-Reply-To"] = parentId;
    headers["References"] = parentId;
  }

  // Daily limit of the mailbox that ACTUALLY sends (the original sender).
  const reservation = await reserveDailySend(actualAccount);
  try {
    await sendWithRetry(
      () =>
        actualTransporter.sendMail({
          from: actualAccount.senderName
            ? `"${actualAccount.senderName}" <${actualFromEmail}>`
            : actualFromEmail,
          to: recipient.email,
          subject,
          html,
          ...(text ? { text } : {}),
          messageId,
          headers,
        }),
      {
        retries: 3,
        attemptTimeoutMs: SMTP_ATTEMPT_TIMEOUT_MS,
        transporter: actualTransporter,
        onTimeout: () => ctx.senders.invalidate(actualAccount.id),
      },
    );
  } catch (err) {
    await releaseAccountSend(reservation);
    if (isQuotaError(err) || isAccountAuthError(err)) {
      err.accountId = actualAccount.id;
      throw err;
    }
    console.error("❌ FOLLOW-UP SEND ERROR:", {
      email: recipient.email,
      account: actualAccount.email,
      error: err.message,
      code: err.code,
      response: err.response,
    });
    throw err;
  }

  clearRefusalStreak(actualAccount.id);
  await markSent(recipient.id, {
    sentBodyHtml: html,
    sentSubject: prevEmail.sentSubject ?? fallbackSubject,
    sentFromEmail: actualFromEmail,
    sendingIp: await getSmtpIp(actualAccount.smtpHost),
  });
  recordDailySend(campaign);

  await logSentMessage({
    account: actualAccount,
    fromEmail: actualFromEmail,
    recipientEmail: recipient.email,
    subject,
    html,
    messageId,
  });

  return true;
}

/* ═══════════════════════════════════════════════════════════════════════════
   SECTION 7 — PUBLIC ENTRY POINT  sendBulkCampaign

   Only worker.js calls this. `activeCampaigns` prevents two send loops for
   the same campaign inside the worker; the SKIP LOCKED claim above keeps
   sending correct even if a second worker is ever started by mistake.
═══════════════════════════════════════════════════════════════════════════ */

const activeCampaigns = new Set();

/** True if this process is already sending the campaign. */
export function isCampaignActive(campaignId) {
  return activeCampaigns.has(Number(campaignId));
}

export function getActiveCampaignIds() {
  return [...activeCampaigns];
}

export async function sendBulkCampaign(campaignId) {
  campaignId = Number(campaignId);
  if (activeCampaigns.has(campaignId)) return;
  activeCampaigns.add(campaignId);

  try {
    await _sendBulkCampaignInner(campaignId);
  } finally {
    activeCampaigns.delete(campaignId);
    campaignGates.delete(campaignId);
    statusCache.delete(campaignId);
  }
}

async function failCampaign(campaignId, message) {
  console.error(`❌ Campaign ${campaignId}: ${message}`);
  await prisma.campaign
    .update({
      where: { id: campaignId },
      data: { status: "failed", error: message },
    })
    .catch(() => {});
}

async function _sendBulkCampaignInner(campaignId) {
  // ── 1. Load campaign (only the columns we use) ─────────────────────────
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: {
      id: true,
      userId: true,
      status: true,
      sendType: true,
      subject: true,
      bodyHtml: true,
      pitchIds: true,
      customLimits: true,
      senderRole: true,
      parentCampaignId: true,
      estimatedCompletion: true,
      user: { select: { name: true, empId: true } },
    },
  });

  if (!campaign) throw new Error(`Campaign ${campaignId} not found`);
  if (campaign.status !== "sending") return;

  const { userId } = campaign;

  // ── 2. Global gate — daily limit ──────────────────────────────────────
  // (No up-front sleep any more: each mailbox processor waits for the
  //  5 PM reset itself, and the CRM shows "waiting for daily reset".)
  const sentToday = await getDailyCount(userId, { fresh: true });

  console.log(
    `📦 Campaign ${campaignId} loaded (type=${campaign.sendType}, sentToday=${sentToday})`,
  );

  // ── 3. Parse config ────────────────────────────────────────────────────
  let customLimits = {};
  if (campaign.customLimits) {
    try {
      customLimits = JSON.parse(campaign.customLimits) || {};
    } catch (err) {
      console.error("Failed to parse customLimits:", err.message);
    }
  }

  let subjects = [];
  try {
    subjects = JSON.parse(campaign.subject || "[]");
  } catch {
    subjects = campaign.subject ? [campaign.subject] : [];
  }
  if (!Array.isArray(subjects)) subjects = [String(subjects)];
  subjects = subjects.filter(Boolean);

  // Follow-ups fall back to the original subject, so they may have none.
  if (!subjects.length && campaign.sendType !== "followup") {
    // Previously this threw — and the worker retried (and reloaded every
    // recipient) every tick, forever.
    await failCampaign(campaignId, "Subjects missing");
    return;
  }

  let pitchIds = [];
  try {
    pitchIds = JSON.parse(campaign.pitchIds || "[]");
  } catch {
    pitchIds = [];
  }

  let pitchBodies = [];
  if (Array.isArray(pitchIds) && pitchIds.length) {
    const pitches = await prisma.pitchTemplate.findMany({
      where: { id: { in: pitchIds.map(Number).filter(Number.isInteger) } },
      select: { bodyHtml: true },
    });
    pitchBodies = pitches.map((p) => p.bodyHtml).filter(Boolean);
  }
  if (!pitchBodies.length) pitchBodies = [campaign.bodyHtml];

  // ── 4. Resolve root campaign for follow-ups ────────────────────────────
  let originalCampaignId = null;
  if (campaign.sendType === "followup") {
    if (!campaign.parentCampaignId) {
      await failCampaign(campaignId, "Follow-up has no parent campaign");
      return;
    }
    originalCampaignId = await resolveOriginalCampaignId(
      campaign.parentCampaignId,
    );
  }

  // ── 5a. Skip suppressed / already-replied recipients in bulk ───────────
  const suppressedCount = await skipSuppressedRecipients(campaignId);
  if (suppressedCount > 0) {
    console.log(
      `🚫 Campaign ${campaignId}: ${suppressedCount} recipient(s) on the do-not-contact list skipped`,
    );
  }
  if (campaign.sendType === "followup" && FEATURES.replyDetection) {
    const repliedCount = await prisma.$executeRaw`
      UPDATE "CampaignRecipient" cr
      SET "status" = 'skipped', "error" = 'Replied', "updatedAt" = NOW()
      WHERE cr."campaignId" = ${campaignId}
        AND cr."status" = 'pending'
        AND EXISTS (
          SELECT 1 FROM "CampaignRecipient" o
          WHERE o."campaignId" = ${originalCampaignId}
            AND o."email" = cr."email"
            AND o."status" = 'sent'
            AND (
              o."repliedAt" IS NOT NULL
              OR EXISTS (
                SELECT 1 FROM "ReplyEvent" e
                WHERE e."email" = lower(o."email")
                  AND e."receivedAt" >= o."sentAt"
              )
            )
        )
    `;
    if (repliedCount > 0) {
      console.log(
        `💬 Campaign ${campaignId}: ${repliedCount} recipient(s) already replied — follow-up skipped`,
      );
    }
  }

  // ── 5b. Load pending recipients (narrow columns) ───────────────────────
  let pendingRecipients;
  if (campaign.sendType === "followup") {
    // Was: load every sent address of the original campaign into Node,
    // then `email IN (...thousands of params...)`. One join instead.
    // Rows with no matching sent original are left for sendOneFollowup
    // to fail explicitly — here we only need the ones we can send.
    pendingRecipients = await prisma.$queryRaw`
      SELECT cr."id", cr."accountId"
      FROM "CampaignRecipient" cr
      WHERE cr."campaignId" = ${campaignId}
        AND cr."status" = 'pending'
        AND EXISTS (
          SELECT 1 FROM "CampaignRecipient" o
          WHERE o."campaignId" = ${originalCampaignId}
            AND o."email"      = cr."email"
            AND o."status"     = 'sent'
        )
      ORDER BY cr."id"
    `;

    // Pending follow-up rows whose original was never sent can never
    // succeed; fail them now so the campaign can complete.
    const orphaned = await prisma.$executeRaw`
      UPDATE "CampaignRecipient" cr
      SET "status" = 'failed', "error" = 'No original email found', "updatedAt" = NOW()
      WHERE cr."campaignId" = ${campaignId}
        AND cr."status" = 'pending'
        AND NOT EXISTS (
          SELECT 1 FROM "CampaignRecipient" o
          WHERE o."campaignId" = ${originalCampaignId}
            AND o."email"      = cr."email"
            AND o."status"     = 'sent'
        )
    `;
    if (orphaned > 0) {
      console.log(
        `ℹ️ Campaign ${campaignId}: ${orphaned} follow-up recipient(s) had no sent original — marked failed`,
      );
    }
  } else {
    pendingRecipients = await prisma.campaignRecipient.findMany({
      where: { campaignId, status: "pending" },
      select: { id: true, accountId: true },
      orderBy: { id: "asc" },
    });
  }

  if (!pendingRecipients.length) {
    await updateCampaignStatus(campaignId);
    return;
  }

  // ── 6. Subject / pitch assignment ──────────────────────────────────────
  const count = pendingRecipients.length;
  const subjectPlan = subjects.length ? distribute(subjects, count) : [];
  const pitchPlan = distribute(pitchBodies, count);

  const assignmentMap = new Map();
  pendingRecipients.forEach((r, idx) => {
    assignmentMap.set(r.id, {
      subject: subjectPlan[idx],
      pitchBody: pitchPlan[idx],
    });
  });

  // Rows that become pending later (retries, recovered rows) still get a
  // stable assignment instead of failing with "No assignment found".
  const assign = (recipientId) =>
    assignmentMap.get(recipientId) || {
      subject: subjects.length
        ? subjects[recipientId % subjects.length]
        : undefined,
      pitchBody: pitchBodies[recipientId % pitchBodies.length],
    };

  // ── 7. Dispatch per-account loops ──────────────────────────────────────
  // Fetch ALL accounts ever mapped to this campaign to spin up active worker pools.
  const allCampaignAccounts = await prisma.campaignRecipient.findMany({
    where: { campaignId },
    select: { accountId: true },
    distinct: ["accountId"],
  });

  const accountIds = [
    ...new Set(
      allCampaignAccounts
        .map((r) => r.accountId)
        .filter(Boolean)
        .map(Number),
    ),
  ];

  if (!accountIds.length) {
    await failCampaign(campaignId, "No sender accounts assigned to campaign");
    return;
  }

  // High-visibility telemetry log for debugging
  const initStats = await prisma.campaignRecipient.groupBy({
    by: ["status"],
    where: { campaignId },
    _count: { _all: true },
  });
  const printStats = initStats
    .map((s) => `${s.status}: ${s._count._all}`)
    .join(" | ");

  console.log(
    `🚀 Campaign ${campaignId} Dispatcher: \n   Accounts: ${accountIds.length} \n   Stats: ${printStats}`,
  );

  // Free the big arrays before the long-running loops.
  pendingRecipients = null;

  // Stagger the mailboxes' FIRST sends so N mailboxes don't all fire in the
  // same second. With 3 mailboxes at 30/hr (total 90/hr) the campaign sends
  // one email every ~40 s, rotating mailboxes, and each mailbox still sends
  // exactly one email every 2 minutes.
  // Each mailbox's real hourly limit (custom pick, else its provider's).
  accountIds.sort((a, b) => a - b);
  const providerRows = await prisma.emailAccount.findMany({
    where: { id: { in: accountIds } },
    select: { id: true, provider: true },
  });
  const providerOf = new Map(providerRows.map((a) => [a.id, a.provider]));
  const totalHourly = accountIds.reduce(
    (sum, id) => sum + getLimit(providerOf.get(id) || "", id, customLimits),
    0,
  );
  // 90 % of the even spacing, so small timing jitter never slows the
  // campaign down — yet two emails of this campaign never go out together.
  if (accountIds.length > 1) {
    const prev = campaignGates.get(campaignId);
    campaignGates.set(campaignId, {
      last: prev?.last || 0,
      gapMs: Math.max(
        MIN_GAP_MS,
        Math.floor((0.9 * HOUR_MS) / Math.max(totalHourly, 1)),
      ),
    });
  } else {
    campaignGates.delete(campaignId);
  }
  const staggerStepMs =
    SEND_MODE === "staggered" ? HOUR_MS / Math.max(totalHourly, 1) : 0;
  // Nothing attempted yet → this is the campaign's START (not a resume after
  // a restart): its first emails go out immediately.
  const campaignStarting = !(await prisma.campaignRecipient
    .findFirst({
      where: { campaignId, status: { in: ["sent", "failed"] } },
      select: { id: true },
    })
    .catch(() => ({ id: 0 })));
  // Together mode: one shared round clock for every mailbox of this run.
  // (Worker restarts / supervisor restarts reuse or re-create it, so the
  // mailboxes are always re-aligned to the same rounds.)
  const gridOrigin = SEND_MODE === "together" ? Date.now() : 0;
  console.log(
    `🕒 Campaign ${campaignId}: send mode = ${SEND_MODE} ` +
      `(${accountIds.length} mailbox(es), ${totalHourly}/hr in total)`,
  );

  // Each mailbox runs under a small supervisor. BUG FIXED: if a mailbox's
  // processor died (e.g. its account lookup failed during a database blip
  // — "Timed out fetching a new connection"), it was never started again
  // while the OTHER mailboxes kept the campaign active. The resume tick
  // skips active campaigns, so that mailbox sat at "0 sent / N pending"
  // until every other mailbox had finished. Now it restarts itself.
  const superviseAccount = async (accountId, index) => {
    const isFollowup = campaign.sendType === "followup";
    let attempt = 0;
    for (;;) {
      const startedAt = Date.now();
      try {
        await processAccountBatched({
          campaignId,
          accountId,
          campaign,
          assign,
          originalCampaignId,
          customLimits,
          userId,
          startOffsetMs:
            attempt === 0 ? Math.round(index * staggerStepMs) : 0,
          gridOrigin,
          campaignStarting: attempt === 0 && campaignStarting,
        });
      } catch (err) {
        console.error(
          `❌ Campaign ${campaignId}: mailbox ${accountId} processor error: ${err.message}`,
        );
      }

      // Should this mailbox keep going?
      let keepGoing = false;
      try {
        statusCache.delete(campaignId);
        const status = await getCampaignStatus(campaignId);
        // Not the sender any more → exit; the lease holder takes over.
        if (status === "sending" && isSendLeader()) {
          const pending = await prisma.campaignRecipient.count({
            where: isFollowup
              ? { campaignId, accountId, status: "pending" }
              : { campaignId, status: "pending" },
          });
          keepGoing = pending > 0;
        }
      } catch {
        keepGoing = true; // database blip — assume work remains, retry later
      }
      if (!keepGoing) return;

      // A processor that ran a long time before exiting resets the backoff.
      if (Date.now() - startedAt > 10 * 60_000) attempt = 0;
      attempt += 1;
      sendStats.restarts += 1;
      const backoff = Math.min(10_000 * 2 ** (attempt - 1), 5 * 60_000);
      console.warn(
        `🔁 Campaign ${campaignId}: mailbox ${accountId} stopped with work left — ` +
          `restarting in ${Math.round(backoff / 1000)}s (attempt ${attempt})`,
      );
      await sleep(backoff);
    }
  };

  await Promise.all(
    accountIds.map((accountId, index) => superviseAccount(accountId, index)),
  );

  // ── 8. Final status ────────────────────────────────────────────────────
  await Promise.all([
    flushDailyLog().catch(() => {}),
    flushAccountSends().catch(() => {}),
  ]);
  await updateCampaignStatus(campaignId);

  console.log(`✅ Campaign ${campaignId} send loop finished`);
}

/* ═══════════════════════════════════════════════════════════════════════════
   SECTION 8 — updateCampaignStatus
═══════════════════════════════════════════════════════════════════════════ */

async function updateCampaignStatus(campaignId) {
  const stats = await prisma.campaignRecipient.groupBy({
    by: ["status"],
    where: { campaignId },
    _count: { _all: true },
  });

  const counts = { sent: 0, failed: 0, pending: 0, processing: 0 };
  for (const row of stats) {
    counts[row.status] = (counts[row.status] || 0) + row._count._all;
  }

  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { userId: true, status: true },
  });
  if (!campaign) return;

  // A user's Stop wins over anything computed here.
  if (campaign.status === "stopped") return;

  let finalStatus;
  if (counts.pending > 0 || counts.processing > 0) {
    finalStatus = "sending";
  } else if (counts.sent === 0 && counts.failed > 0) {
    finalStatus = "failed";
  } else {
    finalStatus = "completed";
  }

  if (finalStatus !== campaign.status) {
    // Conditional update: don't overwrite a Stop that happened meanwhile.
    await prisma.campaign.updateMany({
      where: { id: campaignId, status: { not: "stopped" } },
      data: { status: finalStatus },
    });
    console.log(`Campaign ${campaignId} status → ${finalStatus}`);
  }

  statusCache.delete(campaignId);

  // Only clears THIS process's cache; the API process uses short TTLs.
  delByPrefix(`dashboard:${campaign.userId}:`);
}