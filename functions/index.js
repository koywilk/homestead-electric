// Homestead Electric — Firebase Cloud Functions
// All push notification logic lives here.
// Deploy with: firebase deploy --only functions

const functions  = require("firebase-functions/v1"); // v6+: root entrypoint is v2; this file is all v1 API (runWith/pubsub.schedule/https.onCall)
const admin      = require("firebase-admin");
admin.initializeApp();

const db        = admin.firestore();
const gcPortal  = require("./gcPortal.js");
const gcDriveCopy = require("./gcDriveCopy.js");   // v768
const { applyPunchTicks } = require("./punchTicks.js");   // v559: punch check-off slots overlaid before reading `done` // GC portal projection wall (08-Specs/GC Portal Link Spec.md)
const gcNotify  = require("./gcNotify.js"); // GC portal email composition (Piece 5, same spec)
const gcEmail   = require("./gcEmailDesign.js"); // v756: the designed builder emails
const portalHub = require("./portalHub.js");   // v816: the dashboard's Portals hub + the contractor mail log
const messaging = admin.messaging();

// ─── App-caller gate (H8 hardening) ──────────────────────────
// The main app has NO Firebase Auth (open-Firestore posture), so onCall
// callables cannot gate on context.auth — a context.auth check would reject
// every legitimate caller. Instead every app call injects `_appKey` (see the
// httpsCallable wrapper in src/App.js) and each sensitive callable calls
// requireAppKey(data) first. This is NOT a true secret (it ships in the public
// client bundle) — it blocks trivial drive-by abuse from anyone who merely
// knows the project id, not a determined attacker who reads the bundle. The
// real credential exposure (SIMPRO_TOKEN, below) still needs rotating + moving
// to a bound secret; longer term the correct fix is Firebase App Check.
// MUST stay byte-identical to APP_CALL_KEY in src/App.js.
const APP_CALL_KEY = "hs-app-9f3c1e7a2b6d4085";
function requireAppKey(data) {
  if (!data || data._appKey !== APP_CALL_KEY) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "This function is only callable from the Homestead app."
    );
  }
}

// ─── Admin gate for the GC-portal office callables (Phase 0 hardening) ───────
// requireAppKey alone only proves "this call came from someone who read the
// public JS bundle" — a low bar for functions that can now create/revoke real
// contractor-facing links and read the GC request inbox. The app has no
// Firebase Auth (see note above), so the next-strongest check available is the
// SAME PIN a real admin already has to enter to open the app at all
// (settings/users, checked client-side in UserPicker). requireAdmin verifies
// that PIN server-side too, so a caller must know a specific admin's live PIN
// — not a string baked into shipped JS that never changes without a redeploy.
// Mirrors the client's getAccess()/PERMISSIONS["users.manage"] tier check
// (src/App.js ~L3225-3281) — kept in sync manually; there's no shared module
// between client and functions in this repo.
const GC_ADMIN_LEGACY_ACCESS = { admin: "admin", justin: "admin", jeromy: "manager", foreman: "standard", lead: "limited", crew: "limited" };
function gcAdminAccessOf(user) {
  if (!user) return "limited";
  if (user.access) return user.access;
  return GC_ADMIN_LEGACY_ACCESS[user.role] || "limited";
}
async function requireAdmin(data) {
  requireAppKey(data); // both gates must pass — defense in depth, not either/or
  const by = String((data && data.by) || "").trim();
  const pin = String((data && data.pin) || "");
  if (!by || !pin) {
    throw new functions.https.HttpsError("permission-denied", "Admin verification required for the contractor portal.");
  }
  const users = await getUsers();
  const user = users.find((u) => String((u && u.name) || "").trim().toLowerCase() === by.toLowerCase());
  const access = gcAdminAccessOf(user);
  // active === false: deactivated members keep their roster record (history)
  // but lose every access path — including this server-side gate, so a
  // deactivated office user's remembered PIN stops working for callables too.
  if (!user || user.active === false || !user.pin || String(user.pin) !== pin || !["admin", "manager"].includes(access)) {
    throw new functions.https.HttpsError("permission-denied", "Not authorized for the contractor portal.");
  }
  return user;
}

// ─── Version lock (08-Specs/Version Lock Spec.md) ────────────────────────────
// appGate/version { minBuild, setBy, setAt, note } is the ONLY input to the
// Phase 2 rules' stampOk(): a client write whose app_build is below minBuild
// is refused. The doc is client-readable, never client-writable (rules), so it
// can only move through this callable — requireAdmin = the live admin PIN, the
// same gate as the GC-portal office callables. minBuild 0 is the kill switch.
// NEVER raise it automatically on deploy: a Vercel rollback would put the
// whole fleet below the minimum (rollback = lower this FIRST, then roll back).
const VL = require("./versionLock");
exports.setMinBuild = functions.https.onCall(async (data) => {
  const user = await requireAdmin(data);
  const minBuild = Number(data && data.minBuild);
  if (!Number.isInteger(minBuild) || minBuild < 0 || minBuild > 999999) {
    throw new functions.https.HttpsError("invalid-argument", "minBuild must be a whole number (0 turns the lock off).");
  }
  const note = String((data && data.note) || "").trim().slice(0, 200);
  const ref = db.doc("appGate/version");
  const prevSnap = await ref.get();
  const prev = prevSnap.exists ? (prevSnap.data() || {}) : {};
  const setAt = new Date().toISOString();
  const next = { minBuild, setBy: user.name, setAt, note, prevMinBuild: Number.isInteger(prev.minBuild) ? prev.minBuild : null };
  await ref.set(next, { merge: false });
  functions.logger.info("[versionLock] minBuild set", { minBuild, prevMinBuild: next.prevMinBuild, by: user.name, note });
  return { ok: true, minBuild, setBy: user.name, setAt };
});

// ─── Timezone for scheduled functions ────────────────────────
const TZ = "America/Denver"; // Mountain Time

// ─── Prep stage that means "done" ────────────────────────────
const PREP_COMPLETE = "Job Prep Complete";

/** Returns true if all 5 prep checklist items are checked (backward compat with old prepStage) */
function allPrepDone(job) {
  if (job.prepChecklist) {
    const c = job.prepChecklist;
    return !!(c.redlinePlans && c.cabinetPlans && c.applianceSpecs && c.plansUploaded && c.readyToHandOff);
  }
  return (job.prepStage || "") === PREP_COMPLETE;
}

// ── Commercial division (2026-09-25) ─────────────────────────────────────────
// data.division === "commercial" → the residential-process chases and pushes skip
// the job (its process is the Job Start phases). Absent = residential.
const isCommercialJob = (d) => !!(d && d.division === "commercial");
// Head of Commercial = comm.head hat holder (Settings → Team → COMPANY HATS): Brady.
// Falls back to resi.head, then "Koy" — never a hardcoded name in the callers.
async function commHeadName(users) {
  const live = (users || (await getUsers())).filter(u => u && u.active !== false && Array.isArray(u.caps));
  const h = live.find(u => u.caps.includes("comm.head")) || live.find(u => u.caps.includes("resi.head"));
  return (h && h.name) || "Koy";
}

async function getUsers() {
  const snap = await db.doc("settings/users").get();
  return (snap.exists && snap.data().list) ? snap.data().list : [];
}

// v432: one name → user lookup for every by-name push (functions/nameMatch.js):
// exact name first, word-boundary first-name match second, deactivated users
// never; a shared first name is logged instead of silently picking whoever's first.
const { findUserByName } = require("./nameMatch.js");
const { countAnswers } = require("./qaCount.js");
const { newPunchNotes, punchNoteNotification } = require("./punchNotes.js");
const userByName = (users, name) => findUserByName(users, name,
  (asked, picked) => functions.logger.warn("[names] ambiguous name — picked first match", { asked, picked }));

function getTokens(user) {
  const tokens = [];
  if (Array.isArray(user.fcmTokens)) tokens.push(...user.fcmTokens);
  if (user.fcmToken && !tokens.includes(user.fcmToken)) tokens.push(user.fcmToken);
  // Dedupe — a user with the same token saved in both fcmTokens[] and fcmToken,
  // or duplicated entries in fcmTokens[], would otherwise receive the same push
  // 2-3 times. This was the Android "triple-notification" bug.
  return Array.from(new Set(tokens.filter(Boolean)));
}

// Per-user notification preference gate. `notifPrefs` is a {key:bool} map saved
// from Settings → Team. Default TRUE when a key is absent, so a newly-added
// nudge type still reaches people until they explicitly mute it (opt-out, not
// opt-in). Used by the new nudges; older functions don't gate yet.
function wantsNotif(user, key) {
  if (!user || !key) return true;
  const p = user.notifPrefs;
  if (!p || typeof p !== "object") return true;
  return p[key] !== false;
}

// The coordinator (office scheduler) who owns a foreman's book, or null.
function coordUserOf(users, foremanName) {
  const fm = (users || []).find(u => (u.name || "").toLowerCase() === String(foremanName || "").toLowerCase());
  if (!fm || !fm.coordinator) return null;
  return (users || []).find(u => (u.name || "").toLowerCase() === String(fm.coordinator).toLowerCase()) || null;
}

// ── Notification delivery: inbox first, push on top ─────────────────────────
// FCM reliability pass (2026-10-04). The inbox record in
// notifications/{userKey}/items IS the notification; push is only the attention
// layer. The pure half (ids, payload, error classes, retry math) lives in
// functions/notifyDelivery.js and is unit-tested in the prebuild chain.
//
// What changed vs the old deliver():
//  - The inbox write used to run IN PARALLEL with the push and its failure was a
//    warn log. Now the record (plus a pushQueue lease) is committed FIRST, with
//    retries; only then is the push attempted.
//  - Every push outcome is written back onto the record (delivery.*) and logged
//    as one structured "[notify] delivery" line — no more swallowed errors.
//  - Transient FCM failures go back on pushQueue and pushRetrySweep re-sends
//    them with backoff, instead of being dropped after one try.
//  - One notification = one banner. The old tag (job+section, renotify:false)
//    made a second event on the same job silently replace the first.
//  - The inbox doc id is an idempotency key, so a re-fired trigger can't
//    double-ping anyone.
// userKey = user.id, falling back to a name slug for legacy users without ids
// (the client derives the same key from identity).
const ND = require("./notifyDelivery.js");

const inboxKeyOf = (user) =>
  (user && (user.id || String(user.name || "").trim().toLowerCase().replace(/\s+/g, "_"))) || null;

const inboxRef = (userKey, nid) =>
  db.collection("notifications").doc(userKey).collection("items").doc(nid);
const queueRef = (userKey, nid) => db.collection("pushQueue").doc(`${userKey}__${nid}`);

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Retry a Firestore write a few times on transient errors. ALREADY_EXISTS (6)
// and other non-retryable codes are thrown straight back to the caller.
async function withWriteRetry(fn, label) {
  const RETRYABLE = new Set([4, 8, 10, 13, 14]); // DEADLINE_EXCEEDED, RESOURCE_EXHAUSTED, ABORTED, INTERNAL, UNAVAILABLE
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try { return await fn(); } catch (e) {
      lastErr = e;
      if (!RETRYABLE.has(e && e.code)) throw e;
      functions.logger.warn(`[notify] ${label} write retry`, { attempt: i + 1, code: e.code, error: e.message });
      await sleep(250 * Math.pow(3, i));
    }
  }
  throw lastErr;
}

// Remove dead tokens from settings/users in ONE transaction (the old path ran
// one transaction per token, in parallel, all contending on the same doc).
async function removeStaleTokens(tokens) {
  const dead = Array.from(new Set((tokens || []).filter(Boolean)));
  if (!dead.length) return;
  try {
    const ref = db.doc("settings/users");
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const cur = snap.data().list || [];
      let changed = false;
      const list = cur.map(u => {
        const inArray   = (u.fcmTokens || []).some(t => dead.includes(t));
        const isPrimary = dead.includes(u.fcmToken);
        if (!inArray && !isPrimary) return u;
        changed = true;
        return {
          ...u,
          fcmTokens: (u.fcmTokens || []).filter(t => !dead.includes(t)),
          fcmToken:  isPrimary ? "" : (u.fcmToken || ""),
        };
      });
      if (!changed) return;
      // Update ONLY `list` — never a whole-doc set({list}). A whole-doc set
      // dropped updated_at/saved_by/device, which silently disarmed the
      // client's saveUsers stale-write guard (remoteTs went null → guard
      // fails open → blind team-list overwrite). tx.update leaves those audit
      // fields untouched, and the transaction re-reads under lock so a
      // concurrent team-list save is merged against rather than lost.
      // Removal-only on the token fields — no team data touched.
      tx.update(ref, { list });
    });
    functions.logger.info("[notify] removed stale FCM tokens", { count: dead.length, tokens: dead.map(ND.tokenTag) });
  } catch (e) {
    functions.logger.error("[notify] stale-token prune FAILED", { error: e.message, tokens: dead.map(ND.tokenTag) });
  }
}

// Send one normalized notification to a list of tokens. Never throws.
async function pushToTokens(tokens, n, meta) {
  if (!tokens.length) return [];
  const messages = tokens.map(t => ND.buildMessage(t, n, meta));
  try {
    const res = await messaging.sendEach(messages);
    return ND.summarizeResults(tokens, res, null);
  } catch (e) {
    // Whole-batch failure (auth, network, quota) — nothing was sent.
    return ND.summarizeResults(tokens, null, e);
  }
}

// Push + record for an inbox item that is already persisted. Shared by
// deliver() (first attempt) and pushRetrySweep (later attempts).
async function attemptPush({ userKey, nid, n, tokens, attempts, persisted, firstAttemptAt, to, prior = null }) {
  const t0 = Date.now();
  const rows = await pushToTokens(tokens, n, { nid, userKey });
  const roll = ND.rollup(rows, attempts);
  // A retry only re-sends to the devices that failed transiently. Devices an
  // earlier attempt already reached still count, so a record never slides from
  // "partial" to "failed" just because the leftover device stayed down.
  const priorOk = (prior && Number(prior.okCount)) || 0;
  if (priorOk > 0 && (roll.status === "failed" || roll.status === "retrying")) roll.status = "partial";
  const now = new Date();

  const staleTokens = rows.filter(r => !r.ok && r.kind === "stale").map(r => r.token);
  if (staleTokens.length) await removeStaleTokens(staleTokens);

  const logFields = {
    to, userKey, nid, category: n.category || "", priority: n.priority,
    title: n.title.slice(0, 80), jobId: n.jobId, view: n.view,
    status: roll.status, attempt: attempts, tokens: rows.length, ok: roll.ok,
    stale: roll.stale, transient: roll.transient, permanent: roll.permanent,
    errors: rows.filter(r => !r.ok).map(r => `${r.tk}:${r.code}`),
    persisted, ms: Date.now() - t0,
  };
  // One line per send attempt. Severity tracks outcome: ERROR only when no
  // device was reached and nothing is left to retry (a real push loss — the
  // inbox still has it); WARN for partial/retrying; INFO for clean sends. A
  // log-based alert on severity>=ERROR therefore fires on losses, not on a
  // routine dead token alongside a live one.
  if (roll.status === "failed") functions.logger.error("[notify] delivery", logFields);
  else if (roll.status === "sent" || roll.status === "no_tokens") functions.logger.info("[notify] delivery", logFields);
  else functions.logger.warn("[notify] delivery", logFields);

  if (!persisted) return roll;   // inbox write failed — nothing to record on

  const delivery = {
    status: roll.status,
    priority: n.priority,
    attempts,
    tokenCount: Math.max(rows.length, (prior && Number(prior.tokenCount)) || 0),
    okCount: priorOk + roll.ok,
    failedCount: roll.failed,
    lastAttemptAt: now.toISOString(),
    firstAttemptAt: firstAttemptAt || now.toISOString(),
    // Latest row per device: this attempt's rows replace that device's older row.
    results: [
      ...((prior && Array.isArray(prior.results)) ? prior.results.filter(p => !rows.some(r => r.tk === p.tk)) : []),
      ...ND.publicResults(rows),
    ].slice(-12),
  };
  if (roll.ok > 0) delivery.sentAt = now.toISOString();
  else if (prior && prior.sentAt) delivery.sentAt = prior.sentAt;
  try {
    // A WriteBatch can only be committed once, so each retry builds a fresh one.
    await withWriteRetry(() => {
      const batch = db.batch();
      // Merge-update ONLY the delivery map — read/title/receipts are never
      // touched, so a "mark read" from the app or a device receipt that lands
      // a moment earlier can't be overwritten by this record write.
      batch.set(inboxRef(userKey, nid), { delivery }, { mergeFields: ["delivery"] });
      if (roll.retryTokens.length) {
        batch.set(queueRef(userKey, nid), {
          userKey, nid, attempts, notif: n, tokens: roll.retryTokens,
          nextAttemptAt: new Date(now.getTime() + roll.nextAttemptMs).toISOString(),
          createdAt: firstAttemptAt || now.toISOString(),
          lastError: rows.filter(r => !r.ok).map(r => r.code).join(",").slice(0, 300),
        });
      } else {
        batch.delete(queueRef(userKey, nid));
      }
      return batch.commit();
    }, "delivery-record");
  } catch (e) {
    // The push itself already happened; only the bookkeeping failed. The queue
    // lease (if still there) makes the sweep look at it again.
    functions.logger.error("[notify] delivery record write FAILED", { userKey, nid, error: e.message });
  }
  return roll;
}

// Single delivery chokepoint for every user-level notification. Returns a small
// summary ({status, nid, ...}) that callers may ignore.
// `extra` (announcements, 2026-10-06): additional fields stored on the inbox
// record only (kind, broadcastId, headline, from, attachments…). Spread FIRST
// so it can never override the record's own fields (read, delivery, title…).
async function deliver(user, notif, extra = null) {
  if (!user) {
    functions.logger.warn("[notify] no recipient — not delivered", { title: notif && notif.title });
    return { status: "no_recipient" };
  }
  const userKey = inboxKeyOf(user);
  const n = ND.normalizeNotif(notif);
  const to = user.name || userKey || "?";
  if (!userKey) {
    functions.logger.error("[notify] recipient has no inbox key — not delivered", { title: n.title });
    return { status: "no_recipient" };
  }
  const nowMs = Date.now();
  const nid = ND.notifDocId(userKey, n, nowMs);
  const createdAt = new Date(nowMs).toISOString();
  const tokens = getTokens(user);

  // 1. Persist — the record, plus a push lease, in one atomic batch.
  let persisted = false;
  try {
    await withWriteRetry(() => {
      const batch = db.batch();
      batch.create(inboxRef(userKey, nid), {
        ...(extra && typeof extra === "object" ? extra : {}),
        // Same fields the bell has always read (title/body/jobId/section/view/
        // needId/createdAt/read) — additive only.
        title: n.title, body: n.body, jobId: n.jobId, section: n.section,
        view: n.view, needId: n.needId,
        category: n.category, priority: n.priority,
        link: ND.deepLinkOf(n, nid),
        createdAt,
        read: false,
        delivery: { status: tokens.length ? "pending" : "no_tokens", priority: n.priority,
          attempts: 0, tokenCount: tokens.length },
      });
      if (tokens.length) {
        batch.set(queueRef(userKey, nid), {
          userKey, nid, attempts: 0, notif: n, tokens: null,   // null = "all current tokens"
          nextAttemptAt: new Date(nowMs + ND.LEASE_MS).toISOString(),
          createdAt, lastError: "",
        });
      }
      return batch.commit();
    }, "inbox");
    persisted = true;
  } catch (e) {
    if (e && (e.code === 6 || /already exists/i.test(e.message || ""))) {
      functions.logger.info("[notify] duplicate suppressed (same event already delivered)", { to, userKey, nid, title: n.title.slice(0, 80) });
      return { status: "duplicate", nid };
    }
    // Could not store the record. Still push — a banner is better than nothing —
    // but this is a real loss of the durable copy, so it logs at ERROR.
    functions.logger.error("[notify] INBOX WRITE FAILED — push only", { to, userKey, nid, title: n.title, error: e.message, code: e.code });
  }

  if (!tokens.length) {
    functions.logger.warn("[notify] delivery", { to, userKey, nid, category: n.category || "", priority: n.priority,
      title: n.title.slice(0, 80), status: "no_tokens", tokens: 0, persisted });
    return { status: "no_tokens", nid, persisted };
  }

  // 2 + 3. Push to every device and record the outcome.
  const roll = await attemptPush({ userKey, nid, n, tokens, attempts: 1, persisted, firstAttemptAt: createdAt, to });
  return { ...roll, nid, persisted, retryTokens: undefined };
}

// deliver() but gated on the recipient's per-person toggle. Used by the wave-2
// nudges so anyone can mute a category without losing the rest.
async function deliverIfWanted(user, key, notif) {
  if (!user) return deliver(null, notif);
  if (!wantsNotif(user, key)) {
    functions.logger.info("[notify] muted by recipient pref", { to: user.name, category: key, title: notif && notif.title });
    return { status: "muted" };
  }
  return deliver(user, { category: key, ...notif });
}

// ─────────────────────────────────────────────────────────────
// SCHEDULED — pushRetrySweep (every 5 minutes)
// Re-sends pushes that failed transiently, and pushes whose function died
// between "record persisted" and "push recorded" (expired lease). The inbox
// record already exists in both cases; this only retries the attention layer.
// Gives up after ND.MAX_ATTEMPTS, or once the notification is older than
// ND.PUSH_STALE_MS (the bell still has it). Single-field query on
// nextAttemptAt — no composite index needed.
// ─────────────────────────────────────────────────────────────
exports.pushRetrySweep = functions.pubsub
  .schedule("every 5 minutes")
  .onRun(async () => {
    const nowIso = new Date().toISOString();
    const snap = await db.collection("pushQueue").where("nextAttemptAt", "<=", nowIso).limit(100).get();
    if (snap.empty) return null;
    const users = await getUsers();
    let retried = 0, expired = 0, gone = 0;
    for (const qd of snap.docs) {
      const q = qd.data() || {};
      const { userKey, nid } = q;
      const n = ND.normalizeNotif(q.notif || {});
      const age = Date.now() - new Date(q.createdAt || 0).getTime();
      const attemptsDone = Number(q.attempts) || 0;
      const user = users.find(u => inboxKeyOf(u) === userKey) || null;
      const itemSnap = await inboxRef(userKey, nid).get().catch(() => null);
      const markGaveUp = async (status, reason) => {
        functions.logger.error("[notify] delivery", { to: user && user.name, userKey, nid, title: n.title.slice(0, 80),
          status, attempt: attemptsDone, reason, lastError: q.lastError || "" });
        const batch = db.batch();
        if (itemSnap && itemSnap.exists) {
          batch.set(inboxRef(userKey, nid), { delivery: { ...(itemSnap.data().delivery || {}), status,
            gaveUpAt: nowIso, gaveUpReason: reason } }, { mergeFields: ["delivery"] });
        }
        batch.delete(qd.ref);
        await batch.commit().catch(e => functions.logger.error("[notify] sweep record FAILED", { nid, error: e.message }));
      };
      if (!itemSnap || !itemSnap.exists) { await qd.ref.delete().catch(() => {}); gone++; continue; }
      if (itemSnap.data().read) {
        // They already saw it in the app — ringing the phone now is just noise.
        await qd.ref.delete().catch(() => {});
        await inboxRef(userKey, nid).set({ delivery: { ...(itemSnap.data().delivery || {}), status: "read_before_push" } },
          { mergeFields: ["delivery"] }).catch(() => {});
        gone++; continue;
      }
      if (age > ND.PUSH_STALE_MS) { await markGaveUp("expired", "older than push window — inbox only"); expired++; continue; }
      if (attemptsDone >= ND.MAX_ATTEMPTS) { await markGaveUp("failed", "max attempts"); expired++; continue; }
      if (!user) { await markGaveUp("failed", "recipient no longer in team list"); expired++; continue; }
      if (user.active === false) { await markGaveUp("failed", "recipient deactivated"); expired++; continue; }
      const current = getTokens(user);
      // tokens === null → lease expired before the first attempt was recorded: all devices.
      const tokens = Array.isArray(q.tokens) ? q.tokens.filter(t => current.includes(t)) : current;
      if (!tokens.length) { await markGaveUp(current.length ? "failed" : "no_tokens", "no live tokens left to retry"); expired++; continue; }
      await attemptPush({ userKey, nid, n, tokens, attempts: attemptsDone + 1, persisted: true,
        firstAttemptAt: q.createdAt, to: user.name, prior: itemSnap.data().delivery || null });
      retried++;
    }
    functions.logger.info("[pushRetrySweep] ran", { due: snap.size, retried, expired, gone });
    return null;
  });

// ─────────────────────────────────────────────────────────────
// CALLABLE — pushReceipt
// The service worker calls this after it shows a notification, so a record can
// say "FCM accepted it" AND "the device actually displayed it". That is the
// difference between a push-service problem and a device problem. Best-effort:
// the SW never retries, and nothing depends on a receipt arriving. Writes only
// `receipts` + `displayedAt` on an EXISTING inbox item (never creates one).
// ─────────────────────────────────────────────────────────────
exports.pushReceipt = functions.https.onCall(async (data) => {
  requireAppKey(data);
  const userKey = String((data && data.uk) || "").slice(0, 120);
  const nid = String((data && data.nid) || "").slice(0, 80);
  if (!userKey || !nid || userKey.includes("/") || nid.includes("/")) return { ok: false };
  const ref = inboxRef(userKey, nid);
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const cur = snap.data() || {};
      const receipts = Array.isArray(cur.receipts) ? cur.receipts.slice(-9) : [];
      const at = new Date().toISOString();
      receipts.push({
        tk: String((data && data.tk) || "").slice(0, 12),
        at,
        shown: !!(data && data.shown),
        visible: !!(data && data.visible),   // an app window was open + visible
      });
      // Top-level fields, NOT inside `delivery`: the server's delivery-record
      // write replaces that whole map and could race a fast phone's receipt.
      tx.set(ref, { receipts, displayedAt: cur.displayedAt || at }, { mergeFields: ["receipts", "displayedAt"] });
    });
  } catch (e) {
    functions.logger.warn("[pushReceipt] write failed", { userKey, nid, error: e.message });
    return { ok: false };
  }
  return { ok: true };
});

// ─────────────────────────────────────────────────────────────
// CALLABLES — office messages: broadcasts → announcements
// v511 (Koy, 2026-10-05): "send out a notification to either everyone or select
// people with a custom message". v513 (2026-10-06, approved mockup): three kinds —
// "announcement" (one-way), "important" (each person taps Got it; pinned on My
// Day until they do; weekday-morning reminder), "discussion" (a group thread;
// every reply notifies everyone in it) — plus photo / file attachments.
// Sending, history, the seen list and Remind are office only: requireBroadcaster
// = the live-PIN gate (requireAdmin) + ND.isBroadcaster. Opening a message, Got
// it and replying are for the people it was sent to: requireMember (their own
// live PIN) + ND.isParticipant. Every message and reply goes through deliver()
// (bell first, push, pushRetrySweep retries), with the kind / headline / sender /
// attachments stored on the bell copy via deliver's `extra`. deliver(), NOT
// deliverIfWanted — office messages have no mute toggle. Ids are client-minted
// and become eventKeys, so a double tap or a retried call never pings twice.
// broadcasts/{id} (+ /replies) is function-only: the rules' deny-all catch-all
// covers it, no rules change. Test sends go to the sender and aren't recorded.
// ─────────────────────────────────────────────────────────────
async function requireBroadcaster(data) {
  const user = await requireAdmin(data);
  if (!ND.isBroadcaster(user)) {
    throw new functions.https.HttpsError("permission-denied", "Only the office can send team notifications.");
  }
  return user;
}

// Any active team member, proven by their own live PIN. Matched by id first
// (the app sends identity.id), then by name — and among same-name records
// (Justin is listed twice) the one whose PIN matches, so the right record wins.
async function requireMember(data) {
  requireAppKey(data);
  const by = String((data && data.by) || "").trim().toLowerCase();
  const pin = String((data && data.pin) || "");
  const uid = String((data && data.uid) || "");
  if ((!by && !uid) || !pin) throw new functions.https.HttpsError("permission-denied", "Sign in again to open this.");
  const users = await getUsers();
  const live = users.filter(u => u && u.active !== false && u.pin && String(u.pin) === pin);
  const user = (uid && live.find(u => u.id === uid)) || live.find(u => String(u.name || "").trim().toLowerCase() === by) || null;
  if (!user) throw new functions.https.HttpsError("permission-denied", "Sign in again to open this.");
  return user;
}

const broadcastRef = (id) => db.collection("broadcasts").doc(id);
const cleanId = (v, re, what) => {
  const id = String(v || "").trim();
  if (!re.test(id)) throw new functions.https.HttpsError("invalid-argument", `Bad ${what} id.`);
  return id;
};
// The bell-copy fields every message / reply / reminder carries (deliver extra).
const announceExtra = (b, more = {}) => ({
  kind: ND.normalizeKind(b.kind), broadcastId: b.id, headline: String(b.title || "").slice(0, 80),
  from: String(b.by || "").slice(0, 80), attachments: Array.isArray(b.attachments) ? b.attachments : [],
  label: String(b.label || "").slice(0, 80), ...more,
});
// Deliver to many users, 10 at a time, never throwing.
async function deliverMany(users, notif, extra, tag) {
  const out = [];
  for (let i = 0; i < users.length; i += 10) {
    const chunk = users.slice(i, i + 10);
    const rs = await Promise.all(chunk.map(u => deliver(u, notif, extra).catch(e => {
      functions.logger.error(`[${tag}] deliver threw`, { to: u.name, error: e.message });
      return { status: "error" };
    })));
    chunk.forEach((u, k) => out.push({ user: u, status: (rs[k] && rs[k].status) || "unknown", persisted: rs[k] && rs[k].persisted }));
  }
  return out;
}

// The send itself, as `sender` (an already-gated settings/users record). Two
// callers, ONE body (Duet write access D9 ship 10, 2026-11-03): the callable
// below after requireBroadcaster, and duetApi's broadcast.send in-process as
// Koy's record after its own isBroadcaster check — never a copy of this code.
async function sendBroadcastAs(sender, data) {
  const id = cleanId(data && data.id, ND.BROADCAST_ID_RE, "broadcast");
  const body = String((data && data.body) || "").trim().slice(0, 1000);
  if (!body) throw new functions.https.HttpsError("invalid-argument", "Write a message first.");
  const title = String((data && data.title) || "").trim().slice(0, 80) || `Message from ${sender.name}`;
  const label = String((data && data.label) || "").trim().slice(0, 80);
  const kind = ND.normalizeKind(data && data.kind);
  const attachments = ND.cleanAttachments(data && data.attachments);
  const test = !!(data && data.test);
  const users = await getUsers();
  const picked = ND.resolveBroadcastRecipients(users, data && data.to, sender, test, inboxKeyOf);
  if (!picked.length) throw new functions.https.HttpsError("invalid-argument", "Pick at least one person.");
  const at = new Date().toISOString();
  const b = { id, by: sender.name, at, title, body, label, kind, attachments };
  const notif = { title: ND.broadcastPushTitle(kind, title), body, category: "broadcast",
    view: "announce", needId: id, eventKey: test ? `${id}_test` : id };
  const delivered = await deliverMany(picked, notif, announceExtra(b, { test }), "broadcast");
  // key + nid make each person's bell copy findable later (seen list, Got it,
  // My Day pin). Deterministic from the eventKey, so right even for a resend.
  const results = delivered.map(r => ({ name: r.user.name, status: r.status, persisted: r.persisted,
    key: inboxKeyOf(r.user), nid: ND.notifDocId(inboxKeyOf(r.user), ND.normalizeNotif(notif), 0) }));
  const summary = ND.summarizeBroadcast(results);
  functions.logger.info("[broadcast] sent", { id, by: sender.name, kind, test, label, title: title.slice(0, 80),
    attachments: attachments.length, total: summary.total, phone: summary.phone, retrying: summary.retrying.length,
    bellOnly: summary.bellOnly.length, notSaved: summary.notSaved.length });
  if (!test) {
    await broadcastRef(id).set({
      ...b, to: results.map(r => r.name), summary, replyCount: 0,
      recipients: results.map(r => ({ name: r.name, key: r.key, nid: r.nid })),
    }).catch(e => functions.logger.error("[broadcast] record write FAILED", { id, error: e.message }));
  }
  return { ok: true, id, test, kind, title, summary };
}
exports.sendBroadcast = functions.https.onCall(async (data) => {
  const sender = await requireBroadcaster(data);
  return sendBroadcastAs(sender, data);
});

// Read every recipient's bell copy of one broadcast record → seen states.
async function broadcastSeenRows(b) {
  const recips = Array.isArray(b && b.recipients) ? b.recipients : [];
  return Promise.all(recips.map(async (r) => {
    if (!r || !r.key || !r.nid) return { name: (r && r.name) || "?", key: (r && r.key) || "", ...ND.seenStateOf(null) };
    const snap = await inboxRef(r.key, r.nid).get().catch(() => null);
    const item = snap && snap.exists ? snap.data() : null;
    const updated = snap && snap.updateTime && typeof snap.updateTime.toDate === "function" ? snap.updateTime.toDate().toISOString() : "";
    return { name: r.name, key: r.key, ...ND.seenStateOf(item, updated) };
  }));
}

exports.listBroadcasts = functions.https.onCall(async (data) => {
  await requireBroadcaster(data);
  // 12 for Bell → Send → Recently sent; My Day → Sent asks for more (v514), capped.
  const n = Math.min(30, Math.max(1, parseInt(data && data.limit, 10) || 12));
  const snap = await db.collection("broadcasts").orderBy("at", "desc").limit(n).get();
  const items = await Promise.all(snap.docs.map(async (d) => {
    const b = d.data() || {};
    const seen = Array.isArray(b.recipients) ? ND.summarizeSeen(await broadcastSeenRows(b)) : null;
    return { id: b.id || d.id, by: b.by || "", at: b.at || "", title: b.title || "", body: b.body || "",
      label: b.label || "", count: Array.isArray(b.to) ? b.to.length : 0, summary: b.summary || null,
      kind: ND.normalizeKind(b.kind), attachments: Array.isArray(b.attachments) ? b.attachments.length : 0,
      replyCount: Number(b.replyCount) || 0,
      opened: seen ? seen.opened : null, acked: seen ? seen.acked : null };
  }));
  return { items };
});

// Who has seen one broadcast, person by person (bell → Send → Recently sent).
exports.broadcastSeen = functions.https.onCall(async (data) => {
  await requireBroadcaster(data);
  const id = cleanId(data && data.id, ND.BROADCAST_ID_RE, "broadcast");
  const snap = await broadcastRef(id).get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "That message isn't on record.");
  const b = snap.data() || {};
  const seen = ND.summarizeSeen(await broadcastSeenRows(b));
  return { id, title: b.title || "", at: b.at || "", kind: ND.normalizeKind(b.kind),
    replyCount: Number(b.replyCount) || 0, ...seen, people: seen.people.map(p => ({ name: p.name, state: p.state, at: p.at })) };
});

// Open one message (the people it was sent to, the sender, or the office): the
// full message, its attachments, my Got it, and — for a discussion — the thread.
exports.broadcastOpen = functions.https.onCall(async (data) => {
  const me = await requireMember(data);
  const id = cleanId(data && data.id, ND.BROADCAST_ID_RE, "message");
  const snap = await broadcastRef(id).get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "That message isn't on record any more.");
  const b = snap.data() || {};
  const myKey = inboxKeyOf(me);
  if (!ND.isParticipant(b, myKey, me.name) && !ND.isBroadcaster(me)) {
    throw new functions.https.HttpsError("permission-denied", "This message wasn't sent to you.");
  }
  const mine = (Array.isArray(b.recipients) ? b.recipients : []).find(r => r && r.key === myKey) || null;
  let myAckAt = "";
  if (mine && mine.nid) {
    const it = await inboxRef(myKey, mine.nid).get().catch(() => null);
    myAckAt = (it && it.exists && it.data().ackAt) || "";
  }
  let replies = [];
  if (ND.normalizeKind(b.kind) === "discussion") {
    const rs = await broadcastRef(id).collection("replies").orderBy("at", "asc").limit(300).get();
    replies = rs.docs.map(d => { const r = d.data() || {}; return { id: d.id, by: r.by || "", at: r.at || "", text: r.text || "",
      attachments: Array.isArray(r.attachments) ? r.attachments : [] }; });
  }
  return { id, kind: ND.normalizeKind(b.kind), title: b.title || "", body: b.body || "", by: b.by || "", at: b.at || "",
    label: b.label || "", count: Array.isArray(b.to) ? b.to.length : 0, attachments: Array.isArray(b.attachments) ? b.attachments : [],
    isRecipient: !!mine, myAckAt, replies };
});

// Got it on an Important message. Stamps the person's own bell copy (ackAt +
// read) server-side — the rules only let the app flip `read`, so a Got it can't
// be faked by editing the bell. Idempotent: a second tap keeps the first time.
exports.ackBroadcast = functions.https.onCall(async (data) => {
  const me = await requireMember(data);
  const id = cleanId(data && data.id, ND.BROADCAST_ID_RE, "message");
  const snap = await broadcastRef(id).get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "That message isn't on record any more.");
  const b = snap.data() || {};
  const myKey = inboxKeyOf(me);
  const mine = (Array.isArray(b.recipients) ? b.recipients : []).find(r => r && r.key === myKey);
  if (!mine || !mine.nid) throw new functions.https.HttpsError("permission-denied", "This message wasn't sent to you.");
  const ref = inboxRef(myKey, mine.nid);
  let ackAt = new Date().toISOString();
  await db.runTransaction(async (tx) => {
    const it = await tx.get(ref);
    if (it.exists && it.data().ackAt) { ackAt = it.data().ackAt; return; }
    tx.set(ref, { ackAt, read: true }, { mergeFields: ["ackAt", "read"] });
  });
  functions.logger.info("[broadcast] got it", { id, by: me.name, ackAt });
  return { ok: true, ackAt };
});

// A reply in a Discussion. Stored under the message; every OTHER person in it
// (the recipients + the sender) gets a notification — Koy: "Everyone in it".
exports.replyBroadcast = functions.https.onCall(async (data) => {
  const me = await requireMember(data);
  const id = cleanId(data && data.id, ND.BROADCAST_ID_RE, "message");
  const rid = cleanId(data && data.rid, ND.REPLY_ID_RE, "reply");
  const text = String((data && data.text) || "").trim().slice(0, 1000);
  const attachments = ND.cleanAttachments(data && data.attachments, 6);
  if (!text && !attachments.length) throw new functions.https.HttpsError("invalid-argument", "Write a reply first.");
  const snap = await broadcastRef(id).get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "That discussion isn't on record any more.");
  const b = snap.data() || {};
  if (ND.normalizeKind(b.kind) !== "discussion") throw new functions.https.HttpsError("failed-precondition", "Replies are only for discussions.");
  const myKey = inboxKeyOf(me);
  if (!ND.isParticipant(b, myKey, me.name)) throw new functions.https.HttpsError("permission-denied", "You're not in this discussion.");
  const at = new Date().toISOString();
  try {
    await broadcastRef(id).collection("replies").doc(rid).create({ by: me.name, byKey: myKey, at, text, attachments });
  } catch (e) {
    if (e && (e.code === 6 || /already exists/i.test(e.message || ""))) return { ok: true, duplicate: true };
    throw e;
  }
  await broadcastRef(id).set({ replyCount: admin.firestore.FieldValue.increment(1), lastReplyAt: at, lastReplyBy: me.name },
    { merge: true }).catch(e => functions.logger.warn("[broadcast] reply count write failed", { id, error: e.message }));
  const users = await getUsers();
  const keys = new Set((Array.isArray(b.recipients) ? b.recipients : []).map(r => r && r.key).filter(Boolean));
  const senderUser = users.find(u => String(u.name || "").trim().toLowerCase() === String(b.by || "").trim().toLowerCase());
  if (senderUser) keys.add(inboxKeyOf(senderUser));
  keys.delete(myKey);
  const others = users.filter(u => u && u.active !== false && keys.has(inboxKeyOf(u)));
  const first = String(me.name || "").split(/\s+/)[0] || me.name;
  const notif = { title: ND.broadcastPushTitle("discussion", b.title), body: `${first}: ${text || "sent a photo"}`.slice(0, 1000),
    category: "broadcast_reply", view: "announce", needId: id, eventKey: `${id}_${rid}` };
  const out = await deliverMany(others, notif, announceExtra(b, { replyBy: me.name }), "broadcast-reply");
  functions.logger.info("[broadcast] reply", { id, by: me.name, notified: out.length });
  return { ok: true, at, notified: out.length };
});

// Office "Remind the ones who haven't": Important → everyone without Got it;
// Announcement / Discussion → everyone who hasn't opened it.
async function remindUnconfirmed(b, nonce, users) {
  const rows = await broadcastSeenRows(b);
  const kind = ND.normalizeKind(b.kind);
  const pending = rows.filter(r => kind === "important" ? r.state !== "acked" : !["acked", "opened"].includes(r.state));
  const byKey = new Map((users || []).filter(u => u && u.active !== false).map(u => [inboxKeyOf(u), u]));
  const targets = pending.map(r => byKey.get(r.key)).filter(Boolean);
  const notif = { title: `Reminder · ${ND.broadcastPushTitle(kind, b.title)}`.slice(0, 120),
    body: kind === "important" ? "Still needs your Got it." : String(b.body || "").slice(0, 300),
    category: "broadcast_reminder", view: "announce", needId: b.id, eventKey: `${b.id}_rem_${nonce}` };
  await deliverMany(targets, notif, announceExtra(b, { reminder: true }), "broadcast-remind");
  return targets.map(u => u.name);
}

exports.remindBroadcast = functions.https.onCall(async (data) => {
  const me = await requireBroadcaster(data);
  const id = cleanId(data && data.id, ND.BROADCAST_ID_RE, "message");
  const nonce = cleanId(data && data.nonce, ND.REPLY_ID_RE, "reminder");
  const snap = await broadcastRef(id).get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "That message isn't on record.");
  const names = await remindUnconfirmed(snap.data() || {}, nonce, await getUsers());
  functions.logger.info("[broadcast] remind", { id, by: me.name, count: names.length });
  return { ok: true, reminded: names };
});

// Weekday mornings: anyone still missing Got it on an Important message sent at
// least 12 h ago gets one reminder per day, for up to 3 mornings (Koy: pinned on
// My Day until Got it, plus a reminder the next morning). The eventKey is the
// date, so a re-run the same morning can't double-ping.
exports.importantGotItReminder = functions.pubsub
  .schedule("35 6 * * 1-5").timeZone(TZ)
  .onRun(async () => {
    const snap = await db.collection("broadcasts").where("kind", "==", "important").limit(50).get();
    if (snap.empty) return null;
    const users = await getUsers();
    const now = Date.now();
    const ymd = new Date().toLocaleDateString("en-CA", { timeZone: TZ }).replace(/-/g, "");
    let msgs = 0, people = 0;
    for (const d of snap.docs) {
      const b = d.data() || {};
      const age = now - new Date(b.at || 0).getTime();
      if (!(age >= 12 * 3600e3 && age <= 4 * 86400e3)) continue;
      const names = await remindUnconfirmed(b, `r_auto${ymd}`, users);
      if (names.length) { msgs++; people += names.length; }
    }
    functions.logger.info("[importantGotItReminder] ran", { messages: msgs, people });
    return null;
  });

// ─── Notification Doctor — test push to a single user ───────────────────────
// Lets the in-app diagnostic page send a push to a specific user and see
// per-token success/failure. Returns a JSON report instead of swallowing
// errors so the UI can show exactly which tokens are alive vs dead.
exports.sendTestPush = functions.https.onCall(async (data) => {
    requireAppKey(data);
  const { userId } = data || {};
  if (!userId) throw new functions.https.HttpsError("invalid-argument", "userId required");
  const users = await getUsers();
  const user = users.find(u => u.id === userId);
  if (!user) throw new functions.https.HttpsError("not-found", `user ${userId} not in settings/users`);
  const tokens = getTokens(user);
  if (tokens.length === 0) {
    return { ok: false, reason: "no-tokens", message: `${user.name} has no FCM tokens registered.` };
  }
  const title = "Test push from Command Center";
  const body  = `If you see this, your notifications are working. ${new Date().toLocaleTimeString()}`;
  // Same message builder as every real push (functions/notifyDelivery.js), so
  // a passing test proves the production payload shape — not a lookalike.
  // No inbox record: a test should not clutter the bell.
  const n = ND.normalizeNotif({ title, body, category: "test", priority: "high" });
  const nid = `test-${Date.now().toString(36)}`;
  const messages = tokens.map(t => {
    const m = ND.buildMessage(t, n, { nid, userKey: "" });
    m.data.__test = "1";   // marker so the client knows this is a doctor test push
    return m;
  });
  let rows;
  try {
    rows = ND.summarizeResults(tokens, await messaging.sendEach(messages), null);
  } catch (e) {
    rows = ND.summarizeResults(tokens, null, e);
  }
  const results = rows.map(r => ({
    token: r.token.slice(0, 20) + "…",
    ok: r.ok,
    ...(r.ok ? { messageId: r.messageId } : { error: r.error, code: r.code, stale: r.kind === "stale", kind: r.kind }),
  }));
  const dead = rows.filter(r => !r.ok && r.kind === "stale").map(r => r.token);
  if (dead.length) await removeStaleTokens(dead);
  functions.logger.info("[sendTestPush]", { to: user.name, tokens: rows.length, ok: rows.filter(r => r.ok).length,
    errors: rows.filter(r => !r.ok).map(r => `${r.tk}:${r.code}`) });
  return {
    ok: results.some(r => r.ok),
    user: user.name,
    tokenCount: tokens.length,
    results,
  };
});

// ─── Manual re-nudge — a button in the app re-pings the ONE person responsible
// for an open item (question / CO / punch / RT). Respects that person's
// `renudge` toggle. Returns a small report so the UI can toast the result.
exports.reNudge = functions.https.onCall(async (data) => {
    requireAppKey(data);
  const { toName, title, body, jobId, section, view, needId, key } = data || {};
  if (!toName) throw new functions.https.HttpsError("invalid-argument", "toName required");
  const users = await getUsers();
  const n = String(toName).toLowerCase().trim();
  const user = userByName(users, n);
  if (!user) return { ok: false, reason: "not-found", message: `${toName} isn't in the team list.` };
  if (!wantsNotif(user, key || "renudge")) return { ok: false, reason: "muted", message: `${user.name} has manual reminders turned off.` };
  const tokens = getTokens(user);
  // Inbox write happens even with zero tokens — the reminder always lands
  // in their in-app bell, push is best-effort on top.
  // v446: optional view + needId (My Day "Nudge") — lands on the task, not a job.
  await deliver(user, {
    title: title || "Reminder",
    body:  body  || "You have an open item that needs attention.",
    jobId: jobId || "",
    section: section || "",
    view: String(view || "").slice(0, 32),
    needId: String(needId || "").slice(0, 80),
  });
  return { ok: true, to: user.name, tokenCount: tokens.length };
});

// Notify approvers when someone requests time off. Recipients = all admins/managers
// + the requester's own coordinator. Gated by the `timeoff_requested` pref
// (default on). Inbox write always happens; push is best-effort on top.
exports.notifyTimeOffRequest = functions.https.onCall(async (data) => {
    requireAppKey(data);
  const { requesterName, start, end, note, usePaid } = data || {};
  if (!requesterName) throw new functions.https.HttpsError("invalid-argument", "requesterName required");
  const users = await getUsers();
  const accessOf = (u) => {
    if (u.access) return u.access;
    const m = { admin:"admin", justin:"admin", jeromy:"manager", foreman:"standard", lead:"limited", crew:"limited" };
    return m[u.role] || "limited";
  };
  // Find the requester's coordinator (their own if foreman, else their foreman's).
  const reqUser = users.find(u => (u.name||"").toLowerCase() === String(requesterName).toLowerCase());
  let coordName = "";
  if (reqUser) {
    if ((reqUser.title||reqUser.role)==="foreman" && reqUser.coordinator) coordName = reqUser.coordinator;
    else if (reqUser.foremanId) { const fm = users.find(u=>u.id===reqUser.foremanId); coordName = (fm&&fm.coordinator)||""; }
  }
  const targets = users.filter(u => {
    const acc = accessOf(u);
    if (acc==="admin" || acc==="manager") return true;
    if (coordName && (u.name||"").toLowerCase()===String(coordName).toLowerCase()) return true;
    return false;
  });
  const range = (end && end!==start) ? `${start} → ${end}` : start;
  const payTag = usePaid===false ? " (unpaid)" : " (PTO)";
  const seen = new Set();
  const sends = [];
  for (const u of targets) {
    const id = u.id || u.name;
    if (seen.has(id)) continue; seen.add(id);
    if (!wantsNotif(u, "timeoff_requested")) continue;
    sends.push(deliver(u, {
      title: "Time off requested",
      body: `${requesterName} requested ${range}${payTag}${note?` — ${note}`:""}`,
      jobId: "",
      section: "timeoff",
    }));
  }
  await Promise.all(sends);
  return { ok: true, notified: sends.length };
});

// ─────────────────────────────────────────────────────────────
// TIME-OFF DECISION → the requester (v549, UX batch 2)
// Approve / Deny used to tell nobody: the requester kept opening Time Off to
// check. Both decision paths (Time Off page, My Day row) write
// settings/timeOffRequests, so this trigger diffs before/after and pushes each
// requester whose request changed status (approved, not approved, or back to
// pending after an Undo). Pure diff in ./timeOffDecision.js
// (scripts/timeoff-decision-test.js). Gated by the requester's
// `timeoff_decided` pref (default on). Read-only on Firestore apart from the
// inbox records deliver() always writes.
// ─────────────────────────────────────────────────────────────
const { timeOffDecisionPushes } = require("./timeOffDecision.js");
const { jobEventsDiff } = require("./jobEvents.js"); // v551: job change log (UX batch 0)
exports.onTimeOffDecision = functions.firestore
  .document("settings/timeOffRequests")
  .onUpdate(async (change) => {
    const before = (change.before.data() || {}).list || [];
    const after = (change.after.data() || {}).list || [];
    const pushes = timeOffDecisionPushes(before, after, new Date());
    if (!pushes.length) return null;
    const users = await getUsers();
    await Promise.all(pushes.map(async (p) => {
      const user = userByName(users, String(p.requesterName).toLowerCase().trim());
      if (!user) {
        functions.logger.warn("[timeoff] requester not in team list — decision not delivered", { name: p.requesterName, status: p.status });
        return;
      }
      await deliverIfWanted(user, "timeoff_decided", { title: p.title, body: p.body, jobId: "", section: "timeoff" });
    }));
    functions.logger.info("[timeoff] decision pushes", { count: pushes.length, statuses: pushes.map((p) => p.status) });
    return null;
  });

async function sendToName(name, notification) {
  if (!name || name === "Unassigned") return;
  const users = await getUsers();
  const n = name.toLowerCase().trim();
  const user = userByName(users, n);
  if (!user) {
    functions.logger.warn("[notify] recipient name not in team list — not delivered", { name, title: notification && notification.title });
    return;
  }
  await deliver(user, notification);
}

async function sendToRoles(roles, notification, excludeTokens = [], prefKey = null) {
  const users = await getUsers();
  const targets = users.filter(u => roles.includes(u.title) || roles.includes(u.role));
  const sends = [];
  for (const u of targets) {
    // excludeTokens means "this person already got the direct send" — skip the
    // whole user (push AND inbox) so nobody gets the same nudge twice.
    if (getTokens(u).some(t => excludeTokens.includes(t))) continue;
    if (prefKey && !wantsNotif(u, prefKey)) continue;
    sends.push(deliver(u, prefKey ? { category: prefKey, ...notification } : notification));
  }
  await Promise.all(sends);
}

// sendToName, but honoring the recipient's Settings → Notifications toggle.
// This is the DEFAULT for event sends (2026-07-10 honest-notifications pass):
// every NOTIF_CATEGORIES key the app renders must gate through wantsNotif
// somewhere on the server. Plain sendToName is reserved for Koy-personal
// ops sends that intentionally can't be muted.
async function sendToNameIfWanted(name, key, notification) {
  if (!name || name === "Unassigned") return;
  const users = await getUsers();
  const n = name.toLowerCase().trim();
  const user = userByName(users, n);
  if (!user) {
    functions.logger.warn("[notify] recipient name not in team list — not delivered", { name, category: key, title: notification && notification.title });
    return;
  }
  await deliverIfWanted(user, key, notification);
}

// Route a notification to the COORDINATOR who owns this job's foreman's book:
// foreman name → foreman user → .coordinator → that coordinator's tokens.
async function sendToJobCoordinator(foremanName, notification) {
  if (!foremanName) return;
  const users = await getUsers();
  const coord = coordUserOf(users, foremanName);
  if (!coord) return;
  await deliver(coord, notification);
}

// sendToJobCoordinator, but honoring the coordinator's pref toggle. Replaces
// the old admin/manager blast on most onJobUpdate branches: the person who
// owns this foreman's book gets the nudge, everyone else reads it in the app.
async function sendToJobCoordinatorIfWanted(foremanName, key, notification) {
  if (!foremanName) return;
  const users = await getUsers();
  const coord = coordUserOf(users, foremanName);
  if (!coord) return;
  await deliverIfWanted(coord, key, notification);
}

async function getTokenForName(name) {
  if (!name || name === "Unassigned") return [];
  const users = await getUsers();
  const n = name.toLowerCase().trim();
  const user = userByName(users, n);
  return user ? getTokens(user) : [];
}

function parseDate(str) {
  if (!str) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return new Date(str + "T12:00:00");
  const parts = str.split("/");
  if (parts.length === 3) {
    const [m, d, y] = parts.map(Number);
    if (m && d && y) return new Date(y, m - 1, d, 12, 0, 0);
  }
  return null;
}

function isDaysAway(dateStr, daysAway) {
  const target = parseDate(dateStr);
  if (!target) return false;
  const now = new Date(new Date().toLocaleString("en-US", { timeZone: TZ }));
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = Math.round((target - today) / (1000 * 60 * 60 * 24));
  return diff === daysAway;
}

function getQuestionIds(q) {
  if (!q || typeof q !== "object") return new Set();
  const ids = new Set();
  ["upper", "main", "basement"].forEach(f =>
    (q[f] || []).forEach(item => { if (item.id) ids.add(item.id); })
  );
  return ids;
}

function hasNewQuestions(beforeQ, afterQ) {
  const beforeIds = getQuestionIds(beforeQ);
  const afterIds  = getQuestionIds(afterQ);
  for (const id of afterIds) {
    if (!beforeIds.has(id)) return true;
  }
  return false;
}

// ─────────────────────────────────────────────────────────────
// FIRESTORE TRIGGER — jobs/{jobId} onUpdate
// ─────────────────────────────────────────────────────────────

const READY_TO_INVOICE_PUSH = false;   // v553: see "3. Ready to invoice" below
exports.onJobUpdate = functions.firestore
  .document("jobs/{jobId}")
  .onUpdate(async (change, context) => {
    const jobId  = context.params.jobId;
    const before = change.before.data()?.data || {};
    const after  = change.after.data()?.data  || {};
    const name   = after.name || "a job";

    // Diagnostic: log every invocation + WHICH top-level fields actually
    // differ between before and after. When the trigger fires but no branch
    // matches, this tells us exactly what the user changed (so we can see
    // whether they edited a field we don't watch for notifications, or
    // re-saved an already-equal value, or something else).
    const changedFields = [];
    const allKeys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const k of allKeys) {
      const bv = before[k], av = after[k];
      if (Array.isArray(bv) && Array.isArray(av)) {
        if (bv.length !== av.length) changedFields.push(`${k}[${bv.length}→${av.length}]`);
        else if (JSON.stringify(bv) !== JSON.stringify(av)) changedFields.push(`${k}(arr-edit)`);
      } else if (typeof bv === "object" && bv !== null && typeof av === "object" && av !== null) {
        if (JSON.stringify(bv) !== JSON.stringify(av)) changedFields.push(`${k}(obj-edit)`);
      } else if (bv !== av) {
        changedFields.push(k);
      }
    }
    functions.logger.info("[onJobUpdate] fired", {
      jobId, name, foreman: after.foreman, lead: after.lead,
      coCount: (after.changeOrders || []).length,
      changedFields: changedFields.length ? changedFields : ["(no field changed)"],
    });

    const tasks = [];
    // v553: this write came from the Simpro invoicing sync (dailySimproTotals). It marks
    // jobs Simpro already closed out, so it must not send "Finish complete — QC walk is
    // due" to the coordinator or a "Finish complete" notice to the GC / homeowner; on
    // the first run that would be 15 of each for jobs finished weeks ago.
    const _rawA = change.after.data() || {}, _rawB = change.before.data() || {};
    const bySimproSync = _rawA.saved_by === "Simpro sync" && _rawA.w !== _rawB.w;

    // ── Version lock telemetry (Phase 1, functions/versionLock.js) ──────────
    // Counts writes that landed WITHOUT a fresh app_build + w stamp in
    // settings/versionLockStats (shown in Settings → Devices). Non-fatal.
    tasks.push(VL.noteUnstampedJobWrite(db, functions.logger, {
      jobId, rawBefore: change.before.data() || {}, rawAfter: change.after.data() || {}, tz: TZ,
    }).catch((e) => functions.logger.warn("[versionLock] telemetry failed (non-fatal)", { jobId, error: e.message })));

    // ── 1. Foreman assigned / changed ─────────────────────────
    // Honest routing (2026-07-10): assignee + their book's coordinator, both
    // pref-gated. The admin/manager blast is gone — office reads it in-app.
    if (after.foreman && after.foreman !== before.foreman && after.foreman !== "Unassigned") {
      tasks.push(sendToNameIfWanted(after.foreman, "job_assigned", {
        title: "🔨 Job Assigned to You",
        body:  `You've been assigned as foreman on ${name}`,
        jobId, section: "Job Info",
      }));
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "job_assigned", {
        title: "🔨 Foreman Assigned",
        body:  `${after.foreman} assigned as foreman on ${name}`,
        jobId, section: "Job Info",
      }));
    }

    // ── 1b. Status update changed (irregular status like "needs a lift") ──
    // Fires on set, edit, and clear. The app shows this text on every card;
    // we also push it so foreman + admins know right away. Cleared = goes
    // back to normal, which we announce lightly so people stop chasing it.
    // v732 (Koy, Dec 6: "Typed only"): a status filled from a GC note or Set as status (statusUpdateAuto equals the
    // new text) sends no push; a typed status, or clearing one, still does.
    const autoStatus = !!after.statusUpdate && after.statusUpdateAuto === after.statusUpdate;
    if ((before.statusUpdate || "") !== (after.statusUpdate || "") && !autoStatus) {
      const cleared = !after.statusUpdate;
      const title   = cleared ? "✅ Status Cleared" : "⚠️ Status Update";
      const body    = cleared
        ? `${name} — status cleared`
        : `${name} — ${after.statusUpdate}`;
      tasks.push(sendToNameIfWanted(after.foreman, "status_update", {
        title, body, jobId, section: "Job Info",
      }));
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "status_update", {
        title, body, jobId, section: "Job Info",
      }));
    }

    // ── 2. Lead assigned / changed ────────────────────────────
    if (after.lead && after.lead !== before.lead && after.lead !== "Unassigned") {
      tasks.push(sendToNameIfWanted(after.lead, "job_assigned", {
        title: "📋 Job Assigned to You",
        body:  `You're the lead on ${name}`,
        jobId, section: "Job Info",
      }));
      tasks.push(sendToNameIfWanted(after.foreman, "lead_assigned", {
        title: "📋 Lead Assigned",
        body:  `${after.lead} assigned as lead on ${name}`,
        jobId, section: "Job Info",
      }));
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "lead_assigned", {
        title: "📋 Lead Assigned",
        body:  `${after.lead} assigned as lead on ${name}`,
        jobId, section: "Job Info",
      }));
    }

    // ── 3. Ready to invoice ───────────────────────────────────
    // One of two branches that keeps the admin/manager blast (billing is an
    // office-wide event) — but now pref-gated per user via the 4th arg.
    // v553 (Koy, 2026-10-17: "nobody uses the notification ready to invoice anyway"):
    // retired. Invoicing is tracked from Simpro now (dailySimproTotals → simproSync).
    if (READY_TO_INVOICE_PUSH && !before.readyToInvoice && after.readyToInvoice) {
      const foremanTokens = await getTokenForName(after.foreman);
      tasks.push(sendToNameIfWanted(after.foreman, "ready_invoice", {
        title: "💰 Ready to Invoice",
        body:  `${name} is ready to invoice`,
        jobId, section: "Job Info",
      }));
      tasks.push(sendToRoles(["admin", "manager"], {
        title: "💰 Ready to Invoice",
        body:  `${name} is ready to invoice`,
        jobId, section: "Job Info",
      }, foremanTokens, "ready_invoice"));
    }

    // ── 4. Quote converted to job ─────────────────────────────
    // The other office-wide blast that stays — pref-gated per user.
    if (before.type === "quote" && after.type !== "quote") {
      tasks.push(sendToRoles(["admin", "manager"], {
        title: "✅ Quote Converted to Job",
        body:  `${name} is now a job — ready for billing`,
        jobId, section: "Job Info",
      }, [], "quote_converted"));
    }

    // ── 5. Job prep complete ──────────────────────────────────
    if (!isCommercialJob(after) && !allPrepDone(before) && allPrepDone(after)) {   // Commercial mode: Job Start has its own rows
      tasks.push(sendToNameIfWanted(after.foreman, "prep_complete", {
        title: "✅ Job Prep Complete",
        body:  `Prep is done on ${name} — ready to roll`,
        jobId, section: "Job Info",
      }));
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "prep_complete", {
        title: "✅ Job Prep Complete",
        body:  `${name} prep is complete`,
        jobId, section: "Job Info",
      }));
    }

    // ── 6. QC walk needs to be scheduled ─────────────────────
    if (!isCommercialJob(after) && before.qcStatus !== "needs" && after.qcStatus === "needs") {
      tasks.push(sendToNameIfWanted(after.foreman, "qc_ready", {
        title: "🔍 QC Walk Ready to Schedule",
        body:  `${name} is ready for a QC walk — please schedule it`,
        jobId, section: "QC",
      }));
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "qc_ready", {
        title: "🔍 QC Walk Ready to Schedule",
        body:  `${name} is ready for a QC walk`,
        jobId, section: "QC",
      }));
    }

    // ── 6b. QC passed (pass or fixed) ────────────────────────
    const wasPass = after.qcStatus === "pass" || after.qcStatus === "fixed";
    const wasPassBefore = before.qcStatus === "pass" || before.qcStatus === "fixed";
    if (!isCommercialJob(after) && !wasPassBefore && wasPass) {
      tasks.push(sendToNameIfWanted(after.foreman, "qc_passed", {
        title: "✅ QC Passed",
        body:  `${name} — all QC items resolved, QC is now passing`,
        jobId, section: "QC",
      }));
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "qc_passed", {
        title: "✅ QC Passed",
        body:  `${name} — all QC items resolved, QC is now passing`,
        jobId, section: "QC",
      }));
    }

    // ── 6c. Matterport scan complete ──────────────────────────
    if (!isCommercialJob(after) && before.matterportStatus !== "complete" && after.matterportStatus === "complete") {
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "matterport", {
        title: "📷 Matterport Scan Complete",
        body:  `${name} — Matterport scan is done`,
        jobId, section: "Rough",
      }));
    }

    // ── 7. Change Orders ──────────────────────────────────────
    const beforeCOs = before.changeOrders || [];
    const afterCOs  = after.changeOrders  || [];

    // v367: the crew-facing Submit step (v366) moved the "this CO is ready"
    // moment from creation to submission. These sends fire on the submittedAt
    // transition and go to the office actors who process COs — the job's
    // coordinator and Jeromy. co_new (above) still fires at creation; Jeromy
    // can mute co_new and keep co_submitted to hear only about ready COs.
    const coSubmittedSends = (coNumber, co) => ([
      sendToJobCoordinatorIfWanted(after.foreman, "co_submitted", {
        title: "📨 CO Submitted",
        body:  `CO #${coNumber} on ${name} submitted by ${co.submittedBy || "the crew"} — ready to review.`,
        jobId, section: "Change Orders",
      }),
      sendToNameIfWanted("Jeromy Cloward", "co_submitted", {
        title: "📨 CO submitted — quote & send",
        body:  `CO #${coNumber} on ${name} (${co.submittedBy || "crew"}) is ready to quote & send.`,
        jobId, section: "Change Orders",
      }),
    ]);

    if (afterCOs.length > beforeCOs.length) {
      afterCOs.slice(beforeCOs.length).forEach((co, off) => {
        tasks.push(sendToNameIfWanted(after.foreman, "co_new", {
          title: "📝 New Change Order",
          body:  `A new change order was created on ${name}`,
          jobId, section: "Change Orders",
        }));
        tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "co_new", {
          title: "📝 New Change Order",
          body:  `A new change order was created on ${name}`,
          jobId, section: "Change Orders",
        }));
        // CO chaser — Jeromy quotes/sends COs but isn't always admin/manager.
        // Now gated on HIS co_new toggle (he was getting pushed through a mute).
        tasks.push(sendToNameIfWanted("Jeromy Cloward", "co_new", {
          title: "📝 New CO to quote",
          body:  `New change order on ${name} — review & get it quoted/sent.`,
          jobId, section: "Change Orders",
        }));
        // A CO that ARRIVES already submitted — created, filled, and submitted
        // offline, then synced as one write — never hits the prev-diff below
        // (no `prev` exists for it). Fire the submit push here so the offline
        // path is not a silent one. Disjoint from the loop below by construction.
        if (co && co.submittedAt) {
          tasks.push(...coSubmittedSends(beforeCOs.length + off + 1, co));
        }
      });
    }

    // "Change order signed" email to the job's foreman and lead (Koy, 2026-12-17). Residential only; one per CO,
    // ever. Pure half: functions/coSignedMail.js. Off / test / live in gc_config/co_signed_mail (missing = test).
    if (!isCommercialJob(after)) {
      const _signed = _coMail.newlySigned(beforeCOs, afterCOs);
      if (_signed.length) tasks.push(runCoSignedMail({ jobId, job: after, signed: _signed }).catch((e) =>
        functions.logger.warn("[coSignedMail] failed", { jobId, err: String(e && e.message || e) })));
    }

    const beforeCOMap = {};
    beforeCOs.forEach(co => { if (co.id) beforeCOMap[co.id] = co; });
    for (let i = 0; i < afterCOs.length; i++) {
      const co = afterCOs[i];
      const prev = co.id ? beforeCOMap[co.id] : beforeCOs[i];
      if (!prev) continue;

      // Crew hit Submit on an existing draft (the normal online path).
      if (!prev.submittedAt && co.submittedAt) {
        tasks.push(...coSubmittedSends(i + 1, co));
      }

      if (prev.coStatus !== "approved" && co.coStatus === "approved") {
        functions.logger.info("[onJobUpdate] CO approved — sending", {
          jobId, name, coIndex: i, foreman: after.foreman, lead: after.lead,
        });
        tasks.push(sendToNameIfWanted(after.lead, "co_approved", {
          title: "✅ Change Order Approved",
          body:  `Change Order #${i + 1} on ${name} was approved`,
          jobId, section: "Change Orders",
        }));
        tasks.push(sendToNameIfWanted(after.foreman, "co_approved", {
          title: "✅ Change Order Approved",
          body:  `Change Order #${i + 1} on ${name} was approved`,
          jobId, section: "Change Orders",
        }));
        tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "co_approved", {
          title: "✅ Change Order Approved",
          body:  `Change Order #${i + 1} on ${name} was approved`,
          jobId, section: "Change Orders",
        }));
      }

      if (prev.coStatus !== "complete" && co.coStatus === "complete") {
        tasks.push(sendToNameIfWanted(after.foreman, "co_completed", {
          title: "🔨 CO Work Completed",
          body:  `Change Order #${i + 1} work is done on ${name}`,
          jobId, section: "Change Orders",
        }));
        tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "co_completed", {
          title: "🔨 CO Work Completed",
          body:  `Change Order #${i + 1} work is done on ${name}`,
          jobId, section: "Change Orders",
        }));
      }
    }

    // ── 8. Return Trips ───────────────────────────────────────
    const beforeRTs = before.returnTrips || [];
    const afterRTs  = after.returnTrips  || [];
    const beforeRTMap = {};
    beforeRTs.forEach(rt => { if (rt.id) beforeRTMap[rt.id] = rt; });

    for (let i = 0; i < afterRTs.length; i++) {
      const rt = afterRTs[i];
      const prev = rt.id ? beforeRTMap[rt.id] : beforeRTs[i];
      const prevAssigned = prev?.assignedTo || "";
      if (rt.assignedTo && rt.assignedTo !== prevAssigned && rt.assignedTo !== "Unassigned") {
        tasks.push(sendToNameIfWanted(rt.assignedTo, "rt_assigned", {
          title: "🔄 Return Trip Assigned",
          body:  `You've been assigned to a return trip on ${name}`,
          jobId, section: "Return Trips",
        }));
        tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "rt_assigned", {
          title: "🔄 Return Trip Assigned",
          body:  `${rt.assignedTo} assigned to return trip on ${name}`,
          jobId, section: "Return Trips",
        }));
      }
      if (!prev?.signedOff && rt.signedOff) {
        tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "rt_signed", {
          title: "✅ Return Trip Signed Off",
          body:  `Return Trip ${i + 1} on ${name} is signed off — slot is open`,
          jobId, section: "Return Trips",
        }));
      }
    }

    // ── 9. Questions added ────────────────────────────────────
    if (hasNewQuestions(before.roughQuestions, after.roughQuestions)) {
      tasks.push(sendToNameIfWanted(after.foreman, "job_question", {
        title: "❓ New Question on Job",
        body:  `A new rough question was added on ${name}`,
        jobId, section: "Rough",
      }));
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "job_question", {
        title: "❓ New Question on Job",
        body:  `A new rough question was added on ${name}`,
        jobId, section: "Rough",
      }));
    }
    if (hasNewQuestions(before.finishQuestions, after.finishQuestions)) {
      tasks.push(sendToNameIfWanted(after.foreman, "job_question", {
        title: "❓ New Question on Job",
        body:  `A new finish question was added on ${name}`,
        jobId, section: "Finish",
      }));
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "job_question", {
        title: "❓ New Question on Job",
        body:  `A new finish question was added on ${name}`,
        jobId, section: "Finish",
      }));
    }

    // ── 10. Daily job update added ────────────────────────────
    const beforeRoughUpdates  = (before.roughUpdates  || []).length;
    const afterRoughUpdates   = (after.roughUpdates   || []).length;
    const beforeFinishUpdates = (before.finishUpdates || []).length;
    const afterFinishUpdates  = (after.finishUpdates  || []).length;

    // The foreman usually WROTE the update, so no self-echo — the book's
    // coordinator is the one who needs to see it land.
    if (afterRoughUpdates > beforeRoughUpdates) {
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "daily_update", {
        title: "📋 Daily Update Added",
        body:  `A daily update was added on ${name}`,
        jobId, section: "Rough",
      }));
    } else if (afterFinishUpdates > beforeFinishUpdates) {
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "daily_update", {
        title: "📋 Daily Update Added",
        body:  `A daily update was added on ${name}`,
        jobId, section: "Finish",
      }));
    }

    // ── Milestone + inspection nudges → the job's coordinator (book-routed) ──
    if (!bySimproSync && before.roughStatus !== "complete" && after.roughStatus === "complete") {
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "milestone_complete", {
        title: "✅ Rough complete", body: `Rough is complete on ${name} — QC walk is due.`,
        jobId, section: "Rough",
      }));
    }
    if (!bySimproSync && before.finishStatus !== "complete" && after.finishStatus === "complete") {
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "milestone_complete", {
        title: "✅ Finish complete", body: `Finish is complete on ${name} — QC walk is due.`,
        jobId, section: "Finish",
      }));
    }
    const _holdRe = /hold|waiting/i;
    const _wasHold = _holdRe.test(before.roughStatus || "") || _holdRe.test(before.finishStatus || "");
    const _isHold  = _holdRe.test(after.roughStatus  || "") || _holdRe.test(after.finishStatus  || "");
    if (!_wasHold && _isHold) {
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "job_hold", {
        title: "⏸️ Job on hold", body: `${name} is on hold / waiting on something.`, jobId,
      }));
    }
    // By id, so a same-day re-tap from pass to fail (the list stays the same
    // length) still pushes, and a Remove or its Undo never does (v617).
    const _newFail = (b, a) => gcNotify.newAttempts(b, a).some(x => /fail/i.test((x && x.result) || ""));
    if (_newFail(before.roughInspectionAttempts, after.roughInspectionAttempts) ||
        _newFail(before.finalInspectionAttempts, after.finalInspectionAttempts)) {
      tasks.push(sendToNameIfWanted(after.foreman, "failed_inspection", {
        title: "❌ Failed inspection", body: `An inspection failed on ${name} — needs attention.`, jobId,
      }));
      tasks.push(sendToJobCoordinatorIfWanted(after.foreman, "failed_inspection", {
        title: "❌ Failed inspection", body: `An inspection failed on ${name}.`, jobId,
      }));
    }

    // ── 11. Punch item assigned → the assignee ────────────────────────────
    // Walks every punch item (rough/finish/QC phases × floors × general/
    // hotcheck/rooms, plus return-trip punch lists) and diffs assignedTo by
    // item id. Grouped: one push per person per save, so bulk-assigning ten
    // items buzzes once ("10 punch items assigned to you"), not ten times.
    // Gated per-user on the punch_assigned notification pref (opt-out).
    {
      const flatPunch = (j) => {
        j = applyPunchTicks(j);   // v559
        const out = [];
        ["roughPunch", "finishPunch", "qcPunch"].forEach(pk => {
          const ph = j[pk]; if (!ph) return;
          ["upper", "main", "basement"].forEach(fk => {
            const fl = ph[fk] || {};
            (fl.general  || []).forEach(i => i && out.push(i));
            (fl.hotcheck || []).forEach(i => i && out.push(i));
            (fl.rooms    || []).forEach(r => (r && r.items || []).forEach(i => i && out.push(i)));
          });
        });
        (j.returnTrips || []).forEach(rt => (rt && rt.punch || []).forEach(i => i && out.push(i)));
        return out;
      };
      const prevById = {};
      flatPunch(before).forEach(i => { if (i.id) prevById[i.id] = i; });
      const newlyAssigned = {}; // assignee name → [items]
      flatPunch(after).forEach(i => {
        if (!i || !i.id || i.done) return;
        const a = String(i.assignedTo || "").trim();
        if (!a || a === "Unassigned") return;
        const prev = prevById[i.id];
        if (prev && String(prev.assignedTo || "").trim() === a) return; // unchanged
        (newlyAssigned[a] = newlyAssigned[a] || []).push(i);
      });
      const assignees = Object.keys(newlyAssigned);
      if (assignees.length) {
        const users = await getUsers();
        for (const a of assignees) {
          const an = a.toLowerCase();
          const u = userByName(users, an);
          if (!u || !wantsNotif(u, "punch_assigned")) continue;
          const items = newlyAssigned[a];
          const firstText = _stripHtml(items[0].text).slice(0, 80);
          const body = items.length === 1
            ? `Punch item assigned to you on ${name}: ${firstText || "open item"}`
            : `${items.length} punch items assigned to you on ${name}`;
          functions.logger.info("[onJobUpdate] punch assigned — sending", { jobId, name, assignee: u.name, count: items.length });
          tasks.push(deliver(u, { title: "🔧 Punch Assigned", body, jobId, section: "punch" }));
        }
      }
    }

    // ── DATA-LOSS TRIPWIRE (HD5, Kweller hardening 2026-07-13) ──────────
    // Catch the NEXT catastrophic clobber (the Kweller questions wipe /
    // Cougar-Moon punch wipe class) in MINUTES instead of days. A single
    // write that erases most of a job's questions, answered questions, punch
    // entries, or change orders is almost never a real edit — it's a stale
    // client overwriting with an empty tree. We push Koy only when a count
    // drops a lot AND loses at least half, so ordinary edits/deletes never
    // trip it (validated: 1-question delete = silent; full wipe = fires).
    // READ-ONLY: counts before-vs-after and writes NOTHING back to the job
    // doc, so it cannot re-fire this onUpdate (no loop). Wrapped so a counting
    // error can never break the notifications above.
    try {
      const walkCount = (node) => { let n = 0; (function w(x){
        if (Array.isArray(x)) { for (const e of x) { if (e && typeof e === "object" && !Array.isArray(e)) n++; w(e); } }
        else if (x && typeof x === "object") { for (const v of Object.values(x)) w(v); }
      })(node); return n; };
      const answered = (qw) => { let n = 0; if (qw && typeof qw === "object") for (const arr of Object.values(qw)) {
        if (Array.isArray(arr)) for (const q of arr) { if (q && (q.done || (q.answer && String(q.answer).trim()) || (Array.isArray(q.thread) && q.thread.length))) n++; }
      } return n; };
      const qB = walkCount(before.roughQuestions) + walkCount(before.finishQuestions);
      const qA = walkCount(after.roughQuestions)  + walkCount(after.finishQuestions);
      const aB = answered(before.roughQuestions) + answered(before.finishQuestions);
      const aA = answered(after.roughQuestions)  + answered(after.finishQuestions);
      const pB = walkCount(before.roughPunch) + walkCount(before.finishPunch) + walkCount(before.qcPunch);
      const pA = walkCount(after.roughPunch)  + walkCount(after.finishPunch)  + walkCount(after.qcPunch);
      const cB = (before.changeOrders || []).length, cA = (after.changeOrders || []).length;
      // Trip on a big RELATIVE drop (>= half) OR a big ABSOLUTE drop. The
      // absolute floor was added 2026-07-13 after a 17-answer wipe (17 of 42
      // answered = 40%) slipped under the half-only rule and never alerted.
      const bigDrop = (b, a, absMin, absHard) => b > 0 && (b - a) >= absMin && ((b - a) >= Math.ceil(b * 0.5) || (b - a) >= absHard);
      const drops = [];
      if (bigDrop(qB, qA, 10, 20)) drops.push(`${qB - qA} questions gone (${qB}→${qA})`);
      if (bigDrop(aB, aA, 5, 8))   drops.push(`${aB - aA} answered questions gone (${aB}→${aA})`);
      if (bigDrop(pB, pA, 12, 25)) drops.push(`${pB - pA} punch entries gone (${pB}→${pA})`);
      if (cB - cA >= 3)        drops.push(`${cB - cA} change orders gone (${cB}→${cA})`);
      if (drops.length) {
        const savedBy = change.after.data()?.saved_by || "?";
        const device  = change.after.data()?.device || "?";
        functions.logger.error("[onJobUpdate] DATA-LOSS TRIPWIRE", { jobId, name, drops, savedBy, device });
        tasks.push(sendToName("Koy", {
          title: "Possible Data Loss",
          body:  `${name}: ${drops.join("; ")}. Last saved by ${savedBy}. Recoverable via PITR for 7 days — check now.`,
          jobId, section: "Job Info",
        }));
      }
    } catch (e) { functions.logger.warn("[onJobUpdate] tripwire error (non-fatal)", e.message); }

    // ── JOB CHANGE LOG (v551, UX batch 0 "measure, don't guess") ─────────
    // Stage / status moves and change orders, return trips and material cards
    // being created, changing status or removed, one small doc each in the
    // function-only `job_events` collection (pure diff: ./jobEvents.js, test
    // scripts/job-events-test.js). Gives the usability study the times the job
    // data doesn't keep (created → sent / scheduled / signed off / invoiced,
    // every stage change). Separate from `versions` on purpose: those are the
    // recovery copies and keep only 25 per job. Fire-and-forget like the
    // snapshot below: a log failure can never affect the save or a push.
    try {
      const evs = jobEventsDiff(before, after);
      if (evs.length) {
        const meta = change.after.data() || {};
        const at = new Date().toISOString();
        tasks.push((async () => {
          const batch = db.batch();
          for (const ev of evs) {
            batch.set(db.collection("job_events").doc(), {
              ...ev, jobId, jobName: name, at,
              savedBy: meta.saved_by || "?", device: meta.device || "?", build: meta.app_build || null,
            });
          }
          await batch.commit();
        })().catch(e => functions.logger.warn("[onJobUpdate] job_events error (non-fatal)", e.message)));
      }
    } catch (e) { functions.logger.warn("[onJobUpdate] job_events setup error (non-fatal)", e.message); }

    // ── DURABLE VERSION SNAPSHOTS (HD2, Kweller hardening 2026-07-13) ──────
    // When a high-value, loss-prone field materially changes, stash its PRIOR
    // value in jobs/{jobId}/versions. That makes a bad merge or whole-field
    // clobber a surgical restore even BEYOND PITR's 7-day window, and gives a
    // durable per-field record independent of it (mirrors the version pattern
    // homeowner_requests already has). We store ONLY the changed high-value
    // fields' before-values (small docs), and ONLY when a field that HAD
    // content actually changed — so the frequent notes/photos/status/daily-
    // update saves never snapshot. Writes to a SUBcollection, which does NOT
    // re-fire this onUpdate (no loop). Admin SDK bypasses rules, so no
    // firestore.rules change; the catch-all keeps clients out of version
    // history (restores stay bespoke/admin-only per RECOVERY.md). Fire-and-
    // forget via tasks: a snapshot failure can't affect the notifications.
    // Pruned to the newest 25 per job so storage is bounded with no TTL policy.
    try {
      const WATCH = ["roughQuestions","finishQuestions","roughPunch","finishPunch","qcPunch","changeOrders","designerQuestions","punchTicks"];
      const prev = {};
      for (const f of WATCH) {
        if (before[f] !== undefined && JSON.stringify(before[f]) !== JSON.stringify(after[f])) prev[f] = before[f];
      }
      if (Object.keys(prev).length) {
        tasks.push((async () => {
          const vcol = db.collection("jobs").doc(jobId).collection("versions");
          await vcol.add({
            at: new Date().toISOString(),
            savedBy: change.after.data()?.saved_by || "?",
            device:  change.after.data()?.device || "?",
            changed: Object.keys(prev),
            prev,
          });
          const stale = await vcol.orderBy("at", "desc").offset(25).get();
          await Promise.all(stale.docs.map(d => d.ref.delete().catch(() => {})));
        })().catch(e => functions.logger.warn("[onJobUpdate] version snapshot error (non-fatal)", e.message)));
      }
    } catch (e) { functions.logger.warn("[onJobUpdate] version snapshot setup error (non-fatal)", e.message); }

    // ── GC PORTAL MIRROR (2026-07-16, spec: 08-Specs/GC Portal Link Spec.md) ──
    // Outside-facing contractor portal reads a WHITELISTED per-job projection
    // from gc_portal/{portalId}/jobs/{jobId} — never jobs/{id}. This block keeps
    // that mirror current: on any job change whose projection differs (or whose
    // gc reassigns), rewrite the one subdoc. Only GCs that HAVE an active
    // gc_link get mirrored (no link → no publish). Writes go to a separate
    // collection, so this onUpdate cannot re-trigger itself. Fire-and-forget:
    // a mirror failure can never affect notifications or the save itself.
    try {
      const gcBeforeKey = gcPortal.gcKeyOf(before.gc);
      const gcAfterKey  = gcPortal.gcKeyOf(after.gc);
      // v737: updatedAt = the envelope's real last save; the publish gate hashes
      // the view WITHOUT it, so a save that changes nothing the GC sees writes
      // nothing. A Simpro-number change can move the job between customer-
      // matched portals, so it also counts as a change.
      const gcViewAfter  = gcPortal.projectJobForPortal(jobId, after, { updatedAt: _rawA.updated_at });
      const gcViewBefore = gcPortal.projectJobForPortal(jobId, before, { updatedAt: _rawB.updated_at });
      // v757: design-team portals see questions the builder view doesn't (any
      // named "for") and asks "to: designer" — gate on that view too.
      const dzAfter  = gcViewAfter  ? gcPortal.projectJobForPortal(jobId, after,  { updatedAt: _rawA.updated_at, audience: "designer", designerNames: null }) : null;
      const dzBefore = gcViewBefore ? gcPortal.projectJobForPortal(jobId, before, { updatedAt: _rawB.updated_at, audience: "designer", designerNames: null }) : null;
      // v827: a quote card that was just signed (type cleared) becomes a job on the
      // portal, and a card whose quote number changes can move in or out of a hide.
      const gcSigned = gcPortal.isQuoteCard(before) && !gcPortal.isQuoteCard(after);
      const gcChanged = gcBeforeKey !== gcAfterKey || gcSigned ||
        gcPortal.isQuoteCard(before) !== gcPortal.isQuoteCard(after) ||
        gcPortal.quoteCardMirrorId(before) !== gcPortal.quoteCardMirrorId(after) ||
        gcPortal.simproNoKey(before.simproNo) !== gcPortal.simproNoKey(after.simproNo) ||
        gcPortal.publishHashOf(gcViewAfter || {}) !== gcPortal.publishHashOf(gcViewBefore || {}) ||
        gcPortal.publishHashOf(dzAfter || {}) !== gcPortal.publishHashOf(dzBefore || {});
      if (gcChanged) {
        tasks.push((async () => {
          if (gcSigned) await gcReleaseSignedHides(jobId, before.simproQuoteNo);   // before membership is read below
          // v737: the job's Simpro customer id (cached map) — customer-matched
          // links decide membership by it.
          const custMap = await gcLoadCustomerMap();
          if (!custMap) {
            // Map unreadable and no last-good copy: membership is unknown. Skip
            // rather than fall back to name matching (that could expose a job
            // on the wrong portal or drop it from the right one). The next save
            // or the nightly heal brings the mirror current.
            functions.logger.warn("[gcPortal] customer map unavailable — mirror update skipped", { jobId });
            return;
          }
          const custId = gcPortal.customerIdFor(after, custMap);
          const custIdBefore = gcPortal.customerIdFor(before, custMap);
          // v739: the written view carries our foreman's phone (Simpro employee
          // book, cached); the gate above compared views without it, so a phone
          // lookup can never by itself cause a write.
          const phoneBook = await gcLoadPhoneBook();
          const gcViewOut = (gcViewAfter && phoneBook)
            ? gcPortal.projectJobForPortal(jobId, after, { updatedAt: _rawA.updated_at, phoneBook })
            : gcViewAfter;
          // Refresh one job on one portal mirror, honoring GC-level membership
          // (exclude hides a matched job; archived/deleted drops it).
          const seen = new Set();
          const refreshPortal = async (m) => {
            if (!m || !m.portalId || seen.has(m.portalId)) return;
            seen.add(m.portalId);
            const pref = db.collection("gc_portal").doc(m.portalId);
            if (gcViewAfter && gcPortal.jobBelongsToLink(jobId, after, m, custId)) {
              // v757: a design team's mirror gets the designer view
              const out = m.audience === "designer"
                ? gcPortal.projectJobForPortal(jobId, after, { updatedAt: _rawA.updated_at, phoneBook, audience: "designer", designerNames: m.designerNames })
                : gcViewOut;
              await pref.collection("jobs").doc(jobId).set(out);
            } else {
              await pref.collection("jobs").doc(jobId).delete().catch(() => {});
            }
            await pref.set({ gcKey: m.gcKey, updatedAt: new Date().toISOString() }, { merge: true });
          };
          // (a) gcKey-match path — GC-level union membership (not one arbitrary
          // link) so exclude on any active link reliably hides the job.
          const [linkBefore, linkAfter] = await Promise.all(
            [gcPortalGcMembership(gcBeforeKey), gcPortalGcMembership(gcAfterKey)]);
          const pidBefore = linkBefore && linkBefore.portalId;
          const pidAfter  = linkAfter && linkAfter.portalId;
          if (pidBefore && pidBefore !== pidAfter) {
            // job reassigned to a different GC. Remove it from the old mirror
            // ONLY if it no longer belongs there — a force-include on the old
            // GC's link (jobIdsInclude) keeps it entitled, so in that case
            // refresh it in place instead of dropping it (review finding).
            if (gcViewAfter && gcPortal.jobBelongsToLink(jobId, after, linkBefore, custId)) {
              await refreshPortal(linkBefore);   // still a member (force-included) → keep + refresh
            } else {
              await db.collection("gc_portal").doc(pidBefore)
                .collection("jobs").doc(jobId).delete().catch(() => {});
              await db.collection("gc_portal").doc(pidBefore)
                .set({ updatedAt: new Date().toISOString() }, { merge: true });
              seen.add(pidBefore);
            }
          }
          await refreshPortal(linkAfter);
          // (b) force-include path — any active link that lists this job in
          // jobIdsInclude, even when the job's gc doesn't match (typo/shared
          // custody) or is blank. Without this those jobs go stale until a
          // manual rebuild. array-contains is single-field auto-indexed; we
          // filter revoked in code to avoid a composite index.
          const incLinks = await db.collection("gc_links")
            .where("jobIdsInclude", "array-contains", jobId).get();
          const incKeys = new Set();
          incLinks.docs.forEach((d) => { const l = d.data(); if (l.revoked !== true && l.gcKey) incKeys.add(l.gcKey); });
          // (c) v737 customer path — any link that lists this job's Simpro
          // customer id (job may carry another GC's name, or none). Single-field
          // array-contains, revoked filtered in code (no composite index).
          // refreshPortal evaluates GC-level membership, so a link whose
          // customer list does NOT hold the id drops the job (paths a/b).
          // The BEFORE customer too, so a job whose Simpro number moved to
          // another customer leaves the old customer's portal.
          for (const cid of [...new Set([custId, custIdBefore].filter(Boolean))]) {
            const custLinks = await db.collection("gc_links") // eslint-disable-line no-await-in-loop
              .where("simproCustomerIds", "array-contains", cid).get();
            custLinks.docs.forEach((d) => { const l = d.data(); if (l.revoked !== true && l.gcKey) incKeys.add(l.gcKey); });
          }
          for (const k of incKeys) {
            await refreshPortal(await gcPortalGcMembership(k)); // eslint-disable-line no-await-in-loop
          }
        })().catch(e => functions.logger.warn("[gcPortal] mirror error (non-fatal)", e.message)));
      }
    } catch (e) { functions.logger.warn("[gcPortal] mirror setup error (non-fatal)", e.message); }

    // ── GC PORTAL INSTANT NOTIFICATIONS (Piece 5) ─────────────────────────────
    // Diff before/after for the interrupt-worthy triggers (schedule change,
    // inspection result, milestone, matterport ready, return trip scheduled) and
    // ENQUEUE emails to the GC's contacts. Enqueue-only so the save never waits
    // on the mail provider and never depends on email being configured. Keyed on
    // the job's CURRENT gc — only GCs with an active link get notified.
    try {
      const gcQuiet = gcNotify.quietSchedule(_rawB, _rawA);   // an estimated start saved quietly: no schedule email for this one write
      const gcAuto = gcNotify.quietAuto(_rawB, _rawA);   // v802: the GC's own request landing on the job: no email back about it
      const triggers = gcAuto ? [] : gcNotify.detectTriggers(before, after).filter(t => !(bySimproSync && t.type === "milestone") && !(gcQuiet && t.type === "schedule"));
      if (triggers.length) {
        // Review fix: recipients follow the SAME membership rule as the mirror
        // (name-matched GC, customer-id matched links, force-includes, minus
        // excludes) — not the job's free-text gc name. Enqueue-only; sending
        // is still governed by soakTo.
        tasks.push((async () => {
          const custMap = await gcLoadCustomerMap();
          if (!custMap) {
            functions.logger.warn("[gcNotify] customer map unavailable — instant emails skipped", { jobId });
            return;
          }
          const keys = await gcPortalGcKeysForJob(jobId, after, gcPortal.customerIdFor(after, custMap));
          for (const k of keys) {
            if (gcPortal.isDesignKey(k)) continue;   // v757: design teams get no builder alerts (inspections, dates)
            await gcEnqueueInstants(k, jobId, triggers) // eslint-disable-line no-await-in-loop
              .catch(e => functions.logger.warn("[gcNotify] instant enqueue error (non-fatal)", { gcKey: k, message: e.message }));
          }
        })().catch(e => functions.logger.warn("[gcNotify] instant enqueue error (non-fatal)", e.message)));
      }
    } catch (e) { functions.logger.warn("[gcNotify] instant setup error (non-fatal)", e.message); }

    // ── AUTO-HEAL a mass answer-wipe (2026-07-13, server-side backstop) ────
    // The v328 client fix stops the answer-deleting retraction, but a device
    // still on OLD code (fleet updates lazily — mobile PWAs only reload on
    // reopen) can keep wiping until it updates. This runs on the SERVER, so it
    // protects every question regardless of any device's version. If ONE write
    // blanks several previously-answered questions at once (the wipe signature,
    // never a normal edit), we restore each blanked answer from `before` and
    // set gcAnswered:false so the offending device's own snapshot listener sees
    // the answer is now crew-owned and its retraction stops targeting it — the
    // heal converges in one round instead of ping-ponging. Re-reads under a
    // transaction and restores ONLY questions still blank (never clobbers a
    // genuine crew re-answer). No loop: the heal write turns blanks into
    // answers, which this same scan reads as an ADD (0 blanked) → no re-heal.
    try {
      const flat = (qw) => { const m = {}; if (qw && typeof qw === "object") for (const arr of Object.values(qw)) { if (Array.isArray(arr)) for (const q of arr) if (q && q.id != null) m[q.id] = q; } return m; };
      const good = {};
      const scan = (bMap, aMap) => { for (const id of Object.keys(bMap)) {
        const b = bMap[id], a = aMap[id];
        if (!a) continue; // question removed — different concern (covered by version snapshots)
        const hadAns = String(b.answer || "").trim().length > 0;
        const nowBlank = !String(a.answer || "").trim() && !((a.answerPhotos || []).length);
        if (hadAns && nowBlank) good[id] = { answer: b.answer, answerPhotos: Array.isArray(b.answerPhotos) ? b.answerPhotos : [], answeredBy: b.answeredBy || "", answeredVia: b.answeredVia || "", answeredAt: b.answeredAt || "" };
      } };
      scan(flat(before.roughQuestions), flat(after.roughQuestions));
      scan(flat(before.finishQuestions), flat(after.finishQuestions));
      const blankedIds = Object.keys(good);
      if (blankedIds.length >= 4) { // mass wipe, not a normal single clear
        const savedBy = change.after.data()?.saved_by || "?";
        functions.logger.error("[onJobUpdate] AUTO-HEAL — mass answer-wipe detected", { jobId, name, count: blankedIds.length, savedBy });
        tasks.push((async () => {
          let healed = 0;
          await db.runTransaction(async (tx) => {
            const wrap = (await tx.get(change.after.ref)).data() || {};
            const data = wrap.data || {};
            const rq = JSON.parse(JSON.stringify(data.roughQuestions || {}));
            const fq = JSON.parse(JSON.stringify(data.finishQuestions || {}));
            const fix = (tree) => { for (const fl of Object.keys(tree)) { const arr = tree[fl]; if (!Array.isArray(arr)) continue; for (const q of arr) {
              if (!q || !good[q.id]) continue;
              const stillBlank = !String(q.answer || "").trim() && !((q.answerPhotos || []).length);
              if (!stillBlank) continue; // crew re-answered since — keep theirs
              const g = good[q.id];
              q.answer = g.answer; q.answerPhotos = g.answerPhotos; q.done = true;
              q.gcAnswered = false; q.gcRejected = null;
              q.answeredBy = g.answeredBy; q.answeredVia = g.answeredVia; q.answeredAt = g.answeredAt;
              healed++;
            } } };
            fix(rq); fix(fq);
            if (healed) tx.update(change.after.ref, { "data.roughQuestions": rq, "data.finishQuestions": fq });
          });
          functions.logger.info("[onJobUpdate] AUTO-HEAL complete", { jobId, healed });
          if (healed) await sendToName("Koy", {
            title: "Auto-healed a data wipe",
            body: `${name}: ${healed} answer(s) were blanked by a stale device (saved by ${savedBy}) and automatically restored.`,
            jobId, section: "Job Info",
          });
        })().catch(e => functions.logger.warn("[onJobUpdate] auto-heal error (non-fatal)", e.message)));
      }
    } catch (e) { functions.logger.warn("[onJobUpdate] auto-heal setup error (non-fatal)", e.message); }

    await Promise.all(tasks);
    return null;
  });

// ─────────────────────────────────────────────────────────────
// FIRESTORE TRIGGER — homeowner_requests/{jobId} onWrite
// Question answered by GC/homeowner → notify lead + admin
// ─────────────────────────────────────────────────────────────

exports.onQuestionAnswered = functions.firestore
  .document("homeowner_requests/{jobId}")
  .onWrite(async (change, context) => {
    const { jobId } = context.params;
    const before = change.before.exists ? change.before.data() : {};
    const after  = change.after.exists  ? change.after.data()  : {};

    const beforeAnswers = before.questionAnswers || {};
    const afterAnswers  = after.questionAnswers  || {};

    // v432: shape-safe counter (functions/qaCount.js). The old inline one split
    // the answeredBy STRING into characters and threw on every submitted job,
    // so no "Question answered" push had gone out (errors since ≥ 2026-09-02).
    const answered = countAnswers(afterAnswers) > countAnswers(beforeAnswers);
    // v541: a NEW note on a punch item from the share link (functions/
    // punchNotes.js). "Got it" acks and re-saves aren't new — no push.
    const notes = newPunchNotes(before.punchNotes, after.punchNotes);
    if (!answered && !notes.length) return null;

    const jobSnap = await db.doc(`jobs/${jobId}`).get();
    if (!jobSnap.exists) return null;
    const job = jobSnap.data()?.data || {};

    // Punch notes → lead + foreman (+ the book's coordinator), pref punch_note.
    // One push per new note, capped so a burst can't spam anyone.
    if (notes.length) {
      await Promise.all(notes.slice(0, 5).map(found => {
        const n = punchNoteNotification(job, found);
        const payload = { title: n.title, body: n.body, jobId, section: n.section };
        return Promise.all([
          sendToNameIfWanted(job.lead, "punch_note", payload),
          job.foreman !== job.lead ? sendToNameIfWanted(job.foreman, "punch_note", payload) : null,
          sendToJobCoordinatorIfWanted(job.foreman, "punch_note", payload),
        ]);
      })).catch(e => functions.logger.error("[onQuestionAnswered] punch note push failed", { jobId, error: e.message }));
    }
    if (!answered) return null;

    // Honest routing (2026-07-10): lead + foreman + the book's coordinator,
    // all pref-gated on question_answered. Admin blast removed.
    await Promise.all([
      sendToNameIfWanted(job.lead, "question_answered", {
        title: "💬 Question Answered",
        body:  `A question was answered on ${job.name || "your job"}`,
        jobId, section: "Rough",
      }),
      job.foreman !== job.lead ? sendToNameIfWanted(job.foreman, "question_answered", {
        title: "💬 Question Answered",
        body:  `A question was answered on ${job.name || "a job"}`,
        jobId, section: "Rough",
      }) : null,
      sendToJobCoordinatorIfWanted(job.foreman, "question_answered", {
        title: "💬 Question Answered",
        body:  `A question was answered on ${job.name || "a job"}`,
        jobId, section: "Rough",
      }),
    ]);

    return null;
  });

// ═════════════════════════════════════════════════════════════════════════
// UNIVERSAL PRE-IMAGE RECOVERY LEDGER (data-loss backstop, 2026-07-13)
// ═════════════════════════════════════════════════════════════════════════
// The hole every other safety layer left open: DELETES. `onJobUpdate` fires
// on .onUpdate ONLY — never on delete — and the per-field jobs/versions
// snapshots are update-only too. So a HARD delete of a job / task / need /
// walk (all allowed `delete: if true` in firestore.rules) had NO app-layer
// capture at all; it survived only inside PITR (7d) and the nightly backup
// (30d). This closes that: every DELETE (and every UPDATE on the smaller
// per-item collections, which had no server history of any kind) snapshots
// the document's FULL prior image into a top-level `recovery_ledger` the
// instant before it would be lost, making it a one-call restore for
// LEDGER_TTL_DAYS.
//
// Why it is safe:
//   • onWrite fires AFTER commit → it can never block, slow, or fail a
//     client save. A ledger write failure is logged, never thrown.
//   • It writes ONLY to `recovery_ledger`, which is NOT a protected
//     collection → it can never re-fire itself (no loop).
//   • It stores the whole doc verbatim → shape-agnostic, so it cannot break
//     on a field-shape assumption the way a rules guard would.
//   • Admin SDK bypasses rules; the firestore.rules catch-all already denies
//     clients on `recovery_ledger`, so no rules change is needed (same
//     posture as jobs/versions). Restores stay admin/app-only.
//
// It COMPLEMENTS the existing stack — the jobs tripwire, the per-field
// jobs/versions snapshots, and the answer-wipe auto-heal all still run on
// updates; this adds the missing delete coverage + a uniform net across
// every user-generated collection.
const LEDGER_TTL_DAYS = 90;

// A single equality field (`key`) lets restore query by (coll,docId) with
// NO composite index — we sort the handful of matches in memory instead.
async function writeLedger(coll, docId, op, beforeData, afterMeta) {
  try {
    const expireMs = Date.now() + LEDGER_TTL_DAYS * 86400000;
    await db.collection("recovery_ledger").add({
      key:      `${coll}|${docId}`,
      coll, docId, op,                     // op: "delete" | "update"
      at:       new Date().toISOString(),
      expireAt: admin.firestore.Timestamp.fromMillis(expireMs), // for prune + optional TTL policy
      savedBy:  (afterMeta && (afterMeta.saved_by || afterMeta.savedBy)) || "?",
      device:   (afterMeta && afterMeta.device) || "?",
      before:   beforeData || null,        // full prior document, verbatim
    });
  } catch (e) {
    // Never throw — a ledger failure must not affect the write that triggered it.
    functions.logger.error("[ledger] write FAILED", { coll, docId, op, error: e.message });
  }
}

// Factory: one onWrite trigger per protected collection. `onUpdates:true`
// also snapshots updates (used for the small per-item collections that have
// no other server-side history); jobs uses false because updates are already
// covered field-by-field in jobs/versions and full-doc job snapshots on
// every save would be large + redundant. CREATEs snapshot nothing (there is
// nothing prior to lose).
function makeLedgerTrigger(coll, { onUpdates }) {
  return functions.firestore
    .document(`${coll}/{docId}`)
    .onWrite(async (change, context) => {
      const docId = context.params.docId;
      const existedBefore = change.before.exists;
      const existsAfter   = change.after.exists;
      if (existedBefore && !existsAfter) {
        await writeLedger(coll, docId, "delete", change.before.data(), change.before.data());
      } else if (existedBefore && existsAfter && onUpdates) {
        await writeLedger(coll, docId, "update", change.before.data(), change.after.data());
      }
      return null;
    });
}

// jobs: delete-only (updates already captured by jobs/versions + tripwire/heal).
exports.ledgerJobs         = makeLedgerTrigger("jobs",               { onUpdates: false });
// suggestions: low-value list; capture deletes only.
exports.ledgerSuggestions  = makeLedgerTrigger("suggestions",        { onUpdates: false });
// Small per-item collections that had ZERO server-side history — capture
// both updates (last-write-wins overwrites) and deletes.
exports.ledgerManualTasks  = makeLedgerTrigger("manualTasks",        { onUpdates: true });
exports.ledgerNeeds        = makeLedgerTrigger("needs",              { onUpdates: true });
exports.ledgerQuoteWalks   = makeLedgerTrigger("quoteWalks",         { onUpdates: true });
exports.ledgerRedlineWalks = makeLedgerTrigger("redlineWalks",       { onUpdates: true });
// homeowner_requests: the exact collection wiped in the Kweller incident.
// The client saveHomeownerRequest funnel already snapshots versions, but that
// depends on a good client calling it — this is an INDEPENDENT server-side
// full-doc net that a stale/buggy client can't bypass. delete is disabled by
// rules, so in practice this only ever records overwrites.
exports.ledgerHomeowner    = makeLedgerTrigger("homeowner_requests", { onUpdates: true });

// ── Needs / tasks (My Day loop): push-on-assign + done-echo ─────────────────
// Sibling of ledgerNeeds above (two triggers on one path is fine). A need is
// the app's ONE task object: `data.assignedTo` is a person. Diffs the assignee
// old→new so the client's full-doc setDoc rewrites (every edit) never re-ping.
// Legacy docs (no assignedTo) treat `coordinator` as the implicit assignee, so
// a legacy book transfer still lands on the new owner.
// Payload deliberately carries NO jobId: openInboxItem opens the job first when
// jobId is set, and same-job pushes would collapse under one FCM tag. `view`
// deep-links to My Day (the assignee's own list) instead.
const _needAssigneeOf = (d) =>
  String((d && (d.assignedTo !== undefined ? d.assignedTo : d.coordinator)) || "").trim();
exports.onNeedWrite = functions.firestore
  .document("needs/{needId}")
  .onWrite(async (change, context) => {
    if (!change.after.exists) return null;                       // delete → nothing
    const before = change.before.exists ? (change.before.data().data || {}) : null;
    const after  = change.after.data().data || {};
    const text   = _stripHtml(after.text || "").slice(0, 80) || "a task";
    const onJob  = after.jobName ? ` on ${after.jobName}` : "";
    const tasks  = [];
    // v446: every task-loop push carries the doc id so My Day opens on that row.
    const needId = context.params.needId;

    // 1. Assigned → the assignee. Skip self-assign and unchanged assignee.
    const prevA = before ? _needAssigneeOf(before) : "";
    const nextA = _needAssigneeOf(after);
    const by    = String(after.assignedBy || after.createdBy || "").trim();
    const isBodies = after.kind === "bodies";
    const assignPushed = !!(nextA && nextA.toLowerCase() !== prevA.toLowerCase() && nextA.toLowerCase() !== by.toLowerCase());
    if (assignPushed) {
      tasks.push(sendToNameIfWanted(nextA, "need_assigned", isBodies
        ? { title: "Bodies requested",
            body:  `${by || "Someone"} needs ${after.count || "a"} ${after.count === 1 ? "body" : "bodies"}${onJob}${after.note ? ` — ${after.note}` : ""}`,
            view:  "schedule" }
        : { title: after.priority === "urgent" ? "URGENT task assigned to you" : "Task assigned to you",
            body:  `${by || "Someone"} assigned you${onJob}: ${text}`,
            view:  "myday", needId }));
    }
    // 2. Done → the person who asked (only on the open→done flip, only when
    //    someone ELSE closed it; legacy closes have no doneBy → silent).
    const wasDone = !!(before && before.status === "done");
    const isDone  = after.status === "done";
    const doneBy  = String(after.doneBy || "").trim();
    const creator = String(after.createdBy || "").trim();
    // v434: a VOID is closed-with-a-flag, not finished — no "Task done" echo;
    //       branch 4 sends "Task voided" to the other side instead. Keyed on
    //       the transition INTO a void, so a stale voided flag left on an open
    //       doc can never swallow a real Done.
    const becameVoid = !!after.voided && !(before && before.voided);
    if (!wasDone && isDone && !becameVoid && creator && doneBy && doneBy.toLowerCase() !== creator.toLowerCase()) {
      tasks.push(sendToNameIfWanted(creator, "need_done", isBodies
        ? { title: "Bodies covered", body: `${doneBy} covered${onJob}: ${text}`, view: "myday", needId }
        : { title: "Task done",      body: `${doneBy} finished${onJob}: ${text}`, view: "myday", needId }));
    }
    // 3. Sent back → the assignee. A done→open flip by someone OTHER than the
    //    assignee (v408: the head rejected the work on My Day). The assignee
    //    is unchanged, so branch 1 stays silent; this is the only signal.
    const reopenedBy = String(after.assignedBy || "").trim();
    //    v434: reopening a VOIDED task (or undoing a void) is not a send-back —
    //    its "Reopened" note rides branch 4; an Undo stays silent.
    const sentBack = !!(wasDone && !isDone && !(before && before.voided) && nextA && reopenedBy && nextA.toLowerCase() !== reopenedBy.toLowerCase());
    if (sentBack) {
      tasks.push(sendToNameIfWanted(nextA, "need_assigned",
        { title: "Task sent back", body: `${reopenedBy} sent back${onJob}: ${text}`, view: "myday", needId }));
    }
    // 4. Update (v421) → the OTHER side of the task. data.updates grew by one
    //    entry {by, at, kind: note|waiting|void|edit|reopen, text, until?}: author = assignee →
    //    the requester (assignedBy, else createdBy); anyone else → the
    //    assignee. Self-talk is silent. Mirrors needUpdateAudience() in App.js.
    const bu = Array.isArray(before && before.updates) ? before.updates : [];
    const au = Array.isArray(after.updates) ? after.updates : [];
    if (au.length > bu.length) {
      const entry = au[au.length - 1] || {};
      const lc = (s) => String(s || "").trim().toLowerCase();
      const author = String(entry.by || "").trim();
      const requester = String(after.assignedBy || after.createdBy || "").trim();
      const target = nextA && lc(nextA) === lc(author) ? requester : nextA;
      // v434: kind "void" / "edit" (system entries written with the change
      // itself). An edit that ALSO moved the task already pushed "assigned to
      // you" to the same person via branch 1 — don't push them twice.
      const dupAssign = (entry.kind === "edit" && assignPushed && lc(target) === lc(nextA))
        // v434: a "Reopened" system note rides as "Task update" unless the same
        // write already pushed "Task sent back" to that person.
        || (entry.kind === "reopen" && sentBack && lc(target) === lc(nextA));
      if (target && author && lc(target) !== lc(author) && !dupAssign) {
        const what = String(entry.text || "").slice(0, 120);
        const isWait = entry.kind === "waiting";
        let title, body;
        if (entry.kind === "void") {
          title = "Task voided";
          body  = `${author} voided${onJob}: ${text}${what ? ` — ${what}` : ""}`;
        } else if (entry.kind === "edit") {
          title = "Task changed";
          body  = `${author} changed${onJob}: ${what.replace(/^changed:\s*/i, "")} — ${text}`;
        } else if (isWait) {
          title = "Task on hold";
          body  = `${author} is waiting on ${what}${entry.until ? ` · back ${entry.until}` : ""}${onJob} — ${text}`;
        } else {
          title = "Task update";
          body  = `${author}${onJob}: ${what} — ${text}`;
        }
        tasks.push(sendToNameIfWanted(target, "need_update", { title, body, view: "myday", needId }));
      }
    }
    if (tasks.length) functions.logger.info("[onNeedWrite]", { id: context.params.needId, prevA, nextA, isDone, sends: tasks.length });
    await Promise.all(tasks);
    return null;
  });

// ── One-call restore: undo any delete or overwrite from the newest ledger
// entry for a doc. Callable from the app (admin/manager UI) via the shared
// _appKey gate. Single-field equality on `key` → no composite index needed.
exports.restoreFromLedger = functions.https.onCall(async (data) => {
  requireAppKey(data);
  const coll  = data && data.coll;
  const docId = data && data.docId;
  if (!coll || !docId) {
    throw new functions.https.HttpsError("invalid-argument", "coll and docId required");
  }
  const snap = await db.collection("recovery_ledger")
    .where("key", "==", `${coll}|${docId}`).limit(100).get();
  if (snap.empty) {
    throw new functions.https.HttpsError("not-found", `No ledger entry for ${coll}/${docId}`);
  }
  // Newest first (sort in memory — avoids a composite index on key+at).
  const entries = snap.docs.map(d => d.data()).sort((a, b) => (a.at < b.at ? 1 : -1));
  const chosen = data.at
    ? entries.find(e => e.at === data.at) || entries[0]   // optional: restore a specific version
    : entries[0];
  if (!chosen || !chosen.before) {
    throw new functions.https.HttpsError("failed-precondition", "Ledger entry has no prior image to restore.");
  }
  await db.collection(coll).doc(docId).set(chosen.before);
  functions.logger.info("[restoreFromLedger] restored", { coll, docId, from: chosen.at, op: chosen.op });
  return { ok: true, restoredFrom: chosen.at, op: chosen.op, available: entries.length };
});

// ═════════════════════════════════════════════════════════════════════════

// ─────────────────────────────────────────────────────────────
// SCHEDULED — Daily 7am Mountain Time
// ─────────────────────────────────────────────────────────────

exports.dailyMorningChecks = functions
  .runWith({ memory: "512MB" })
  .pubsub.schedule("0 7 * * *")
  .timeZone(TZ)
  .onRun(async () => {
    const snap = await db.collection("jobs").get();
    const tasks = [];

    snap.docs.forEach(doc => {
      if (isCommercialJob(doc.data()?.data)) return;   // Commercial mode: residential-process chase — skip commercial jobs
      const job = doc.data()?.data || {};
      if (!job.name) return;
      const name = job.name;

      if (job.roughScheduledDate && isDaysAway(job.roughScheduledDate, 2)) {
        tasks.push(sendToName("Koy", {
          title: "📋 Plans Check — Job Starts in 2 Days",
          body:  `${name} — verify plans are uploaded to app & SimPro`,
        }));
      }

      const prepDone = allPrepDone(job);
      if (job.roughScheduledDate && !prepDone) {
        if (isDaysAway(job.roughScheduledDate, 7)) {
          tasks.push(sendToName("Koy", {
            title: "⚠️ Job Starts in 1 Week — Prep Not Done",
            body:  `${name} starts in 7 days and job prep is not complete`,
          }));
        }
        if (isDaysAway(job.roughScheduledDate, 2)) {
          tasks.push(sendToName("Koy", {
            title: "🚨 URGENT — Job Starts in 2 Days, Prep Incomplete",
            body:  `${name} starts in 2 days and job prep is still NOT complete`,
          }));
        }
      }
    });

    // ── STALE-STATE BATCH (one summary push per morning) ─────
    // Surfaces things that have been quietly rotting. Counts only;
    // Koy can open the app to see specifics.  All reads, no writes.
    const todayMT = new Date(new Date().toLocaleString("en-US", { timeZone: TZ }));
    const DAY_MS  = 24 * 60 * 60 * 1000;

    let staleQuotes        = 0; // quote doc with no activity > 14 days
    let staleRoughComplete = 0; // rough complete, no finish scheduled, > 7 days
    let staleRTs           = 0; // RT in "needs", unassigned, job idle > 5 days
    let staleQuestions     = 0; // unanswered question on a job idle > 3 days

    snap.docs.forEach(doc => {
      if (isCommercialJob(doc.data()?.data)) return;   // Commercial mode: residential-process chase — skip commercial jobs
      const raw = doc.data() || {};
      const job = raw.data || {};
      if (!job.name) return;
      const updatedAt = raw.updated_at?.toDate?.() || null;
      const daysSinceUpdate = updatedAt ? (todayMT - updatedAt) / DAY_MS : null;

      // 1. Quote with no activity > 14 days
      if (job.type === "quote" && daysSinceUpdate != null && daysSinceUpdate > 14) {
        staleQuotes += 1;
      }

      // 2. Rough complete, no finish scheduled, > 7 days
      if (job.roughStatus === "complete" && !job.finishScheduledDate && !job.finishStatusDate) {
        const re = parseDate(job.roughStatusDate);
        if (re && (todayMT - re) / DAY_MS >= 7) staleRoughComplete += 1;
      }

      // 3. RT "needs", unassigned, job idle > 5 days
      (job.returnTrips || []).forEach(rt => {
        if (rt.signedOff || rt.rtScheduled) return;
        if (rt.rtStatus !== "needs") return;
        if (rt.assignedTo && rt.assignedTo !== "Unassigned") return;
        if (daysSinceUpdate != null && daysSinceUpdate >= 5) staleRTs += 1;
      });

      // 4. Unanswered question on a job idle > 3 days
      if (daysSinceUpdate != null && daysSinceUpdate > 3) {
        ["roughQuestions", "finishQuestions"].forEach(qk => {
          const qs = job[qk] || {};
          ["upper", "main", "basement"].forEach(f => {
            (qs[f] || []).forEach(q => {
              if (!q.done && !(q.answer || "").trim()) staleQuestions += 1;
            });
          });
        });
      }
    });

    const staleLines = [];
    if (staleQuotes)        staleLines.push(`${staleQuotes} quote${staleQuotes === 1 ? "" : "s"} >14d idle`);
    if (staleRoughComplete) staleLines.push(`${staleRoughComplete} rough-complete no finish >7d`);
    if (staleRTs)           staleLines.push(`${staleRTs} unassigned RT >5d`);
    if (staleQuestions)     staleLines.push(`${staleQuestions} unanswered Q >3d`);
    if (staleLines.length) {
      tasks.push(sendToName("Koy", {
        title: "📊 Stale State",
        body:  staleLines.join(" · "),
      }));
    }

    await Promise.all(tasks);
    return null;
  });

// ─────────────────────────────────────────────────────────────
// SCHEDULED — Weekdays at 1:00pm Mountain Time
// ─────────────────────────────────────────────────────────────

exports.dailyPOReminder = functions.pubsub
  .schedule("0 13 * * 1-5")
  .timeZone(TZ)
  .onRun(async () => {
    await sendToRoles(["lead","jrforeman"], {   // Jr. Foreman (v419) counts as a lead
      title: "📄 PO Reminder",
      body:  "Don't forget to submit your POs for today",
    }, [], "reminder_po");
    return null;
  });

// ─────────────────────────────────────────────────────────────
// SCHEDULED — Weekdays at 4:30pm Mountain Time
// ─────────────────────────────────────────────────────────────

exports.dailyUpdateReminder = functions.pubsub
  .schedule("30 16 * * 1-5")
  .timeZone(TZ)
  .onRun(async () => {
    await sendToRoles(["lead","jrforeman"], {   // Jr. Foreman (v419) counts as a lead
      title: "📝 Daily Update",
      body:  "Time to enter your daily job update",
    }, [], "reminder_daily");
    return null;
  });

// ─────────────────────────────────────────────────────────────
// SCHEDULED — Daily Huddle nudge to coordinators (6:30am MT, weekdays)
// Sends each coordinator a push that deep-links to their Huddle (view=huddle;
// the Huddle defaults to their own book on their device). Coordinators =
// users whose NAME appears as a `coordinator` on any foreman user. Recipient
// resolution + token/prune all reuse the existing helpers — nothing else
// touched. ADDITIVE: new exports only.
// ─────────────────────────────────────────────────────────────
async function sendHuddleNotif(onlyUserId) {
  const users = await getUsers();
  const titleOf = u => u.title || u.role || "";
  const coordNames = Array.from(new Set(
    users.filter(u => titleOf(u) === "foreman" && u.coordinator).map(u => u.coordinator)
  ));
  const notif = {
    title: "Daily Huddle",
    body:  "Tap to open your Huddle and line up the day.",
    view:  "huddle",
  };
  const sends = [];
  let recipients = 0;
  for (const cn of coordNames) {
    const cu = users.find(u => (u.name || "").toLowerCase() === String(cn).toLowerCase());
    if (!cu) continue;
    if (onlyUserId && cu.id !== onlyUserId) continue;
    recipients++;
    sends.push(deliver(cu, notif));
  }
  await Promise.all(sends);
  functions.logger.info("[huddleNotif] sent", { coordinators: coordNames, recipients, onlyUserId: onlyUserId || null });
  return { coordNames, recipients };
}

exports.dailyHuddleNotification = functions.pubsub
  .schedule("30 6 * * 1-5")
  .timeZone(TZ)
  .onRun(async () => { await sendHuddleNotif(); return null; });

// Manual test trigger — sends the Huddle push to ONE user (the caller passes
// their own userId) so delivery + the Huddle deep-link can be verified before
// the morning schedule matters. Read-only beyond sending a push.
exports.sendTestHuddleNotification = functions.https.onCall(async (data) => {
    requireAppKey(data);
  const userId = (data && data.userId) || "";
  if (!userId) return { ok: false, error: "userId required" };
  const r = await sendHuddleNotif(userId);
  return { ok: true, ...r };
});

// ─────────────────────────────────────────────────────────────
// SCHEDULED — Daily CO chase to Jeromy (8am MT, weekdays)
// Jeromy quotes/sends COs. Scan every job for OPEN COs (not in a terminal
// status) older than 2 days and nudge him with a count + deep-link to the
// CO tracker. Read-only scan; the new-CO nudge above handles the immediate
// "just created" case. ADDITIVE: new export only.
// ─────────────────────────────────────────────────────────────
exports.dailyCoChase = functions
  .runWith({ memory: "512MB" })
  .pubsub.schedule("0 8 * * 1-5")
  .timeZone(TZ)
  .onRun(async () => {
    const snap = await db.collection("jobs").get();
    const DONE = new Set(["completed", "complete", "approved", "denied", "converted"]);
    const now = Date.now();
    // v367: crew drafts (created after the Submit feature shipped, never
    // submitted) get their own callout in the chase, so Jeromy knows which
    // "waiting" COs are actually stuck on the CREW, not on him. Date-gated:
    // every pre-v366 CO lacks the stamp by definition, not by neglect.
    const SUBMIT_CUTOVER = Date.parse("2026-08-07");
    let staleCount = 0;
    let draftCount = 0;
    const staleJobs = new Set();
    snap.forEach(d => {
      if (isCommercialJob(d.data()?.data)) return;   // Commercial mode: residential-process chase — skip commercial jobs
      const j = d.data()?.data || {};
      if (j.type === "quote") return;
      (j.changeOrders || []).forEach(co => {
        if (!co || DONE.has(co.coStatus)) return;
        const t = Date.parse(co.createdAt || co.coStatusDate || "");
        const ageDays = Number.isFinite(t) ? (now - t) / 86400000 : 99;
        if (ageDays >= 2) { staleCount++; staleJobs.add(j.name || d.id); }
        if (co.coStatus === "needs_sending" && !co.submittedAt
            && Number.isFinite(t) && t >= SUBMIT_CUTOVER && ageDays >= 1) draftCount++;
      });
    });
    if (staleCount > 0) {
      const draftLine = draftCount > 0
        ? ` ${draftCount} ${draftCount !== 1 ? "are" : "is an"} unsubmitted crew draft${draftCount !== 1 ? "s" : ""} — chase from the CO board.`
        : "";
      await sendToNameIfWanted("Jeromy Cloward", "co_chase", {
        title: "📋 COs waiting",
        body:  `${staleCount} change order${staleCount !== 1 ? "s" : ""} open across ${staleJobs.size} job${staleJobs.size !== 1 ? "s" : ""} — review & send.${draftLine}`,
        view:  "cos",
      });
    }
    functions.logger.info("[dailyCoChase] ran", { staleCount, jobs: staleJobs.size });
    return null;
  });

// ─────────────────────────────────────────────────────────────
// SCHEDULED — Unscheduled return trips sitting > 3 days → the job's
// coordinator (book-routed). Daily 8am weekdays. Read-only scan. ADDITIVE.
// ─────────────────────────────────────────────────────────────
exports.dailyRtChase = functions.pubsub
  .schedule("0 8 * * 1-5")
  .timeZone(TZ)
  .onRun(async () => {
    const users = await getUsers();
    const coordOf = (foremanName) => {
      const fm = users.find(u => (u.name || "").toLowerCase() === String(foremanName || "").toLowerCase());
      if (!fm || !fm.coordinator) return null;
      return users.find(u => (u.name || "").toLowerCase() === String(fm.coordinator).toLowerCase()) || null;
    };
    const snap = await db.collection("jobs").get();
    const now = Date.now();
    const byCoord = {};
    snap.forEach(d => {
      if (isCommercialJob(d.data()?.data)) return;   // Commercial mode: residential-process chase — skip commercial jobs
      const j = d.data()?.data || {};
      if (j.type === "quote") return;
      (j.returnTrips || []).forEach(rt => {
        if (!rt || rt.signedOff || rt.rtScheduled || rt.scheduledDate) return;
        if (!(rt.scope || rt.date)) return;
        const created = Date.parse(rt.createdAt || rt.date || "");
        const ageDays = Number.isFinite(created) ? (now - created) / 86400000 : 99;
        if (ageDays < 3) return;
        const coord = coordOf(j.foreman);
        if (!coord) return;
        if (!byCoord[coord.id]) byCoord[coord.id] = { coord, count: 0 };
        byCoord[coord.id].count++;
      });
    });
    const sends = [];
    Object.values(byCoord).forEach(({ coord, count }) => {
      const notif = { title: "🔁 Return trips waiting", body: `${count} unscheduled return trip${count !== 1 ? "s" : ""} in your book need scheduling.` };
      sends.push(deliverIfWanted(coord, "rt_chase", notif));
    });
    await Promise.all(sends);
    functions.logger.info("[dailyRtChase] ran", { coordinators: Object.keys(byCoord).length });
    return null;
  });

// ─────────────────────────────────────────────────────────────
// SCHEDULED — Daily Matterport scan chase (8am MT, weekdays) → the scanner.
// ONE person (the matterport.own hat holder) does every rough-in Matterport
// scan before drywall. Read-only scan of jobs for matterportStatus === "needs"
// with no link uploaded and not dismissed; nudge the hat holder with a count +
// oldest date, deep-linked to My Day. Resolved FROM THE HAT, never hardcoded —
// unheld hat ⇒ no send. ADDITIVE: new export only. Mirrors dailyCoChase.
// ─────────────────────────────────────────────────────────────
exports.dailyMatterportChase = functions.pubsub
  .schedule("0 8 * * 1-5")
  .timeZone(TZ)
  .onRun(async () => {
    const users = await getUsers();
    const scanner = users.find(u => u && u.active !== false && Array.isArray(u.caps) && u.caps.includes("matterport.own"));
    if (!scanner) { functions.logger.info("[dailyMatterportChase] no matterport.own hat set — skip"); return null; }
    const snap = await db.collection("jobs").get();
    let count = 0, oldest = null;
    snap.forEach(d => {
      if (isCommercialJob(d.data()?.data)) return;   // Commercial mode: residential-process chase — skip commercial jobs
      const j = (d.data() && d.data().data) || {};
      if (j.type === "quote") return;
      const hasLink = !!(j.matterportLink || (Array.isArray(j.matterportLinks) && j.matterportLinks.length));
      // v424: before-drywall window — rough >= 85% AND finish not started (mirrors
      // matterportScanNeeded in App.js). Drops finished service/T&M jobs.
      const roughPct = parseInt(String(j.roughStage || "0"), 10) || 0;
      const finishPct = parseInt(String(j.finishStage || "0"), 10) || 0;
      // v439: Matterport switched off in Job Info → Job Sections = no scan.
      const mpHidden = !!(j.hiddenSections && j.hiddenSections.matterport);
      if (roughPct >= 85 && finishPct === 0 && (j.matterportStatus || "") !== "complete" && !hasLink && !j.matterportDismissed && !mpHidden) {
        count++;
        const t = Date.parse(j.matterportStatusDate || "");
        if (Number.isFinite(t) && (oldest === null || t < oldest)) oldest = t;
      }
    });
    if (count > 0) {
      const since = oldest !== null ? ` — oldest since ${new Date(oldest).toLocaleDateString("en-US")}` : "";
      await deliverIfWanted(scanner, "matterport_chase", {
        title: "📷 Matterport scans waiting",
        body: `${count} scan${count !== 1 ? "s" : ""} need to be done${since}.`,
        view: "myday",
      });
    }
    functions.logger.info("[dailyMatterportChase] ran", { count });
    return null;
  });

// ─────────────────────────────────────────────────────────────
// SCHEDULED — Weekly safety / toolbox-talk reminder (Mon 6:45am MT) → foremen.
// ─────────────────────────────────────────────────────────────
exports.weeklySafetyReminder = functions.pubsub
  .schedule("45 6 * * 1")
  .timeZone(TZ)
  .onRun(async () => {
    await sendToRoles(["foreman"], {
      title: "🦺 Toolbox talk", body: "Run this week's safety / toolbox talk with your crew.",
    }, [], "reminder_safety");
    return null;
  });

// ─────────────────────────────────────────────────────────────
// WAVE-2 AUTO-NUDGES — book-routed + foreman. All read-only scans; delivery
// goes through deliverIfWanted (push + inbox, gated on each person's toggle).
// ADDITIVE: new scheduled exports only.
// ─────────────────────────────────────────────────────────────
const _dayInTZ = (s) => { if (!s) return ""; const d = new Date(s); return isNaN(d) ? String(s).slice(0, 10) : d.toLocaleDateString("en-CA", { timeZone: TZ }); };
const _ageDays = (s) => { const t = Date.parse(s || ""); return Number.isFinite(t) ? (Date.now() - t) / 86400000 : 0; };
const _isQuote = (j) => j.type === "quote";
const _finishDone = (j) => (j.finishStatus === "complete") || (parseInt(j.finishStage, 10) === 100);
const _activeJob = (j) => !_isQuote(j) && !j.tempPed && !_finishDone(j);

// 1) Stale job — active job not touched in 5+ days → its foreman + coordinator.
// Daily 7:30am weekdays. Digest (one push each), so a quiet week buzzes once.
exports.dailyStaleJobChase = functions.pubsub
  .schedule("30 7 * * 1-5")
  .timeZone(TZ)
  .onRun(async () => {
    const users = await getUsers();
    const snap = await db.collection("jobs").get();
    const byForeman = {}; // name → count
    const byCoord = {};    // coordId → {coord, count}
    snap.forEach(d => {
      if (isCommercialJob(d.data()?.data)) return;   // Commercial mode: residential-process chase — skip commercial jobs
      const j = d.data()?.data || {};
      if (!_activeJob(j)) return;
      if (_ageDays(j.updated_at) < 5) return;
      const fm = j.foreman;
      if (fm && fm !== "Unassigned") byForeman[fm] = (byForeman[fm] || 0) + 1;
      const coord = coordUserOf(users, fm);
      if (coord) { if (!byCoord[coord.id]) byCoord[coord.id] = { coord, count: 0 }; byCoord[coord.id].count++; }
    });
    const sends = [];
    Object.entries(byForeman).forEach(([fm, count]) => {
      const u = users.find(x => (x.name || "").toLowerCase() === fm.toLowerCase());
      if (u) sends.push(deliverIfWanted(u, "stale_job", { title: "🕸️ Stale job", body: `${count} of your job${count !== 1 ? "s have" : " has"} had no update in 5+ days.` }));
    });
    Object.values(byCoord).forEach(({ coord, count }) => {
      sends.push(deliverIfWanted(coord, "stale_job", { title: "🕸️ Stale jobs in your book", body: `${count} job${count !== 1 ? "s" : ""} in your book ${count !== 1 ? "have" : "has"} gone quiet for 5+ days.` }));
    });
    await Promise.all(sends);
    functions.logger.info("[dailyStaleJobChase] ran", { foremen: Object.keys(byForeman).length, coordinators: Object.keys(byCoord).length });
    return null;
  });

// 2) Daily-update missing — active job with a foreman but no daily update logged
// TODAY → that foreman. 4:45pm weekdays (after the 4:30 lead reminder). Digest.
exports.dailyUpdateMissing = functions
  .runWith({ memory: "512MB" })
  .pubsub.schedule("45 16 * * 1-5")
  .timeZone(TZ)
  .onRun(async () => {
    const users = await getUsers();
    const today = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
    const snap = await db.collection("jobs").get();
    const byForeman = {};
    snap.forEach(d => {
      if (isCommercialJob(d.data()?.data)) return;   // Commercial mode: residential-process chase — skip commercial jobs
      const j = d.data()?.data || {};
      if (!_activeJob(j)) return;
      if (parseInt(j.roughStage, 10) === 0 && !j.roughStatus) return; // not started yet — no crew on site
      const fm = j.foreman;
      if (!fm || fm === "Unassigned") return;
      // Daily updates live in roughUpdates/finishUpdates ({date, createdAt, ...});
      // j.dailyUpdates was a dead pre-refactor field that made this 100% false-positive.
      const loggedToday = [...(j.roughUpdates || []), ...(j.finishUpdates || [])]
        .some(u => u && (_dayInTZ(u.createdAt || u.date) === today));
      if (loggedToday) return;
      byForeman[fm] = (byForeman[fm] || 0) + 1;
    });
    const sends = [];
    Object.entries(byForeman).forEach(([fm, count]) => {
      const u = users.find(x => (x.name || "").toLowerCase() === fm.toLowerCase());
      if (u) sends.push(deliverIfWanted(u, "daily_update_missing", { title: "📝 Daily update", body: `${count} of your active job${count !== 1 ? "s have" : " has"} no update logged today.` }));
    });
    await Promise.all(sends);
    functions.logger.info("[dailyUpdateMissing] ran", { foremen: Object.keys(byForeman).length });
    return null;
  });

// 3) Book digest — each coordinator gets a morning count of jobs in their book
// that need attention (open punch / unscheduled RT / pending CO / open Q).
// 6:50am weekdays (just after the 6:30 Huddle nudge).
exports.dailyBookDigest = functions.pubsub
  .schedule("50 6 * * 1-5")
  .timeZone(TZ)
  .onRun(async () => {
    // RETIRED v427 — coordinators/books are gone; dailyMyDayDigest replaces it.
    functions.logger.info("[dailyBookDigest] retired — no-op (see dailyMyDayDigest)");
    return null;
  });

// v427 — one morning push per person: their My Day in a line. Replaces the
// coordinator-routed book digest. Read-only scan; push + inbox via deliverIfWanted.
exports.dailyMyDayDigest = functions.pubsub
  .schedule("45 6 * * 1-5")
  .timeZone(TZ)
  .onRun(async () => {
    const users = await getUsers();
    const todayYmd = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
    const env = (s) => s.docs.map(d => { const raw = d.data(); const data = raw && raw.data; return data ? { id: d.id, ...data } : null; }).filter(Boolean);
    const [jobsSnap, needsSnap, rlSnap] = await Promise.all([
      db.collection("jobs").get(), db.collection("needs").get(), db.collection("redlineWalks").get(),
    ]);
    const needs = env(needsSnap);
    const counts = digestCounts({ users, jobs: env(jobsSnap), needs, redlines: env(rlSnap), todayYmd });
    const sends = [];
    users.filter(u => u && u.active !== false && u.name).forEach(u => {
      const line = digestLine(counts.get(u.name));
      if (line) sends.push(deliverIfWanted(u, "myday_digest", { title: "☀️ Your day", body: line, view: "myday" }));
    });
    // v446: overdue chase — assignee every other day overdue (2, 4, 6…) unless
    // they replied in the last 48h; requester every 5th day. Own pref key
    // `myday_chase` (NOTIF_CATEGORIES) so it can be muted apart from the digest.
    const chases = chaseMessages(chaseTargets({ needs, users, todayYmd, nowMs: Date.now() }));
    chases.forEach(c => {
      const u = userByName(users, c.name);
      if (u) sends.push(deliverIfWanted(u, "myday_chase", { title: c.title, body: c.body, view: c.view, needId: c.needId }));
    });
    await Promise.all(sends);
    functions.logger.info("[dailyMyDayDigest] ran", { sent: sends.length, chases: chases.length });
    return null;
  });

// ─────────────────────────────────────────────────────────────
// CLAUDE AGENTS — shared caller + draft-only agents
// Key lives in the ANTHROPIC_API_KEY secret (functions:secrets:set), bound per
// function via runWith({secrets}). All outputs are DRAFTS the user reviews —
// nothing auto-saves or sends. ADDITIVE: new helper + exports only.
// ─────────────────────────────────────────────────────────────
const ANTHROPIC_MODEL = "claude-haiku-4-5-20251001";
async function callClaude({ system, user, model, maxTokens }) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error("ANTHROPIC_API_KEY not configured");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: model || ANTHROPIC_MODEL,
      max_tokens: maxTokens || 400,
      system: system || "",
      messages: [{ role: "user", content: String(user || "") }],
    }),
  });
  const data = await r.json();
  if (!r.ok) {
    functions.logger.warn("[callClaude] API error", { status: r.status, error: data && data.error });
    throw new Error((data && data.error && data.error.message) || `Claude API ${r.status}`);
  }
  return (data.content || []).map(b => b.text || "").join("").trim();
}

// Agent 1 — End-of-day update drafter. Client passes the job name + a context
// string (today's closed punch, etc.); returns a short editable draft.
exports.draftDailyUpdate = functions
  .runWith({ secrets: ["ANTHROPIC_API_KEY"] })
  .https.onCall(async (data) => {
    requireAppKey(data);
    const jobName = (data && data.jobName) || "this job";
    const context = (data && data.context) || "";
    const system =
      "You write brief end-of-day field updates for an electrical contractor's daily job log. " +
      "Write 1-3 plain sentences a foreman would text the office: what got done today and where the job stands. " +
      "Use ONLY the facts provided — never invent specifics, names, or numbers. " +
      "No greeting, no sign-off, no markdown, no bullet points. " +
      "If little or nothing is provided, write a short honest placeholder the foreman can finish.";
    try {
      const text = await callClaude({ system, user: `Job: ${jobName}\n\n${context}`, maxTokens: 300 });
      return { ok: true, text };
    } catch (e) {
      functions.logger.warn("[draftDailyUpdate] failed", { error: e.message });
      return { ok: false, error: e.message || "draft failed" };
    }
  });

// Agent 2 — In-app help. Answers a question grounded ONLY in the app's feature
// reference (passed from the client's FEATURES_MD_INLINE). Read-only.
exports.appHelp = functions
  .runWith({ secrets: ["ANTHROPIC_API_KEY"] })
  .https.onCall(async (data) => {
    requireAppKey(data);
    const question = String((data && data.question) || "").trim();
    const docs = String((data && data.docs) || "");
    if (!question) return { ok: false, error: "question required" };
    const system =
      "You are the in-app help assistant for Homestead Electric's field-ops app. " +
      "Answer the user's question about how to use THIS app, grounded ONLY in the feature reference provided. " +
      "Be concise and practical — a few sentences or short numbered steps. If the reference doesn't cover it, " +
      "say so plainly and suggest asking Koy. Plain text, no markdown headers.";
    try {
      const answer = await callClaude({
        system,
        user: `Feature reference:\n${docs || "(none provided)"}\n\nQuestion: ${question}`,
        maxTokens: 500,
      });
      return { ok: true, answer };
    } catch (e) {
      functions.logger.warn("[appHelp] failed", { error: e.message });
      return { ok: false, error: e.message || "help failed" };
    }
  });

// Agent 3 — Voice note cleanup. Tidies a raw speech transcript into clean note
// text; the client's existing triage hint then runs on it. Returns text only;
// on any failure returns the raw transcript so voice notes never break.
exports.cleanVoiceNote = functions
  .runWith({ secrets: ["ANTHROPIC_API_KEY"] })
  .https.onCall(async (data) => {
    requireAppKey(data);
    const transcript = String((data && data.transcript) || "").trim();
    if (!transcript) return { ok: false, error: "transcript required" };
    const system =
      "You clean up a spoken field note from an electrician into tidy written text for a job log. " +
      "Fix grammar and filler words, keep ALL the facts, add nothing. If there are multiple distinct items, " +
      "put each on its own line starting with '- '. Plain text only, no headers, no commentary.";
    try {
      const text = await callClaude({ system, user: transcript, maxTokens: 400 });
      return { ok: true, text: text || transcript };
    } catch (e) {
      functions.logger.warn("[cleanVoiceNote] failed", { error: e.message });
      return { ok: false, error: e.message || "cleanup failed", text: transcript };
    }
  });

// ─────────────────────────────────────────────────────────────
// HTTPS CALLABLE — Push Drive plans to Simpro (additive only)
// ─────────────────────────────────────────────────────────────
// Called from the app when user clicks "Push to Simpro" on a job.
// Downloads files from Google Drive and uploads them to Simpro.
// Never deletes anything from Simpro.

const SIMPRO_TOKEN = "402222413e886be0bda7bd5173aa8e215d34bcdb";
const SIMPRO_BASE  = "https://homesteadelectric.simprosuite.com/api/v1.0/companies/0";
const DRIVE_KEY    = "AIzaSyAQl6V74U502_ZHF3h_1W0yYDuKr2mLI5Q";
const MAX_FILE_BYTES = 15 * 1024 * 1024; // 15 MB per-file cap

async function simproReq(method, path, body) {
  const opts = {
    method,
    headers: { "Authorization": `Bearer ${SIMPRO_TOKEN}`, "Content-Type": "application/json" },
  };
  if (body) opts.body = JSON.stringify(body);
  const r = await fetch(`${SIMPRO_BASE}${path}`, opts);
  const text = await r.text();
  const retryAfter = r.headers.get("retry-after");
  try { return { ok: r.ok, status: r.status, retryAfter, data: JSON.parse(text) }; }
  catch { return { ok: r.ok, status: r.status, retryAfter, data: text }; }
}

// Retry-aware wrapper. Simpro's public API rate-limits at ~60 req/min per
// token; bulk fetches trip 429s easily. On 429 we back off (honoring
// Retry-After when present) and retry up to 5 attempts with jittered
// exponential backoff. 5xx also retries. Everything else returns as-is.
async function simproReqWithRetry(method, path, body, {maxAttempts = 5} = {}) {
  let lastRes = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let r;
    try {
      r = await simproReq(method, path, body);
    } catch (e) {
      // Network-level failure (Node fetch throws "fetch failed": DNS, reset,
      // timeout). Retry reads only: a write may have reached Simpro before the
      // connection dropped, and resending it could double it. Dec 20: one blip
      // turned into 15 plan intake errors because nothing retried.
      if (String(method).toUpperCase() !== "GET") throw e;
      if (attempt === maxAttempts) {
        const err = new Error(`Simpro unreachable (${e.message || e})`);
        err.simproUnreachable = true;
        throw err;
      }
      await new Promise(res => setTimeout(res, Math.min(15000, 1000 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 400)));
      continue;
    }
    lastRes = r;
    const shouldRetry = r.status === 429 || (r.status >= 500 && r.status < 600);
    if (!shouldRetry) return r;
    if (attempt === maxAttempts) break;
    const headerWait = Number(r.retryAfter);
    // Exponential backoff: 1s, 2s, 4s, 8s (+ jitter). Cap at 15s.
    const backoff = Math.min(15000, 1000 * Math.pow(2, attempt - 1));
    const jitter = Math.floor(Math.random() * 400);
    const waitMs = (Number.isFinite(headerWait) && headerWait > 0 ? headerWait * 1000 : backoff) + jitter;
    await new Promise(res => setTimeout(res, waitMs));
  }
  return lastRes;
}

async function listDriveItems(folderId, parentFolderName, depth, driveKey) {
  if (depth > 3) return [];
  const url = `https://www.googleapis.com/drive/v3/files` +
    `?q=%27${folderId}%27+in+parents+and+trashed=false` +
    `&key=${driveKey}&fields=files(id,name,mimeType,size)` +
    `&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true&orderBy=name`;
  const r = await fetch(url);
  const data = await r.json();
  if (data.error) throw new Error(data.error.message || "Drive listing failed");
  const items = data.files || [];

  const files = items
    .filter(f => f.mimeType !== "application/vnd.google-apps.folder")
    .filter(f => !f.mimeType.startsWith("application/vnd.google-apps."))
    .map(f => ({ ...f, _folder: parentFolderName }));

  const subfolders = items.filter(f => f.mimeType === "application/vnd.google-apps.folder");
  const nested = await Promise.all(
    subfolders.map(sf => listDriveItems(sf.id, sf.name, depth + 1, driveKey))
  );
  return [...files, ...nested.flat()];
}

exports.pushPlansToSimpro = functions
  .runWith({ timeoutSeconds: 300, memory: "512MB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    const { simproJobNo, driveFolderId } = data || {};
    if (!simproJobNo) throw new functions.https.HttpsError("invalid-argument", "Missing simproJobNo");
    if (!driveFolderId) throw new functions.https.HttpsError("invalid-argument", "Missing driveFolderId");

    // 1. Fetch existing Simpro files (flat list, check by filename)
    const filesRes = await simproReq("GET", `/jobs/${simproJobNo}/attachments/files/`);
    const existingFiles = Array.isArray(filesRes.data) ? filesRes.data : [];
    const existingFilenames = new Set(existingFiles.map(f => f.Filename));

    // 2. Fetch existing Simpro folders
    const foldersRes = await simproReq("GET", `/jobs/${simproJobNo}/attachments/folders/`);
    const existingFolders = Array.isArray(foldersRes.data) ? foldersRes.data : [];
    const simpFolderMap = {}; // folder name → Simpro folder ID
    existingFolders.forEach(f => { simpFolderMap[f.Name] = f.ID; });

    // 3. Recursively list Drive files
    const driveFiles = await listDriveItems(driveFolderId, "Root", 0, DRIVE_KEY);

    // 4. Upload new files to Simpro
    const uploaded = [], skipped = [], errors = [];

    for (const f of driveFiles) {
      if (existingFilenames.has(f.name)) {
        skipped.push(f.name);
        continue;
      }

      const fileSize = parseInt(f.size || "0", 10);
      if (fileSize > MAX_FILE_BYTES) {
        errors.push({ name: f.name, error: `Too large (${Math.round(fileSize / 1024 / 1024)}MB, max 15MB)` });
        continue;
      }

      // Create Simpro folder if needed
      let folderIdInSimpro = null;
      if (f._folder && f._folder !== "Root") {
        if (simpFolderMap[f._folder]) {
          folderIdInSimpro = simpFolderMap[f._folder];
        } else {
          const fr = await simproReq("POST", `/jobs/${simproJobNo}/attachments/folders/`, { Name: f._folder });
          if (fr.ok && fr.data && fr.data.ID) {
            simpFolderMap[f._folder] = fr.data.ID;
            folderIdInSimpro = fr.data.ID;
          }
        }
      }

      // Download from Drive
      const dlUrl = `https://www.googleapis.com/drive/v3/files/${f.id}?alt=media&key=${DRIVE_KEY}&supportsAllDrives=true`;
      let fileBuffer;
      try {
        const dlRes = await fetch(dlUrl);
        if (!dlRes.ok) { errors.push({ name: f.name, error: `Drive download failed (${dlRes.status})` }); continue; }
        fileBuffer = await dlRes.arrayBuffer();
      } catch (e) {
        errors.push({ name: f.name, error: `Drive error: ${e.message}` });
        continue;
      }

      // Upload to Simpro
      const base64 = Buffer.from(fileBuffer).toString("base64");
      const uploadBody = { Filename: f.name, Base64Data: base64 };
      if (folderIdInSimpro) uploadBody.Folder = folderIdInSimpro;

      const upRes = await simproReq("POST", `/jobs/${simproJobNo}/attachments/files/`, uploadBody);
      if (upRes.ok) {
        uploaded.push(f.name);
        existingFilenames.add(f.name);
      } else {
        const errMsg = upRes.data && upRes.data.errors
          ? upRes.data.errors.map(e => e.message).join("; ")
          : String(upRes.data).slice(0, 120);
        errors.push({ name: f.name, error: errMsg });
      }
    }

    return { uploaded, skipped, errors };
  });

// ─── Pull the job's documents from the system-of-record INTO its Drive folder ──
// Koy, 2026-09-17: "when I click Create a Drive Folder … pull both the
// subfolders and all the plans out of Simpro into that Drive Folder
// automatically … bring everything over." The mirror image of
// pushPlansToSimpro. Fired by the app right after createJobDriveFolder (and
// by a manual "Pull from Simpro" button to fill gaps later).
//
// PROVIDER SEAM (Simpro → Procore, March 2027): everything Simpro-specific is
// in DOC_PROVIDERS.simpro — list folders, list files, file detail, fetch bytes.
// The planner (functions/docPull.js, pure, prebuild-tested) and the Drive
// side never see Simpro. Adding Procore = one more entry in DOC_PROVIDERS.
//
// Verified 2026-09-17 from Koy's Mac: Simpro's `?display=Base64` returned a
// 43.7 MB plan byte-exact in 9.5 s; the jobs parent lives in the Shared Drive
// "Homestead Job Organization", so SA-created files use pooled quota.
// Hence 2 GB / 540 s, sequential file fetches (Simpro ≈60 req/min), and a
// RESUMABLE Drive upload (multipart caps at 5 MB).
//
// Progress lives on the job doc at data.docPull (throttled writes, dotted
// path, updated_at ISO string like createJobDriveFolder) so the Drive section
// shows "Pulling from Simpro… 14 of 22" off the normal jobs listener.
// Idempotent: dedupe by filename within a folder — re-running fills gaps only.
const { planDocPull } = require("./docPull.js");
const { candidateSiteInfo } = require("./simproShape.js");
const DOC_PROVIDERS = {
  simpro: {
    label: "Simpro",
    jobRef: (job) => String(job.simproNo || "").trim(),
    async listFolders(no) { const r = await simproReqWithRetry("GET", `/jobs/${encodeURIComponent(no)}/attachments/folders/`); return Array.isArray(r.data) ? r.data.map(f => ({ id: f.ID, name: String(f.Name || "") })) : []; },
    async listFiles(no)   { const r = await simproReqWithRetry("GET", `/jobs/${encodeURIComponent(no)}/attachments/files/`);   return Array.isArray(r.data) ? r.data.map(f => ({ id: f.ID, name: String(f.Filename || "") })) : []; },
    async fileDetail(no, id) {
      const r = await simproReqWithRetry("GET", `/jobs/${encodeURIComponent(no)}/attachments/files/${encodeURIComponent(id)}`, null, { maxAttempts: 3 });
      if (!r.ok || !r.data || typeof r.data !== "object") return null;
      const d = r.data;
      return { id: d.ID, name: String(d.Filename || ""), bytes: Number(d.FileSizeBytes) || 0, mime: String(d.MimeType || ""), folder: d.Folder && d.Folder.Name ? String(d.Folder.Name) : "" };
    },
    async fetchBytes(no, id) {
      const r = await simproReqWithRetry("GET", `/jobs/${encodeURIComponent(no)}/attachments/files/${encodeURIComponent(id)}?display=Base64`, null, { maxAttempts: 3 });
      if (!r.ok || !r.data || !r.data.Base64Data) throw new Error(`Simpro download failed (${r.status})`);
      return Buffer.from(r.data.Base64Data, "base64");
    },
  },
};
// Full `drive` scope here (not drive.file): the SA is a member of the Shared
// Drive, and dedupe must SEE files people dropped in by hand — drive.file only
// shows what the app itself created (the org-key lesson, v384).
function _driveFullClient() {
  const auth = new google.auth.GoogleAuth({ scopes: ["https://www.googleapis.com/auth/drive"] });
  return { drive: google.drive({ version: "v3", auth }), auth };
}
async function _driveListChildren(drive, folderId) {
  const out = []; let pageToken;
  do {
    const r = await drive.files.list({ q: `'${folderId}' in parents and trashed=false`, fields: "nextPageToken,files(id,name,mimeType)", pageSize: 1000, pageToken, supportsAllDrives: true, includeItemsFromAllDrives: true });
    out.push(...(r.data.files || [])); pageToken = r.data.nextPageToken;
  } while (pageToken);
  return out;
}
// Resumable upload (metadata → session URL → one PUT of the bytes). Plans run
// 25–50 MB; multipart tops out at 5 MB. Returns the new file id.
async function _driveUploadResumable(auth, { name, mime, parentId, buffer }) {
  const client = await auth.getClient();
  const tok = (await client.getAccessToken()).token;
  const init = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id", {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": mime || "application/octet-stream", "X-Upload-Content-Length": String(buffer.length) },
    body: JSON.stringify({ name, parents: [parentId] }),
  });
  if (!init.ok) throw new Error(`Drive upload init ${init.status}: ${(await init.text()).slice(0, 160)}`);
  const session = init.headers.get("location");
  if (!session) throw new Error("Drive upload: no session URL");
  const put = await fetch(session, { method: "PUT", headers: { "Content-Type": mime || "application/octet-stream", "Content-Length": String(buffer.length) }, body: buffer });
  if (!put.ok) throw new Error(`Drive upload ${put.status}: ${(await put.text()).slice(0, 160)}`);
  const j = await put.json().catch(() => ({}));
  return j.id || "";
}
// v749: a Drive resumable upload session for a file of known size. v768: the
// pieces are sent by functions/gcDriveCopy.js (32 MB from Storage, across runs).
async function _driveResumableSession(auth, { name, mime, parentId, size }) {
  const client = await auth.getClient();
  const tok = (await client.getAccessToken()).token;
  const init = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id", {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": mime || "application/octet-stream", "X-Upload-Content-Length": String(size) },
    body: JSON.stringify({ name, parents: [parentId] }),
  });
  if (!init.ok) throw new Error(`Drive upload init ${init.status}: ${(await init.text()).slice(0, 160)}`);
  const session = init.headers.get("location");
  if (!session) throw new Error("Drive upload: no session URL");
  return session;
}
const DOC_PULL_STALE_MS = 12 * 60 * 1000;   // a "running" older than the 9-min function ceiling is a crashed run
// Commercial mode (2026-09-25): the pull body is a helper so the weekly
// commercial re-pull (weeklyCommercialDocPull) and the callable share it.
async function _pullJobDocs(jobId, providerKey, by) {
    const provider = DOC_PROVIDERS[providerKey];
    if (!jobId) throw new functions.https.HttpsError("invalid-argument", "Missing jobId");
    if (!provider) throw new functions.https.HttpsError("invalid-argument", `Unknown provider ${providerKey}`);
    const ref = db.collection("jobs").doc(jobId);
    const snap = await ref.get();
    if (!snap.exists) throw new functions.https.HttpsError("not-found", "Job not found");
    const job = snap.data()?.data || {};
    const jobNo = provider.jobRef(job);
    const folderId = String(job.driveFolderId || "").trim();
    if (!jobNo) throw new functions.https.HttpsError("failed-precondition", `This job has no ${provider.label} job number.`);
    if (!folderId) throw new functions.https.HttpsError("failed-precondition", "Create or link the Drive folder first.");
    const prev = job.docPull || {};
    if (prev.status === "running" && Date.now() - (Date.parse(prev.startedAt) || 0) < DOC_PULL_STALE_MS) {
      return { alreadyRunning: true, done: prev.done || 0, total: prev.total || 0 };
    }
    const startedAt = new Date().toISOString();
    let lastWrite = 0;
    const state = { provider: providerKey, status: "running", startedAt, finishedAt: "", total: 0, done: 0, skipped: 0, errors: [], lastFile: "", by: String(by || "") };
    const save = async (force) => {
      if (!force && Date.now() - lastWrite < 3000) return;
      lastWrite = Date.now();
      try { await ref.update({ "data.docPull": { ...state, errors: state.errors.slice(0, 25) }, updated_at: new Date().toISOString() }); }
      catch (e) { functions.logger.warn("pullJobDocsToDrive progress write failed", { jobId, error: e.message }); }
    };
    try {
      // 1. What the provider has (detail per file: size / folder / mime — sequential, rate-limited)
      const [srcFolders, srcList] = await Promise.all([provider.listFolders(jobNo), provider.listFiles(jobNo)]);
      const srcFiles = [];
      for (const f of srcList) { const d = await provider.fileDetail(jobNo, f.id); srcFiles.push(d || { id: f.id, name: f.name, bytes: 0, mime: "", folder: "" }); }
      // 2. What Drive already has (one level of subfolders — mirrors how we create them)
      const { drive, auth } = _driveFullClient();
      const top = await _driveListChildren(drive, folderId);
      const driveFolders = {};
      const driveFiles = [];
      for (const it of top) {
        if (it.mimeType === "application/vnd.google-apps.folder") driveFolders[String(it.name || "").trim()] = it.id;
        else driveFiles.push({ name: it.name, folderName: "" });
      }
      for (const [name, id] of Object.entries(driveFolders)) {
        for (const it of await _driveListChildren(drive, id)) if (it.mimeType !== "application/vnd.google-apps.folder") driveFiles.push({ name: it.name, folderName: name });
      }
      // A plan-intake folder mirrors Simpro under SIMPRO/<Simpro folder> (the watcher
      // keeps it filled), so what's there counts as already pulled — Pull from Simpro
      // must not drop a second copy at the top (2026-12-07, Simpro watch).
      const simproDir = Object.entries(driveFolders).find(([n]) => /^\s*simpro\s*$/i.test(n));
      if (simproDir) {
        for (const it of await _driveListChildren(drive, simproDir[1])) {
          if (it.mimeType !== "application/vnd.google-apps.folder") driveFiles.push({ name: it.name, folderName: "" });
          else for (const g of await _driveListChildren(drive, it.id)) if (g.mimeType !== "application/vnd.google-apps.folder") driveFiles.push({ name: g.name, folderName: String(it.name || "").trim() });
        }
      }
      // 3. Plan (pure), then execute
      const plan = planDocPull({ files: srcFiles, folders: srcFolders.map(f => f.name), driveFolders, driveFiles });
      state.total = plan.copies.length; state.skipped = plan.skipped.filter(x => x.reason === "already in Drive").length;
      await save(true);
      for (const name of plan.makeFolders) {
        const r = await drive.files.create({ requestBody: { name, parents: [folderId], mimeType: "application/vnd.google-apps.folder" }, fields: "id", supportsAllDrives: true });
        driveFolders[name] = r.data.id;
      }
      for (const c of plan.copies) {
        state.lastFile = c.name;
        try {
          const buffer = await provider.fetchBytes(jobNo, c.id);
          const parentId = c.folderName ? driveFolders[c.folderName] : folderId;
          if (!parentId) throw new Error(`no Drive folder for "${c.folderName}"`);
          await _driveUploadResumable(auth, { name: c.name, mime: c.mime, parentId, buffer });
          state.done += 1;
        } catch (e) {
          state.errors.push({ name: c.name, error: String(e.message || e).slice(0, 160) });
          functions.logger.warn("pullJobDocsToDrive file failed", { jobId, file: c.name, error: e.message });
        }
        await save(false);
      }
      state.status = "done"; state.finishedAt = new Date().toISOString(); state.lastFile = "";
      await save(true);
      functions.logger.info("pullJobDocsToDrive done", { jobId, jobNo, total: state.total, done: state.done, skipped: state.skipped, errors: state.errors.length, folders: plan.makeFolders.length });
      return { total: state.total, done: state.done, skipped: state.skipped, errors: state.errors, foldersMade: plan.makeFolders };
    } catch (e) {
      state.status = "error"; state.finishedAt = new Date().toISOString(); state.message = String(e.message || e).slice(0, 200);
      await save(true);
      functions.logger.error("pullJobDocsToDrive failed", { jobId, error: e.message });
      throw new functions.https.HttpsError("internal", state.message);
    }
}



exports.pullJobDocsToDrive = functions
  .runWith({ timeoutSeconds: 540, memory: "2GB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    const jobId = String((data && data.jobId) || "").trim();
    const providerKey = String((data && data.provider) || "simpro");
    return _pullJobDocs(jobId, providerKey, (data && data.by) || "");
  });

// Commercial jobs keep receiving revisions, addenda and approved submittals in
// Simpro through pre-con, so re-pull every Monday while the job has no manual
// stage (In Progress / Hold / Closeout / Complete). Dedupe makes it idempotent.
exports.weeklyCommercialDocPull = functions
  .runWith({ timeoutSeconds: 540, memory: "2GB" })
  .pubsub.schedule("15 5 * * 1")
  .timeZone(TZ)
  .onRun(async () => {
    const snap = await db.collection("jobs").get();
    let ran = 0, skipped = 0;
    for (const d of snap.docs) {
      const j = d.data()?.data || {};
      if (!isCommercialJob(j) || !j.driveFolderId || !j.simproNo || j.type === "quote" || j.archived || j.deleted) continue;
      if (j.commercial && j.commercial.stage) { skipped++; continue; }
      try { await _pullJobDocs(d.id, "simpro", "weekly"); ran++; }
      catch (e) { functions.logger.warn("weeklyCommercialDocPull: job failed", { jobId: d.id, error: e.message }); }
    }
    functions.logger.info("weeklyCommercialDocPull done", { ran, skipped });
    return null;
  });

// Read-only: the attachment folder NAMES on one Simpro job — feeds the Add
// Building "Simpro folder" picker (Projects spec 2026-10-15 §6.2). No writes,
// no file contents; app-key gated like its Simpro siblings.
exports.listSimproJobFolders = functions.https.onCall(async (data) => {
  requireAppKey(data);
  const no = String((data && data.simproNo) || "").replace(/^#/, "").trim();
  if (!/^\d+$/.test(no)) throw new functions.https.HttpsError("invalid-argument", "simproNo must be a Simpro job number");
  // Call Simpro directly (not DOC_PROVIDERS.simpro.listFolders, which swallows failures into []) so a Simpro error reaches the client's fallback.
  const r = await simproReqWithRetry("GET", `/jobs/${encodeURIComponent(no)}/attachments/folders/`);
  if (!r || !r.ok || !Array.isArray(r.data)) {
    throw new functions.https.HttpsError(r && r.status === 404 ? "not-found" : "unavailable", "Couldn't read Simpro folders for job " + no);
  }
  return { folders: r.data.map(f => ({ id: f.ID, name: String(f.Name || "") })).filter(f => f.name) };
});

// ─── Get Simpro Job Financials ────────────────────────────────────────────────
exports.getSimproJobFinancials = functions.https.onCall(async (data) => {
    requireAppKey(data);
  const { simproJobNo } = data || {};
  if (!simproJobNo) throw new functions.https.HttpsError("invalid-argument", "simproJobNo required");

  const resp = await fetch(
    `${SIMPRO_BASE}/jobs/?ID=${encodeURIComponent(simproJobNo)}&pageSize=1&columns=ID,Total,Totals`,
    { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` } }
  );
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new functions.https.HttpsError("internal", `Simpro error: ${resp.status} ${body.slice(0,200)}`);
  }
  const results = await resp.json();
  const job = Array.isArray(results) ? results[0] : null;
  if (!job) throw new functions.https.HttpsError("not-found", `No job found for No=${simproJobNo}`);

  const t = job.Totals || {};
  const actual   = t.NettMargin?.Actual   ?? null;
  const estimate = t.NettMargin?.Estimate ?? null;

  // actual === 100 means no real costs have been tracked yet in Simpro
  const hasRealActual = actual !== null && actual !== 100;

  // Pick Actual when real costs are tracked, else Estimate. Falls through
  // to a flat number when Simpro returns one, then null.
  const pickAE = (obj) => {
    if (obj == null) return null;
    if (typeof obj === "number") return obj;
    return hasRealActual ? (obj.Actual ?? obj.Estimate ?? null) : (obj.Estimate ?? obj.Actual ?? null);
  };
  // Simpro's /jobs response has TWO separate objects we care about:
  //   job.Total  → { IncTax, ExTax, Tax } — the headline contract dollars
  //   job.Totals → { NettMargin, NettPL, MaterialsCost, ResourcesCost, ... }
  // We were originally only requesting columns=Totals, so job.Total was
  // missing from the response → all dollar fields came back null. Fixed
  // above by adding `Total` to the columns list. Read the headline
  // numbers from job.Total first, with a fallback to summing cost
  // components in case a tenant doesn't return Total.
  const top = job.Total || {};
  const _aeNum = (o) => o == null ? null
                       : typeof o === "number" ? o
                       : (o.Estimate ?? o.Actual ?? null);
  const _matCost = _aeNum(t.MaterialsCost);
  const _resCost = _aeNum(t.ResourcesCost);
  const _matMk   = _aeNum(t.MaterialsMarkup);
  const _resMk   = _aeNum(t.ResourcesMarkup);
  const _haveAnyComponent = _matCost != null || _resCost != null || _matMk != null || _resMk != null;
  const _derivedSubTotal = _haveAnyComponent
    ? ((_matCost||0) + (_resCost||0) + (_matMk||0) + (_resMk||0))
    : null;
  const totalIncTax = top.IncTax ?? t.IncTax ?? _derivedSubTotal;
  const totalExTax  = top.ExTax  ?? t.ExTax  ?? _derivedSubTotal;

  return {
    // Existing fields — unchanged.
    margin:    hasRealActual ? actual : estimate,
    isEstimate: !hasRealActual,
    laborHoursActual:   t.ResourcesCost?.LaborHours?.Actual   ?? null,
    laborHoursEstimate: t.ResourcesCost?.LaborHours?.Estimate ?? null,
    // Job size dollars — what powers the Scoreboard's S/M/L tier weighting.
    // total = with tax (the headline number on Simpro's project summary).
    total:    totalIncTax,
    subTotal: totalExTax,
    // Net P/L in dollars — Actual when costs are tracked, Estimate
    // otherwise. (Reverted from max(Actual,Estimate) per request — Koy
    // wants the real delivered profit number, not bid as a floor.)
    // Falls back to MaterialsMarkup + ResourcesMarkup when NettPL is
    // missing entirely (verified: 9613 + 19524 = 29137 for Cowdrey).
    netPL: (() => {
      const direct = pickAE(t.NettPL);
      if (direct != null) return direct;
      const matMk = pickAE(t.MaterialsMarkup);
      const resMk = pickAE(t.ResourcesMarkup);
      if (matMk == null && resMk == null) return null;
      return (matMk||0) + (resMk||0);
    })(),
    netPLActual:   t.NettPL?.Actual   ?? null,
    netPLEstimate: t.NettPL?.Estimate ?? null,
    // Gross figures for drilldown / future use.
    grossPL:     pickAE(t.GrossPL),
    grossMargin: pickAE(t.GrossMargin),
    // Cost components (what shows in the Simpro summary breakdown).
    materialsCost:   pickAE(t.MaterialsCost),
    resourcesCost:   pickAE(t.ResourcesCost),
    materialsMarkup: pickAE(t.MaterialsMarkup),
    resourcesMarkup: pickAE(t.ResourcesMarkup),
    overhead:        pickAE(t.OverHead) ?? pickAE(t.Overhead),
    invoicedValue:   pickAE(t.Invoiced) ?? pickAE(t.InvoicedValue),
    // Raw blobs — forward-compat for any extra fields Simpro returns later
    // (saves a redeploy if their schema gains a field we want to surface).
    // _rawTotal  = job.Total  (IncTax, ExTax, Tax)
    // _rawTotals = job.Totals (cost components, margins, NettPL, ...)
    _rawTotal:  job.Total || null,
    _rawTotals: t,
  };
});

// ─── Shared parser for Simpro job AND quote records ──────────────────────────
// Simpro returns the same Site / SiteContact / Customer envelope on /jobs/{ID}
// and /quotes/{ID}, so one parser serves both. Lifted out of getSimproJobBasics
// unchanged when the quote endpoint was added (2026-08-05) — the job path's
// behavior is byte-for-byte what it was.
//
// Deliberately tolerant: this tenant's Site.Address arrives as either a plain
// string or a structured object, and the site contact's phone hides in any of
// four field names. The quote side's exact shape has never been confirmed
// against a real record, so every call logs the raw key sets — an unexpected
// field name shows up in the Cloud Functions log instead of silently yielding
// a blank prefill.
//
// Read-only: builds a plain object, writes nothing.
function _simproBasicsFrom(rec, label, fallbackName) {
  functions.logger.info(`${label} raw`, {
    topKeys:         rec ? Object.keys(rec)         : null,
    siteKeys:        rec.Site        ? Object.keys(rec.Site)        : null,
    siteContactKeys: rec.SiteContact ? Object.keys(rec.SiteContact) : null,
    customerKeys:    rec.Customer    ? Object.keys(rec.Customer)    : null,
    siteContactSample:     rec.SiteContact     || null,
    // Added 2026-08-06: the quote record carries CustomerContact /
    // AdditionalContacts and we don't yet know whether they're inlined or
    // stubs like Site was. Log the shape so the next real pull tells us
    // instead of us guessing — same technique that caught the Site stub.
    customerContactSample: rec.CustomerContact || null,
    additionalContactsLen: Array.isArray(rec.AdditionalContacts) ? rec.AdditionalContacts.length : null,
  });

  // ── Name: prefer Name, fall back to Description, then a placeholder.
  const name =
    (rec.Name && String(rec.Name).trim()) ||
    (rec.Description && String(rec.Description).trim()) ||
    fallbackName;

  // ── Address: Site.Address is either a string or { Address, City, State,
  // PostalCode }. Mirrors _runSimproCandidateRefresh.
  //
  // 2026-08-06 — the `Site.Name` fallback that used to live here is GONE. On
  // /quotes/{ID} Simpro returns Site as a bare reference — logged live as
  // siteKeys: ["ID","Name"], no address whatsoever — so the fallback fired
  // every time and wrote the SITE NAME into the address box ("Skyridge Lot 208
  // - Mayflower" instead of "1839 West Aries Place, Heber City, UT, 84032").
  // A site name is not an address and must never be offered as one; a blank
  // box is honest and the user fixes it in seconds, a plausible-looking wrong
  // address gets trusted. When the address isn't inline the caller resolves it
  // from `siteId` via _simproSiteAddress().
  let address = "";
  if (rec.Site) {
    if (typeof rec.Site.Address === "string") {
      address = rec.Site.Address;
    } else if (rec.Site.Address && typeof rec.Site.Address === "object") {
      const a = rec.Site.Address;
      address = [a.Address, a.City, a.State, a.PostalCode].filter(Boolean).join(", ");
    }
  }

  // ── GC / customer. The customer IS the general contractor on this tenant
  // (Koy, 2026-08-06: "it should pull the customer name for the GC"). Sits
  // right on the record — customerKeys logged as
  // ["ID","Type","CompanyName","GivenName","FamilyName"] — and was previously
  // ignored entirely, which is why the GC box stayed blank whenever the quote
  // had no SiteContact (it had none: siteContactKeys logged null).
  const cust = rec.Customer || {};
  const gc =
    String(cust.CompanyName || "").trim() ||
    [cust.GivenName, cust.FamilyName].map((x) => String(x || "").trim()).filter(Boolean).join(" ");

  // ── Site Contact: name + phone. CellPhone first — most useful on a jobsite.
  let siteContactName = "";
  let siteContactPhone = "";
  const sc = rec.SiteContact;
  if (sc && typeof sc === "object") {
    const parts = [sc.GivenName, sc.FamilyName].filter(Boolean);
    if (parts.length) siteContactName = parts.join(" ").trim();
    else if (sc.Name) siteContactName = String(sc.Name).trim();
    siteContactPhone =
      (sc.CellPhone && String(sc.CellPhone).trim()) ||
      (sc.Phone     && String(sc.Phone).trim())     ||
      (sc.WorkPhone && String(sc.WorkPhone).trim()) ||
      (sc.Mobile    && String(sc.Mobile).trim())    ||
      "";
  }

  // The quote's own attached contact, when it has one. This is ONE contact
  // already bound to this record — the same shape getSimproJobBasics has always
  // returned from SiteContact under the app key. The customer's FULL contact
  // list stays out of here on purpose: gcSimproCustomerContacts gates that
  // behind requireAdmin + live PIN because an enumerable bulk address book is a
  // different exposure from one contact on the job you're already looking at.
  const cc = rec.CustomerContact;
  if (!siteContactName && cc && typeof cc === "object") {
    const parts = [cc.GivenName, cc.FamilyName].filter(Boolean);
    if (parts.length) siteContactName = parts.join(" ").trim();
    else if (cc.Name) siteContactName = String(cc.Name).trim();
    if (!siteContactPhone) {
      siteContactPhone =
        (cc.CellPhone && String(cc.CellPhone).trim()) ||
        (cc.Phone     && String(cc.Phone).trim())     ||
        (cc.WorkPhone && String(cc.WorkPhone).trim()) ||
        "";
    }
  }

  return {
    name,
    address,
    gc,
    siteContactName,
    siteContactPhone,
    // Set when the address could not be read inline — the caller resolves it
    // with a second /sites/{ID} fetch. Quotes always land here.
    siteId: (rec.Site && rec.Site.ID) || null,
    // Forward-compat: raw blobs so the client can surface extra fields
    // without a redeploy.
    _rawSite:        rec.Site        || null,
    _rawSiteContact: rec.SiteContact || null,
    _rawCustomer:    rec.Customer    || null,
  };
}

// Resolve a site's real street address. Simpro returns Site as a bare
// {ID, Name} reference on /quotes/{ID} (and sometimes on /jobs/{ID}), so the
// address needs its own fetch. Read-only; returns "" on any failure rather
// than throwing — a missing address must degrade to an empty box, never take
// down the whole prefill.
// Fetch every contact on a Simpro CUSTOMER. Lifted verbatim out of
// gcSimproCustomerContacts (2026-08-06) so the quote/job prefill and the GC
// Portal share one implementation instead of drifting — the chunking below is
// load-bearing and easy to get wrong twice.
//
// Detail fetches go 5 at a time, not one 25-wide burst: Simpro rate-limits, and
// a 429'd detail returns null and is COUNTED, so a caller can say "N couldn't
// load" instead of showing a short list as if it were complete. Silent
// truncation here reads as "this GC has no other contacts" and gets trusted.
//
// Read-only. Never writes to Simpro or Firestore.
async function _simproCustomerContacts(custId) {
  if (!custId) return { contacts: [], failedCount: 0 };
  const lResp = await fetch(
    `${SIMPRO_BASE}/customers/${encodeURIComponent(custId)}/contacts/`,
    { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` } }
  );
  if (!lResp.ok) {
    functions.logger.warn("_simproCustomerContacts list non-ok", { custId, status: lResp.status });
    return { contacts: [], failedCount: 0, listFailed: true };
  }
  const list = await lResp.json();
  const ids = (Array.isArray(list) ? list : []).map((c) => c && c.ID).filter(Boolean).slice(0, 25);
  const details = [];
  for (let i = 0; i < ids.length; i += 5) {
    const batch = await Promise.all(ids.slice(i, i + 5).map(async (cid) => {
      try {
        const dResp = await fetch(
          `${SIMPRO_BASE}/customers/${encodeURIComponent(custId)}/contacts/${cid}`,
          { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` } }
        );
        return dResp.ok ? await dResp.json() : null;
      } catch (e) { return null; }
    }));
    details.push(...batch);
  }
  const failedCount = details.filter((d) => !d).length;
  const contacts = details.filter(Boolean).map((c) => {
    const name = [c.GivenName, c.FamilyName].map((x) => String(x || "").trim()).filter(Boolean).join(" ");
    return {
      // Simpro's contact ID is the STABLE key. The app stores per-job labels
      // ("Darris is running this one") keyed by it, and gcContacts itself is a
      // mirror that gets replaced on every pull — so labels keyed by NAME would
      // detach the moment a contact is renamed in Simpro, and would collide
      // outright for two people sharing a first name.
      id:    c.ID != null ? String(c.ID) : "",
      name:  name || "(unnamed)",
      role:  String(c.Position || "").trim() || (c.PrimaryJobContact ? "Primary contact" : "Contact"),
      phone: String(c.CellPhone || c.WorkPhone || c.AltPhone || "").trim(),
      email: String(c.Email || "").trim(),
      primary: c.PrimaryJobContact === true || c.PrimaryQuoteContact === true,
    };
  }).filter((c) => c.email || c.phone || c.name !== "(unnamed)");
  contacts.sort((a, b) => (Number(b.primary) - Number(a.primary)) || a.name.localeCompare(b.name));
  return { contacts, failedCount };
}

// Attach the customer's full contact list to a prefill result, and promote the
// best one into the single gcContact/phone boxes the forms already have.
//
// Koy, 2026-08-06: "i want it to pull all contacts in simpro if there is
// multiple." The quote's own CustomerContact is inlined but carries NO phone
// (live log: {GivenName, FamilyName, Email, ID}) -- every cell number lives on
// the customer's contact list, so pulling the list is the only way to get one.
//
// EXPOSURE, stated plainly: this rides the app key, which ships in the public
// bundle, so GC contact names/emails/phones become reachable by anyone who
// extracts it. gcSimproCustomerContacts stays requireAdmin for the GC Portal;
// this is a deliberate, owner-approved widening for the job/quote prefill only.
//
// A contact-list failure NEVER fails the prefill -- name, address and GC are
// still worth having on their own.
async function _attachContacts(basics, rec) {
  basics.contacts = [];
  basics.contactsFailed = 0;
  try {
    const custId = rec && rec.Customer && rec.Customer.ID;
    if (!custId) return;
    const { contacts, failedCount, listFailed } = await _simproCustomerContacts(custId);
    basics.contacts = contacts;
    basics.contactsFailed = failedCount || 0;
    basics.contactsListFailed = !!listFailed;
    // Promote a single contact into the existing gcContact/phone boxes: prefer
    // the one Simpro attached to THIS record, else the primary, else the first
    // with a phone. Only fills what the record parse left empty.
    const attachedName = basics.siteContactName;
    const pick =
      (attachedName && contacts.find((c) => c.name === attachedName)) ||
      contacts.find((c) => c.primary) ||
      contacts.find((c) => c.phone) ||
      contacts[0] || null;
    if (pick) {
      if (!basics.siteContactName)  basics.siteContactName  = pick.name;
      if (!basics.siteContactPhone) basics.siteContactPhone = pick.phone || "";
    }
  } catch (e) {
    functions.logger.warn("_attachContacts failed", { err: e && e.message });
  }
}

async function _simproSiteAddress(siteId) {
  if (!siteId) return "";
  try {
    const r = await fetch(
      `${SIMPRO_BASE}/sites/${encodeURIComponent(siteId)}`,
      { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` } }
    );
    if (!r.ok) {
      functions.logger.warn("_simproSiteAddress non-ok", { siteId, status: r.status });
      return "";
    }
    const s = await r.json();
    functions.logger.info("_simproSiteAddress raw", {
      siteId, siteKeys: s ? Object.keys(s) : null, addressSample: s && s.Address,
    });
    const a = s && s.Address;
    if (typeof a === "string") return a.trim();
    if (a && typeof a === "object") {
      return [a.Address, a.City, a.State, a.PostalCode]
        .map((x) => String(x || "").trim()).filter(Boolean).join(", ");
    }
    // Some tenants flatten these onto the site itself.
    return [s && s.Address, s && s.City, s && s.State, s && s.PostalCode]
      .map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean).join(", ");
  } catch (e) {
    functions.logger.warn("_simproSiteAddress failed", { siteId, err: e && e.message });
    return "";
  }
}

// ─── Get Simpro job basics (name / address / site contact) ───────────────────
// Reads the single-job endpoint and returns the fields the manual Add Job
// form wants to prefill: name, full street address (joined from Site.Address
// when structured), and the Site Contact's name + phone.
//
// Defensive about field shape — Simpro's SiteContact object varies (some
// tenants put phones in CellPhone / WorkPhone / Phone). On every run the
// raw Site / SiteContact / Customer objects are logged so we can verify
// the exact shape from Koy's tenant and tighten the parser if needed.
//
// Data safety: read-only. Never writes to Simpro or Firestore. Returns
// only the fields needed for prefill plus raw blobs for forward-compat.
exports.getSimproJobBasics = functions.https.onCall(async (data) => {
    requireAppKey(data);
  const { simproJobNo } = data || {};
  if (!simproJobNo) {
    throw new functions.https.HttpsError("invalid-argument", "simproJobNo required");
  }

  // /jobs/{ID} returns the full job record including SiteContact + Site.
  // The list endpoint (/jobs/?ID=...) only returns requested columns and
  // strips most of what we need.
  const resp = await fetch(
    `${SIMPRO_BASE}/jobs/${encodeURIComponent(simproJobNo)}`,
    { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` } }
  );
  if (resp.status === 404) {
    throw new functions.https.HttpsError("not-found", `No Simpro job ${simproJobNo}`);
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new functions.https.HttpsError(
      "internal",
      `Simpro error: ${resp.status} ${body.slice(0, 200)}`
    );
  }
  const job = await resp.json();

  // Parsing + raw-shape logging live in the shared helper (see above) so the
  // quote endpoint gets identical treatment. Behavior here is unchanged.

  const basics = _simproBasicsFrom(job, "getSimproJobBasics", `Simpro ${simproJobNo}`);
  if (!basics.address && basics.siteId) {
    basics.address = await _simproSiteAddress(basics.siteId);
  }
  await _attachContacts(basics, job);
  return basics;
});

// ─── Simpro cost-center STOCK: Required vs Assigned per catalog item ────────
// Koy, 2026-09-17: "bid items shows how much of what was bid right? I want it
// to show how many we've ordered as well so we can see when we are over on
// material… need them to be able to see wire especially." Simpro already
// computes exactly this on each cost center's Inventory → Allocated tab and
// exposes it at /jobs/{id}/sections/{s}/costCenters/{cc}/stock/ — verified
// 2026-09-17 against Miller (#1438): Required 5150 / Assigned 1500 on 12/2,
// 3750 / 6000 on 14/2, byte-for-byte what the Simpro screen shows. Assemblies
// are already exploded into parts. One call per cost center; parallel with a
// concurrency cap. Prices deliberately NOT returned (crew-facing panel).
// Read-only from Simpro; writes nothing.
exports.getSimproJobStock = functions
  .runWith({ timeoutSeconds: 120, memory: "256MB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    const simproJobNo = String((data && data.simproJobNo) || "").trim();
    if (!simproJobNo) throw new functions.https.HttpsError("invalid-argument", "simproJobNo required");
    const jn = encodeURIComponent(simproJobNo);
    const secRes = await simproReqWithRetry("GET", `/jobs/${jn}/sections/?columns=ID,Name&pageSize=100`);
    if (secRes.status === 404) throw new functions.https.HttpsError("not-found", `No Simpro job ${simproJobNo}`);
    if (!secRes.ok || !Array.isArray(secRes.data)) throw new functions.https.HttpsError("internal", `Simpro sections error ${secRes.status}`);
    const ccTasks = secRes.data.map(sec => async () => {
      const r = await simproReqWithRetry("GET", `/jobs/${jn}/sections/${sec.ID}/costCenters/?pageSize=100`);
      return (r.ok && Array.isArray(r.data) ? r.data : []).map(cc => ({ sectionId: sec.ID, sectionName: sec.Name || "", ccId: cc.ID, ccName: cc.Name || "" }));
    });
    const ccs = (await _pLimit(ccTasks, 4)).flat();
    const stockTasks = ccs.map(cc => async () => {
      const r = await simproReqWithRetry("GET", `/jobs/${jn}/sections/${cc.sectionId}/costCenters/${cc.ccId}/stock/?pageSize=250`, null, { maxAttempts: 3 });
      const rows = (r.ok && Array.isArray(r.data) ? r.data : []).map(x => ({
        catalogId: x.Catalog && x.Catalog.ID != null ? x.Catalog.ID : null,
        name: String((x.Catalog && x.Catalog.Name) || "").trim(),
        partNo: String((x.Catalog && x.Catalog.PartNo) || "").trim(),
        required: Number(x.Quantity && x.Quantity.Required) || 0,
        assigned: Number(x.Quantity && x.Quantity.Assigned) || 0,
        breakdown: (Array.isArray(x.AssignedBreakdown) ? x.AssignedBreakdown : []).map(b => ({ storage: String((b.Storage && b.Storage.Name) || "").trim(), qty: Number(b.Quantity) || 0, inStock: Number(b.InStock) || 0 })),
      })).filter(row => row.catalogId != null);
      return { ...cc, ok: !!r.ok, rows };
    });
    const costCenters = await _pLimit(stockTasks, 4);
    functions.logger.info("getSimproJobStock", { simproJobNo, sections: secRes.data.length, costCenters: costCenters.length, rows: costCenters.reduce((n, c) => n + c.rows.length, 0), failed: costCenters.filter(c => !c.ok).length });
    return { fetchedAt: new Date().toISOString(), costCenters };
  });

// ─── Get Simpro QUOTE basics (name / address / site contact) ─────────────────
// The Quotes tab's counterpart to getSimproJobBasics, added 2026-08-05 after
// Koy reported "I put in a job number and it says not found" on a quote.
//
// Simpro numbers quotes and jobs in SEPARATE sequences. A quote # sent to
// /jobs/{ID} either 404s (the reported symptom) or — worse — matches a totally
// unrelated real job, which would have pulled that job's name and address onto
// the quote. So quotes get their own endpoint here AND their own app field
// (`simproQuoteNo`): `simproNo` stays reserved for a real Simpro JOB number,
// which a quote only earns when it converts. That separation is the point —
// `simproNo` feeds the job financials, cost centers, crew-planner day matching
// and the Drive plans push, none of which should ever fire on a quote #.
//
// Response shape is identical to getSimproJobBasics so the client fills blanks
// through one code path.
//
// Data safety: read-only. Never writes to Simpro or Firestore.
exports.getSimproQuoteBasics = functions.https.onCall(async (data) => {
  requireAppKey(data);
  const quoteNo = String((data && data.simproQuoteNo) || "").trim();
  if (!quoteNo) {
    throw new functions.https.HttpsError("invalid-argument", "simproQuoteNo required");
  }

  const resp = await fetch(
    `${SIMPRO_BASE}/quotes/${encodeURIComponent(quoteNo)}`,
    { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` } }
  );
  if (resp.status === 404) {
    throw new functions.https.HttpsError("not-found", `No Simpro quote ${quoteNo}`);
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new functions.https.HttpsError(
      "internal",
      `Simpro error: ${resp.status} ${body.slice(0, 200)}`
    );
  }
  const quote = await resp.json();

  const basics = _simproBasicsFrom(quote, "getSimproQuoteBasics", `Simpro quote ${quoteNo}`);
  // Always needed on quotes: Simpro returns Site as {ID, Name} here, with no
  // address at all (confirmed from a live pull's logged siteKeys).
  if (!basics.address && basics.siteId) {
    basics.address = await _simproSiteAddress(basics.siteId);
  }
  await _attachContacts(basics, quote);
  return basics;
});

// ─── Find a contractor's logo from their own website ─────────────────────────
// Small builders aren't in logo databases (Clearbit's free API died Dec 2025),
// but they all have a site — and their contact emails give us the domain
// (Luke@citypointutah.com → citypointutah.com). Their own <head> is the best
// source: apple-touch-icon is almost always the real mark. Probed against Koy's
// live GCs 2026-07-28: City Point + Ivory Homes both expose one; Symphony has
// none, hence the Google favicon fallback. READ-ONLY: fetches public pages,
// writes nothing, returns CANDIDATES for the office to eyeball and pick — a
// wrong crop must never auto-apply to a contractor's portal header.
const GC_LOGO_PRIVATE_HOST = /(^|\.)(localhost|internal|local)$|^\d+\.\d+\.\d+\.\d+$/i;
exports.gcFindLogo = functions.https.onCall(async (data) => {
  await requireAdmin(data);
  const raw = String((data && data.domain) || "").trim().toLowerCase();
  // Accept an email, a bare domain, or a pasted URL.
  let domain = raw.indexOf("@") !== -1 ? raw.split("@").pop() : raw.replace(/^https?:\/\//, "").replace(/[/?#].*$/, "");
  domain = domain.replace(/^www\./, "").trim();
  if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(domain) || GC_LOGO_PRIVATE_HOST.test(domain)) {
    throw new functions.https.HttpsError("invalid-argument", "Enter a website like citypointutah.com");
  }
  const candidates = [];
  const push = (url, source) => {
    const u = String(url || "").trim();
    if (!u || u.length > 500) return;
    if (!/^https:\/\//i.test(u)) return;                 // https only — cleanLogoUrl enforces this too
    if (candidates.some((c) => c.url === u)) return;
    candidates.push({ url: u, source });
  };
  try {
    const resp = await fetch("https://" + domain, {
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 (compatible; HomesteadElectric/1.0; +https://homesteadelectric.net)" },
      signal: AbortSignal.timeout(14000),   // Ivory Homes timed out at 9s in testing
    });
    if (resp.ok) {
      const html = (await resp.text()).slice(0, 300000);   // head is all we need; cap the read
      const base = resp.url || ("https://" + domain);
      const abs = (href) => { try { return new URL(href, base).href; } catch (e) { return ""; } };
      // Attribute values are HTML-ENCODED in real markup (City Point's icon URL
      // arrives as "...&#038;ssl=1") — decode or the image link is broken.
      const deent = (v) => String(v || "").replace(/&(?:amp|#0*38|#x0*26);/gi, "&").replace(/&(?:quot|#0*34);/gi, '"').replace(/&(?:apos|#0*39);/gi, "'").replace(/&(?:#0*47|#x0*2f);/gi, "/");
      const attr = (tag, name) => { const m = tag.match(new RegExp(name + '\\s*=\\s*["\']([^"\']+)["\']', "i")); return m ? deent(m[1]) : ""; };
      const tags = html.match(/<(?:link|meta)\b[^>]*>/gi) || [];
      // apple-touch-icon first: on a small-builder site this is nearly always
      // the actual logo, already square and sized for a home screen.
      tags.forEach((t) => { if (/rel\s*=\s*["\'][^"\']*apple-touch-icon/i.test(t)) push(abs(attr(t, "href")), "apple-touch-icon"); });
      tags.forEach((t) => { if (/property\s*=\s*["\']og:image["\']/i.test(t)) push(abs(attr(t, "content")), "og:image"); });
      tags.forEach((t) => { if (/name\s*=\s*["\']msapplication-TileImage/i.test(t)) push(abs(attr(t, "content")), "tile"); });
      tags.forEach((t) => { if (/rel\s*=\s*["\'][^"\']*\bicon\b/i.test(t) && !/apple-touch/i.test(t)) push(abs(attr(t, "href")), "favicon"); });
    }
  } catch (e) {
    functions.logger.info("[gcFindLogo] site fetch failed (falling back)", { domain, message: e.message });
  }
  // Always offer the keyless Google favicon as a last resort — low-res, but it
  // is something when a site exposes nothing (verified: Symphony Homes).
  push("https://www.google.com/s2/favicons?domain=" + encodeURIComponent(domain) + "&sz=128", "google-favicon");
  return { domain, candidates: candidates.slice(0, 6) };
});

// ─── Get a GC's contacts from Simpro (for portal-link prefill) ───────────────
// job → Customer.ID → the customer's linked contacts. The list endpoint returns
// id + name only, so a per-contact detail fetch adds Email / CellPhone and the
// Primary/Job flags. ONE customer lookup per GC (all of a GC's jobs share the
// same customer). Read-only — never writes to Simpro or Firestore. Returns
// app-shaped contacts, primary/job contacts first, for the office to review +
// edit before creating the portal link. Endpoints confirmed via probe 2026-07-22.
exports.gcSimproCustomerContacts = functions.https.onCall(async (data) => {
  // requireAdmin, NOT requireAppKey (review finding): this returns customer PII
  // (names/emails/cells) keyed by small enumerable job numbers, and the app key
  // ships in the public bundle. Same live-PIN gate as every gc* office callable.
  await requireAdmin(data);
  const simproJobNo = String((data && data.simproJobNo) || "").trim();
  if (!simproJobNo) throw new functions.https.HttpsError("invalid-argument", "simproJobNo required");
  const jResp = await fetch(`${SIMPRO_BASE}/jobs/${encodeURIComponent(simproJobNo)}`, { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` } });
  if (!jResp.ok) throw new functions.https.HttpsError("internal", `Simpro job error ${jResp.status}`);
  const job = await jResp.json();
  const cust = job.Customer || {};
  const customerName = cust.CompanyName || [cust.GivenName, cust.FamilyName].map((x) => String(x || "").trim()).filter(Boolean).join(" ") || "";
  const custId = cust.ID;
  if (!custId) return { customerName, contacts: [], failedCount: 0 };
  const lResp = await fetch(`${SIMPRO_BASE}/customers/${encodeURIComponent(custId)}/contacts/`, { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` } });
  // A failed LIST is an error the office must see — an empty-success here would
  // read as "this GC has no contacts" and get silently trusted.
  if (!lResp.ok) throw new functions.https.HttpsError("internal", `Simpro contacts error ${lResp.status}`);
  const list = await lResp.json();
  const ids = (Array.isArray(list) ? list : []).map((c) => c && c.ID).filter(Boolean).slice(0, 25);
  // Detail fetches in chunks of 5 (not one 25-wide burst) — Simpro rate limits;
  // a 429'd detail returns null and is COUNTED so the client can say "N couldn't
  // load" instead of toasting success over silently missing contacts.
  const details = [];
  for (let i = 0; i < ids.length; i += 5) {
    const batch = await Promise.all(ids.slice(i, i + 5).map(async (cid) => {
      try {
        const dResp = await fetch(`${SIMPRO_BASE}/customers/${encodeURIComponent(custId)}/contacts/${cid}`, { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` } });
        return dResp.ok ? await dResp.json() : null;
      } catch (e) { return null; }
    }));
    details.push(...batch);
  }
  const failedCount = details.filter((d) => !d).length;
  const contacts = details.filter(Boolean).map((c) => {
    const name = [c.GivenName, c.FamilyName].map((x) => String(x || "").trim()).filter(Boolean).join(" ");
    return {
      name: name || "(unnamed)",
      role: String(c.Position || "").trim() || (c.PrimaryJobContact ? "Primary contact" : "Contact"),
      phone: String(c.CellPhone || c.WorkPhone || c.AltPhone || "").trim(),
      emailAddr: String(c.Email || "").trim(),
      primary: c.PrimaryJobContact === true || c.PrimaryQuoteContact === true,
      jobContact: c.JobContact === true,
    };
  }).filter((c) => c.emailAddr || c.phone || c.name !== "(unnamed)");
  contacts.sort((a, b) => (Number(b.primary) - Number(a.primary)) || (Number(b.jobContact) - Number(a.jobContact)));
  return { customerName, customerId: custId, failedCount, contacts };
});

// ─── PROBE: Get Simpro quote status (discovery for CO auto-approval) ───────────
// Read-only. Given a project quote # (as typed onto a CO in the app), fetch the
// matching Simpro quote and return its raw status/stage shape. Purpose: this
// tenant's exact field names + status values aren't known from outside Simpro,
// and firestore/simpro are unreachable from the dev sandbox — so we log + return
// the raw object, run it once on a real quote #, and use the result to wire the
// hourly auto-approval mapping with zero guessing.
//
// NEVER writes to Simpro. NEVER writes to Firestore. Pure GET.
//
// Tries the direct record first (/quotes/{ID}); if that 404s, walks the quote
// list a few pages looking for a matching ID/number so we learn the list shape
// too. Returns whatever it finds (raw) — the caller (Koy, from the console)
// reports it back so the mapping can be locked down.
exports.getSimproQuoteStatus = functions
  .runWith({ timeoutSeconds: 120, memory: "256MB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    const quoteNo = String((data && data.quoteNo) || "").trim();
    if (!quoteNo) {
      throw new functions.https.HttpsError("invalid-argument", "quoteNo required");
    }

    // 1. Direct record fetch — the common case if the # is the Simpro quote ID.
    const direct = await simproReqWithRetry(
      "GET",
      `/quotes/${encodeURIComponent(quoteNo)}`
    );

    if (direct.ok && direct.data && typeof direct.data === "object") {
      const q = direct.data;
      functions.logger.info("getSimproQuoteStatus direct hit", {
        quoteNo,
        topKeys: Object.keys(q),
        Stage: q.Stage,
        Status: q.Status,
        StatusName: q.Status && q.Status.Name,
      });
      return {
        matchedBy: "id",
        quoteNo,
        Stage: q.Stage ?? null,
        Status: q.Status ?? null,
        Name: q.Name ?? null,
        Total: q.Total ?? null,
        // Full raw object so we see every field this tenant returns.
        _raw: q,
      };
    }

    // 2. Fallback — list a few pages and look for a match by ID or any
    //    field that equals the typed quote #. Also surfaces the list shape.
    const found = [];
    let listShape = null;
    for (let page = 1; page <= 5; page++) {
      const r = await simproReqWithRetry(
        "GET",
        `/quotes/?pageSize=250&page=${page}&columns=ID,Name,Stage,Status,Total,DateIssued`
      );
      if (!r.ok || !Array.isArray(r.data) || r.data.length === 0) break;
      if (!listShape && r.data[0]) listShape = Object.keys(r.data[0]);
      for (const q of r.data) {
        const idStr = String(q.ID ?? "").trim();
        if (idStr === quoteNo) found.push(q);
      }
      if (found.length) break;
      if (r.data.length < 250) break;
    }

    functions.logger.info("getSimproQuoteStatus fallback", {
      quoteNo,
      directStatus: direct.status,
      listShape,
      foundCount: found.length,
      found,
    });

    return {
      matchedBy: found.length ? "list" : "none",
      quoteNo,
      directStatus: direct.status,
      directBody:
        typeof direct.data === "string" ? direct.data.slice(0, 300) : null,
      listShape,
      matches: found,
    };
  });

// ─── Get Simpro Job Profit/Loss feed (Scoreboard source) ──────────────────────
// Pulls every Simpro job that's been touched in the requested year-to-date
// window. Returns the full P/L picture for each + the technician field so the
// Scoreboard can attribute by foreman without needing the job to exist in our
// Firestore yet. This is what powers Koy's "scoreboard back to before the app
// was built" use case.
//
// Filters to jobs in the window using DateModified >= dateFrom (or the full
// year-to-date if no range supplied). Walks pages until empty.
//
// Returns the full reduced field set per job so the client can decide what to
// surface; raw Total + Totals blobs are also returned for forward-compat.
exports.getSimproProfitLossYTD = functions
  .runWith({ timeoutSeconds: 540, memory: "1GB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    const { dateFrom, dateTo } = data || {};
    const fromYMD = dateFrom || `${new Date().getFullYear()}-01-01`;
    const toYMD   = dateTo   || (() => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
    })();

    // STRATEGY (after several rounds of figuring out what works on this
    // tenant): bulk /jobs/?columns=... is brittle — adding an unrecognized
    // column collapses the whole response to 0. Instead:
    //   1) bulk fetch IDs only via display=basic
    //   2) per-ID fetch /jobs/{ID}?display=detailed in parallel — each
    //      returns the FULL job record (Totals, dates, attribution)
    //   3) filter to the date window + reduce
    // Per-ID fetches with concurrency 20 finish ~1300 jobs in well under
    // the 540s timeout. Rate-limit (429) gets a single backoff retry.

    // ── Step 1: bulk-fetch IDs ────────────────────────────────────────────
    const ids = [];
    let page = 1;
    const MAX_PAGES = 80;
    let pageStatuses = [];
    while (page <= MAX_PAGES) {
      const url = `${SIMPRO_BASE}/jobs/?pageSize=250&page=${page}&display=basic`;
      const resp = await fetch(url, { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` } });
      pageStatuses.push({ page, status: resp.status });
      if (!resp.ok) {
        functions.logger.warn("getSimproProfitLossYTD bulk page failed", { page, status: resp.status });
        break;
      }
      const batch = await resp.json();
      if (!Array.isArray(batch) || batch.length === 0) break;
      batch.forEach(j => { if (j && j.ID != null) ids.push(j.ID); });
      if (batch.length < 250) break;
      page++;
    }

    // ── Step 2: read cache, only fetch missing/stale ──────────────────────
    // Cache lives at settings/scoreboardSimproPL keyed by Simpro ID. Each
    // entry stores the reduced field set + fetchedAt. On every call we read
    // the doc, decide which IDs need a refresh (missing or older than the
    // STALE_MS window), and ONLY hit Simpro for those. First call is slow
    // and seeds the cache; every call after returns mostly from cache and
    // just tops up new/stale jobs.
    const STALE_MS = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const cacheRef = db.collection("settings").doc("scoreboardSimproPL");
    const cacheSnap = await cacheRef.get();
    const cache = cacheSnap.exists ? (cacheSnap.data() || {}) : {};

    const idsToFetch = ids.filter(id => {
      const cached = cache[String(id)];
      if (!cached || !cached.fetchedAt) return true;
      const age = now - new Date(cached.fetchedAt).getTime();
      return age > STALE_MS || isNaN(age);
    });
    functions.logger.info("getSimproProfitLossYTD cache plan", {
      totalIds: ids.length, cached: ids.length - idsToFetch.length, toFetch: idsToFetch.length,
    });

    // ── Step 3: detailed fetch only the IDs that need it ─────────────────
    const fresh = new Array(idsToFetch.length);
    let okCount = 0, errCount = 0;
    const CONCURRENCY = 15; // gentler than 20 — fewer 429s, more reliable
    let cursor = 0;
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const fetchOne = async (idx) => {
      const id = idsToFetch[idx];
      const url = `${SIMPRO_BASE}/jobs/${encodeURIComponent(id)}?display=detailed`;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const resp = await fetch(url, { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` } });
          if (resp.status === 429) {
            // Exponential backoff on rate-limit: 500ms, 1.5s, 3s
            await sleep(500 * (attempt + 1) * (attempt + 1));
            continue;
          }
          if (!resp.ok) { errCount++; return; }
          fresh[idx] = await resp.json();
          okCount++;
          return;
        } catch (e) {
          if (attempt === 3) { errCount++; return; }
          await sleep(300 * (attempt + 1));
        }
      }
    };
    const worker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= idsToFetch.length) return;
        await fetchOne(idx);
      }
    };
    await Promise.all(Array.from({length: CONCURRENCY}, worker));
    functions.logger.info("getSimproProfitLossYTD fetched", {
      attempted: idsToFetch.length, ok: okCount, err: errCount,
      pages: pageStatuses,
      sampleKeys: fresh[0] ? Object.keys(fresh[0]).slice(0, 30) : [],
    });

    // Per-job reducer — same shape getSimproJobFinancials returns so the
    // Scoreboard can reuse the existing aggregation code paths. Plus a few
    // attribution fields (technician, projectManager) that the Scoreboard
    // needs to assign rows to a foreman without an app job doc.
    const _aeNum = (o) => o == null ? null
                       : typeof o === "number" ? o
                       : (o.Estimate ?? o.Actual ?? null);
    const reduce = (job) => {
      const t = job.Totals || {};
      const top = job.Total || {};
      const actual = t.NettMargin?.Actual ?? null;
      const estimate = t.NettMargin?.Estimate ?? null;
      const hasRealActual = actual !== null && actual !== 100;
      const pickAE = (obj) => {
        if (obj == null) return null;
        if (typeof obj === "number") return obj;
        return hasRealActual ? (obj.Actual ?? obj.Estimate ?? null) : (obj.Estimate ?? obj.Actual ?? null);
      };
      const matCost = _aeNum(t.MaterialsCost);
      const resCost = _aeNum(t.ResourcesCost);
      const matMk   = _aeNum(t.MaterialsMarkup);
      const resMk   = _aeNum(t.ResourcesMarkup);
      const haveAnyComponent = matCost != null || resCost != null || matMk != null || resMk != null;
      const derivedSubTotal = haveAnyComponent
        ? ((matCost||0) + (resCost||0) + (matMk||0) + (resMk||0))
        : null;
      const totalIncTax = top.IncTax ?? t.IncTax ?? derivedSubTotal;
      const totalExTax  = top.ExTax  ?? t.ExTax  ?? derivedSubTotal;

      // Technician + project-manager attribution. Simpro returns these as
      // {ID, Name} objects when populated. Capture name + first-name (the form
      // the Scoreboard's foreman list uses). Fallback chain: technician →
      // projectManager → salesperson.
      const _name = (o) => (o && typeof o === "object" && o.Name) ? String(o.Name).trim() : "";
      const techName = _name(job.Technician);
      const pmName   = _name(job.ProjectManager);
      const spName   = _name(job.Salesperson);
      const attribution = techName || pmName || spName || "";
      const attributionFirst = attribution ? attribution.split(/\s+/)[0] : "";

      return {
        simproId: job.ID,
        name: job.Name || "",
        description: job.Description || "",
        status: job.Status?.Name || job.Status || "",
        stage: job.Stage || "",
        dateIssued:   job.DateIssued || null,
        dateModified: job.DateModified || null,
        dateApproved: job.DateApproved || null,
        customer: _name(job.Customer),
        site:     _name(job.Site),
        technician: techName,
        projectManager: pmName,
        salesperson: spName,
        attribution,
        attributionFirst,
        // Financials (mirror getSimproJobFinancials)
        margin: hasRealActual ? actual : estimate,
        isEstimate: !hasRealActual,
        total:    totalIncTax,
        subTotal: totalExTax,
        netPL: (() => {
          const direct = pickAE(t.NettPL);
          if (direct != null) return direct;
          const m = pickAE(t.MaterialsMarkup);
          const r = pickAE(t.ResourcesMarkup);
          if (m == null && r == null) return null;
          return (m||0) + (r||0);
        })(),
        netPLActual:   t.NettPL?.Actual   ?? null,
        netPLEstimate: t.NettPL?.Estimate ?? null,
        grossPL:     pickAE(t.GrossPL),
        grossMargin: pickAE(t.GrossMargin),
        materialsCost:   pickAE(t.MaterialsCost),
        resourcesCost:   pickAE(t.ResourcesCost),
        materialsMarkup: pickAE(t.MaterialsMarkup),
        resourcesMarkup: pickAE(t.ResourcesMarkup),
        overhead:        pickAE(t.OverHead) ?? pickAE(t.Overhead),
        invoicedValue:   pickAE(t.Invoiced) ?? pickAE(t.InvoicedValue),
      };
    };

    // ── Step 4: reduce fresh fetches + merge into cache ──────────────────
    // Each fresh job is reduced to its compact field set and stamped with
    // fetchedAt. Older entries that are still in the cache stay as-is.
    const cacheUpdates = {};
    fresh.forEach((job, idx) => {
      if (!job) return;
      const id = String(idsToFetch[idx]);
      const reduced = reduce(job);
      cacheUpdates[id] = { ...reduced, fetchedAt: new Date().toISOString() };
    });
    if (Object.keys(cacheUpdates).length > 0) {
      try {
        await cacheRef.set(cacheUpdates, { merge: true });
      } catch (e) {
        functions.logger.warn("getSimproProfitLossYTD cache write failed", { error: e.message });
      }
    }

    // ── Step 5: assemble final list — cache + fresh, filter to window ────
    // Walk every ID we know about. Prefer fresh-this-run over cached. Filter
    // by the requested date window (cached entries already have dateModified
    // since the reducer captured it; we don't need to re-parse Simpro raw).
    const merged = ids.map(id => {
      const k = String(id);
      return cacheUpdates[k] || cache[k] || null;
    }).filter(Boolean);

    const _ymdOf = (entry) => {
      const raw = entry?.dateModified || entry?.dateApproved || entry?.dateIssued || null;
      if (!raw) return null;
      return String(raw).slice(0, 10);
    };
    const filtered = merged.filter(entry => {
      const ymd = _ymdOf(entry);
      if (!ymd) return true;
      return ymd >= fromYMD && ymd <= toYMD;
    });

    return {
      dateFrom: fromYMD,
      dateTo: toYMD,
      totalSimproIds: ids.length,
      cachedFromBefore: ids.length - idsToFetch.length,
      freshThisRun: okCount,
      freshFailed: errCount,
      mergedCount: merged.length,
      jobCount: filtered.length,
      // First raw row from THIS run (debug) — null on subsequent calls
      // when nothing was fetched fresh; that's fine.
      _sampleRaw: fresh[0] || null,
      jobs: filtered,
    };
  });

// ─── Get Simpro Job Cost Centers ──────────────────────────────────────────────
// Returns the flat list of cost centers + the items inside each cost center
// (catalogs, one-offs, prebuilds) so the "Is this in the bid?" search can
// match against actual bid item names, not just cost-center headings.
// Concurrency-limited so we don't hammer Simpro's rate limit.
async function _pLimit(tasks, limit) {
  const results = new Array(tasks.length);
  let i = 0;
  async function worker() {
    while (true) {
      const idx = i++;
      if (idx >= tasks.length) return;
      try { results[idx] = await tasks[idx](); }
      catch (e) { results[idx] = { __error: e.message || String(e) }; }
    }
  }
  const n = Math.min(limit, tasks.length);
  await Promise.all(Array.from({length:n}, worker));
  return results;
}

exports.getSimproJobCostCenters = functions
  .runWith({ timeoutSeconds: 300, memory: "512MB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    const { simproJobNo } = data || {};
    if (!simproJobNo) throw new functions.https.HttpsError("invalid-argument", "simproJobNo required");

    // 1. Pull sections for the job.
    const sectionsRes = await simproReqWithRetry(
      "GET",
      `/jobs/${encodeURIComponent(simproJobNo)}/sections/?columns=ID,Name&pageSize=100`
    );
    if (!sectionsRes.ok) {
      const body = typeof sectionsRes.data === "string" ? sectionsRes.data : JSON.stringify(sectionsRes.data);
      throw new functions.https.HttpsError("internal", `Simpro sections error: ${sectionsRes.status} ${body.slice(0, 200)}`);
    }
    const sections = Array.isArray(sectionsRes.data) ? sectionsRes.data : [];

    // 2. Fetch cost centers for every section in parallel.
    //    No `columns=` param — Simpro rejects some column names silently on
    //    this endpoint (returns an empty array). Pulling all fields and
    //    trimming here is the safer path.
    let loggedFirst = false;
    const ccResults = await Promise.all(
      sections.map(async (s) => {
        const r = await simproReqWithRetry(
          "GET",
          `/jobs/${encodeURIComponent(simproJobNo)}/sections/${s.ID}/costCenters/?pageSize=250`
        );
        if (!r.ok) {
          functions.logger.warn("getSimproJobCostCenters: section fetch failed", {
            sectionId: s.ID, status: r.status, body: typeof r.data === "string" ? r.data.slice(0,200) : r.data,
          });
          return { sectionId: s.ID, sectionName: s.Name, costCenters: [], error: `${r.status}` };
        }
        const rows = Array.isArray(r.data) ? r.data : [];
        if (!loggedFirst && rows.length) {
          loggedFirst = true;
          functions.logger.info("getSimproJobCostCenters: sample cost center shape", { sample: rows[0] });
        }
        const costCenters = rows.map(cc => {
          // Simpro shapes we've seen across tenants: Total can be {ExTax,IncTax},
          // or flat ExTax/IncTax numbers. Be defensive.
          const totalExTax =
            cc?.Total?.ExTax ??
            cc?.Totals?.ExTax ??
            cc?.ExTax ??
            null;
          const totalIncTax =
            cc?.Total?.IncTax ??
            cc?.Totals?.IncTax ??
            cc?.IncTax ??
            null;
          return {
            id: cc.ID ?? cc.Id ?? cc.id ?? null,
            name: cc.Name ?? cc.name ?? "",
            totalExTax,
            totalIncTax,
            claimedPct:  cc.ClaimedUpTo ?? cc.Claimed ?? null,
            setupHours:  cc?.Setup?.Hours ?? cc?.Hours ?? null,
          };
        });
        return { sectionId: s.ID, sectionName: s.Name || "", costCenters };
      })
    );

    const flat = [];
    for (const sec of ccResults) {
      for (const cc of sec.costCenters) {
        flat.push({
          sectionId: sec.sectionId,
          sectionName: sec.sectionName,
          ...cc,
        });
      }
    }

    // 3. For every cost center, pull the items inside (catalogs, one-offs,
    //    prebuilds). These are what field folks actually search — "island
    //    pendant", "4s box", "can light", etc. are item names, not cost
    //    center names.
    // Simpro's list endpoints return a minimal default column set — notably
    // WITHOUT Quantity, which is what we actually want for bid items. We
    // explicitly request a narrow, universally-supported set. If the column
    // list is rejected (Simpro silently returns []), we fall back to the
    // default (no columns param) so items still render — quantity will be
    // null for that kind, but the names + totals still show.
    const ITEM_KINDS = [
      { key: "catalog",  path: "catalogs",  columns: "ID,Name,Quantity,Total" },
      { key: "oneOff",   path: "oneOffs",   columns: "ID,Name,Quantity,Total" },
      { key: "prebuild", path: "prebuilds", columns: "ID,Name,Quantity,Total" },
    ];

    // Log one sample per kind so we can see the true shape in Cloud Function logs.
    const sampleLogged = { catalog: false, oneOff: false, prebuild: false };
    // Also stash the first raw item of each kind so the client console can
    // print it — easier than digging through Cloud Function logs.
    const debugSamples = { catalog: null, oneOff: null, prebuild: null };
    // Per-kind fetch stats so we can tell rate-limit failures from empty CCs.
    const debugStats = {
      catalog:  { attempts: 0, ok: 0, emptyWithCols: 0, fellBackToDefault: 0, defaultAlsoEmpty: 0, withItems: 0, totalItems: 0, statusBreakdown: {} },
      oneOff:   { attempts: 0, ok: 0, emptyWithCols: 0, fellBackToDefault: 0, defaultAlsoEmpty: 0, withItems: 0, totalItems: 0, statusBreakdown: {} },
      prebuild: { attempts: 0, ok: 0, emptyWithCols: 0, fellBackToDefault: 0, defaultAlsoEmpty: 0, withItems: 0, totalItems: 0, statusBreakdown: {} },
    };
    // First failing URL + body per kind, so we can see what Simpro is rejecting.
    const firstFailure = { catalog: null, oneOff: null, prebuild: null };
    const tasks = [];
    flat.forEach(cc => {
      ITEM_KINDS.forEach(kind => {
        tasks.push(async () => {
          const stats = debugStats[kind.key];
          stats.attempts++;
          const baseUrl =
            `/jobs/${encodeURIComponent(simproJobNo)}/sections/${cc.sectionId}` +
            `/costCenters/${cc.id}/${kind.path}/?pageSize=250`;
          const colsParam = kind.columns ? `&columns=${encodeURIComponent(kind.columns)}` : "";
          let r = await simproReqWithRetry("GET", baseUrl + colsParam);
          stats.statusBreakdown[r.status] = (stats.statusBreakdown[r.status] || 0) + 1;
          // Simpro rejects invalid column names in two ways:
          //   - 422 "Invalid columns found" with the offending names in body
          //   - 200 OK with an empty array (on some endpoints)
          // In either case, retry without any columns param so items at least
          // render with the default column set. Quantity will be null on the
          // fallback path — we can surface it per-item with a detail fetch
          // once the list layer is proven to work.
          const columnsRejected =
            colsParam && (
              r.status === 422 ||
              (r.ok && Array.isArray(r.data) && r.data.length === 0)
            );
          if (columnsRejected) {
            if (r.ok) stats.emptyWithCols++;
            const r2 = await simproReqWithRetry("GET", baseUrl);
            stats.statusBreakdown[`fb-${r2.status}`] = (stats.statusBreakdown[`fb-${r2.status}`] || 0) + 1;
            if (r2.ok && Array.isArray(r2.data) && r2.data.length > 0) {
              stats.fellBackToDefault++;
              functions.logger.info("getSimproJobCostCenters: columns rejected, using defaults", {
                kind: kind.key, sectionId: cc.sectionId, costCenterId: cc.id, originalStatus: r.status,
              });
              r = r2;
            } else if (r2.ok) {
              stats.defaultAlsoEmpty++;
              r = r2; // treat as success-with-empty so we don't count it as failed below
            }
          }
          if (!r.ok) {
            if (!firstFailure[kind.key]) {
              firstFailure[kind.key] = {
                url: baseUrl + colsParam,
                status: r.status,
                body: typeof r.data === "string" ? r.data.slice(0, 400) :
                      (r.data ? JSON.stringify(r.data).slice(0, 400) : null),
              };
            }
            functions.logger.warn("getSimproJobCostCenters: item fetch failed", {
              kind: kind.key, sectionId: cc.sectionId, costCenterId: cc.id, status: r.status,
              url: baseUrl + colsParam,
              body: typeof r.data === "string" ? r.data.slice(0, 200) :
                    (r.data ? JSON.stringify(r.data).slice(0, 200) : null),
            });
            return { cc, kind: kind.key, items: [] };
          }
          stats.ok++;
          const rows = Array.isArray(r.data) ? r.data : [];
          if (rows.length > 0) { stats.withItems++; stats.totalItems += rows.length; }
          if (!sampleLogged[kind.key] && rows.length) {
            sampleLogged[kind.key] = true;
            debugSamples[kind.key] = rows[0];
            functions.logger.info("getSimproJobCostCenters: sample item shape", {
              kind: kind.key,
              keys: Object.keys(rows[0] || {}),
              sample: rows[0],
            });
          }
          const items = rows.map(it => {
            // Item names live in different fields across Simpro item types:
            //   - catalog items:  it.Catalog.Name or it.Name
            //   - one-offs:       it.Name
            //   - prebuilds:      it.Prebuild.Name or it.Name
            const name =
              it?.Catalog?.Name ??
              it?.Prebuild?.Name ??
              it?.Name ??
              it?.Description ??
              "(unnamed)";
            // Quantity — Simpro exposes this under many shapes depending on
            // tenant + item type. Be exhaustive so field folks can always
            // see "how many of this thing was bid".
            const qty =
              (typeof it?.Quantity === "number" ? it.Quantity : null) ??
              it?.Quantity?.Value ??
              it?.Quantity?.Billable ??
              it?.Quantity?.Invoiced ??
              it?.Quantity?.Complete ??
              it?.Qty ??
              it?.QuantityOrdered ??
              it?.BillableQuantity ??
              it?.ItemQuantity ??
              null;
            const totalExTax =
              it?.Total?.ExTax ??
              it?.Totals?.ExTax ??
              it?.ExTax ??
              null;
            const unitPrice =
              it?.Price ??
              it?.UnitPrice ??
              it?.Cost ??
              null;
            // Master catalog/prebuild ID — the key Simpro order requests use
            // to reference catalog items. Needed for matching ordered qty
            // back to bid items later.
            const catalogId =
              it?.Catalog?.ID ??
              it?.Prebuild?.ID ??
              it?.OneOff?.ID ??
              null;
            // Bid-origin signal. Simpro adds post-bid purchases (PO line
            // items, tax lines, misc additions) to the job's cost center as
            // oneOff lines with zero estimated cost/price. True bid items
            // come in with an EstimatedCost or BasePrice > 0 from the quote.
            const estimatedCost =
              it?.EstimatedCost ??
              it?.Catalog?.EstimatedCost ??
              it?.Prebuild?.EstimatedCost ??
              0;
            const basePrice =
              it?.BasePrice ??
              it?.Catalog?.BasePrice ??
              it?.Prebuild?.BasePrice ??
              0;
            return {
              kind: kind.key,
              id: it?.ID ?? it?.Id ?? it?.id ?? null,
              catalogId,
              name,
              qty,
              unitPrice,
              totalExTax,
              estimatedCost,
              basePrice,
            };
          });
          return { cc, kind: kind.key, items };
        });
      });
    });

    // Concurrency 3 for item fetches — Simpro's public API rate-limits at
    // ~60 req/min per token and bulk fetches trip 429s easily. The retry
    // wrapper handles transient spikes; the low concurrency keeps us under
    // the sustained limit.
    const itemResults = await _pLimit(tasks, 3);

    // Attach items back to each cost center.
    const ccById = new Map(flat.map(cc => [`${cc.sectionId}-${cc.id}`, cc]));
    flat.forEach(cc => { cc.items = []; });
    itemResults.forEach(res => {
      if (!res || res.__error) return;
      const key = `${res.cc.sectionId}-${res.cc.id}`;
      const target = ccById.get(key);
      if (target) target.items.push(...res.items);
    });

    return {
      sections: ccResults.map(s => ({ id: s.sectionId, name: s.sectionName })),
      costCenters: flat,
      fetchedAt: new Date().toISOString(),
      _debugFirstItems: debugSamples, // temporary — remove once qty mapping is confirmed
      _debugFetchStats: debugStats,   // temporary — diagnose empty-item cases
      _debugFirstFailure: firstFailure, // temporary — first failing URL per kind
    };
  });

// ─── Get Simpro Item Details (for lazy qty loading) ───────────────────────────
// Simpro's cost-center item LIST endpoints don't return Quantity in the default
// response. To get qty, we have to hit each item's detail endpoint. This
// callable takes a batch of items and returns qty for each — called lazily
// from the client when a cost center is expanded, so we never fetch more qty
// than the user actually looks at.
exports.getSimproItemDetails = functions
  .runWith({ timeoutSeconds: 180, memory: "256MB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    const { simproJobNo, items } = data || {};
    if (!simproJobNo) throw new functions.https.HttpsError("invalid-argument", "simproJobNo required");
    if (!Array.isArray(items) || items.length === 0) return { items: [] };

    const KIND_TO_PATH = { catalog: "catalogs", oneOff: "oneOffs", prebuild: "prebuilds" };

    // Diagnostic: capture the first raw detail response per kind so the
    // client can see what shape Simpro is actually returning for Quantity.
    const _debugRawByKind = { catalog: null, oneOff: null, prebuild: null };

    const tasks = items.map(it => async () => {
      const path = KIND_TO_PATH[it.kind];
      if (!path || !it.sectionId || !it.ccId || !it.itemId) {
        return { ...it, qty: null, error: "bad-input" };
      }
      const r = await simproReqWithRetry(
        "GET",
        `/jobs/${encodeURIComponent(simproJobNo)}/sections/${it.sectionId}` +
        `/costCenters/${it.ccId}/${path}/${it.itemId}`
      );
      if (!r.ok) {
        functions.logger.warn("getSimproItemDetails: detail fetch failed", {
          kind: it.kind, sectionId: it.sectionId, ccId: it.ccId, itemId: it.itemId, status: r.status,
        });
        return { ...it, qty: null, error: `${r.status}` };
      }
      const raw = r.data || {};

      // First successful response per kind → snapshot for diagnostics.
      if (_debugRawByKind[it.kind] == null) {
        try {
          _debugRawByKind[it.kind] = {
            topKeys: Object.keys(raw),
            sample: raw, // full body so we can inspect shape
          };
        } catch (_e) { /* ignore */ }
      }

      // Exhaustive qty extraction — Simpro v1 puts the qty in different
      // spots depending on tenant version and item type. Known locations:
      //   - top-level Quantity (some tenants, esp. oneOffs)
      //   - Totals.Quantity (common on v1 job catalog link records)
      //   - Claimed.ToDate.Quantity (progress-billing tenants)
      //   - nested Catalog/Prebuild/OneOff.Quantity (rare but seen)
      //   - Basic.Quantity (older schema)
      const pickNum = (v) => (typeof v === "number" && !isNaN(v) ? v : null);
      const qty =
        pickNum(raw?.Quantity) ??
        pickNum(raw?.Quantity?.Value) ??
        pickNum(raw?.Quantity?.Billable) ??
        pickNum(raw?.Quantity?.Invoiced) ??
        pickNum(raw?.Quantity?.Complete) ??
        pickNum(raw?.Totals?.Quantity) ??
        pickNum(raw?.Totals?.Qty) ??
        pickNum(raw?.Totals?.Count) ??
        pickNum(raw?.Total?.Quantity) ??
        pickNum(raw?.Total?.Qty) ??
        pickNum(raw?.Claimed?.Quantity) ??
        pickNum(raw?.Claimed?.ToDate?.Quantity) ??
        pickNum(raw?.Claimed?.Remaining?.Quantity) ??
        pickNum(raw?.Catalog?.Quantity) ??
        pickNum(raw?.Prebuild?.Quantity) ??
        pickNum(raw?.OneOff?.Quantity) ??
        pickNum(raw?.Basic?.Quantity) ??
        pickNum(raw?.Qty) ??
        pickNum(raw?.QuantityOrdered) ??
        pickNum(raw?.BillableQuantity) ??
        pickNum(raw?.ItemQuantity) ??
        null;
      return { ...it, qty };
    });

    // Concurrency 3 keeps us under Simpro's ~60 req/min per-token sustained
    // limit even if the user expands several cost centers at once.
    const results = await _pLimit(tasks, 3);
    return { items: results, _debugRawByKind };
  });

// ─── Get Simpro Job Ordered Quantities ────────────────────────────────────────
// Fetches order requests (POs) for a job, aggregates ordered qty per catalog
// ID. Field team uses this to see "× 8 bid / × 5 ordered" per item — tells
// them at a glance if anything still needs to be ordered. Drafts are excluded
// (we only want counts for orders actually sent to vendors).
exports.getSimproJobOrderedQty = functions
  .runWith({ timeoutSeconds: 120, memory: "256MB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    const { simproJobNo } = data || {};
    if (!simproJobNo) {
      throw new functions.https.HttpsError("invalid-argument", "simproJobNo required");
    }

    // 1. List vendor orders (Simpro's v1 name for purchase orders). Simpro's
    //    tenants are inconsistent about endpoint naming and filter syntax, so
    //    we try every variant we've seen in the wild — first non-empty wins,
    //    empty-but-200 kept as fallback so we don't blow up on a job with no
    //    POs yet. Query-param forms tried: dot (`Job.ID`), camel (`JobID`),
    //    and bracket (`Job[ID]`). Resource names tried: vendorOrders,
    //    vendorOrderRequests, purchaseOrders, orders. Plus job-scoped paths.
    const jn = encodeURIComponent(simproJobNo);
    const bracketJob = encodeURIComponent("Job[ID]");
    const candidateListUrls = [
      // Global list + filter by job, in each resource name + filter style.
      `/vendorOrders/?Job.ID=${jn}&pageSize=250`,
      `/vendorOrders/?JobID=${jn}&pageSize=250`,
      `/vendorOrders/?${bracketJob}=${jn}&pageSize=250`,
      `/vendorOrderRequests/?Job.ID=${jn}&pageSize=250`,
      `/vendorOrderRequests/?JobID=${jn}&pageSize=250`,
      `/vendorOrderRequests/?${bracketJob}=${jn}&pageSize=250`,
      `/purchaseOrders/?Job.ID=${jn}&pageSize=250`,
      `/purchaseOrders/?JobID=${jn}&pageSize=250`,
      `/purchaseOrders/?${bracketJob}=${jn}&pageSize=250`,
      `/orders/?Job.ID=${jn}&pageSize=250`,
      // Job-scoped subresources — try each plausible name.
      `/jobs/${jn}/vendorOrders/?pageSize=250`,
      `/jobs/${jn}/vendorOrderRequests/?pageSize=250`,
      `/jobs/${jn}/purchaseOrders/?pageSize=250`,
      `/jobs/${jn}/orders/?pageSize=250`,
    ];
    // Fire all candidates in parallel with concurrency cap. Sequential was
    // blowing the 60s callable client timeout (14 round-trips × Simpro latency
    // = deadline-exceeded). Parallel caps total wall time to roughly the
    // slowest single request. _pLimit keeps us under Simpro's per-token
    // rate limit (~60 req/min sustained).
    const listTasks = candidateListUrls.map(candidate => async () => {
      const r = await simproReqWithRetry("GET", candidate, null, { maxAttempts: 2 });
      return {
        url: candidate,
        status: r.status,
        ok: r.ok,
        data: r.ok && Array.isArray(r.data) ? r.data : null,
        count: Array.isArray(r.data) ? r.data.length : null,
      };
    });
    const listResults = await _pLimit(listTasks, 6);
    const _debugListAttempts = listResults.map(({ url, status, count }) => ({ url, status, count }));

    // Prefer the first candidate (in the priority order above) that returned
    // a non-empty array; fall back to first empty-but-200 so an empty-job case
    // still returns cleanly instead of erroring.
    let workingListUrl = null;
    let orders = [];
    for (const res of listResults) {
      if (res.ok && Array.isArray(res.data) && res.data.length > 0) {
        workingListUrl = res.url;
        orders = res.data;
        break;
      }
    }
    if (!workingListUrl) {
      const emptyOk = listResults.find(r => r.ok && Array.isArray(r.data));
      if (emptyOk) {
        workingListUrl = emptyOk.url;
        orders = [];
      }
    }
    if (!workingListUrl) {
      functions.logger.warn("getSimproJobOrderedQty: all order list fetches failed", {
        simproJobNo, attempts: _debugListAttempts,
      });
      return {
        byCatalogId: {}, totalOrders: 0, countedOrders: 0,
        _debug: { listAttempts: _debugListAttempts },
      };
    }

    // Derive the detail base from whichever list path worked.
    const isJobScoped = workingListUrl.includes(`/jobs/${jn}/`);
    const resourceName = workingListUrl.includes("/vendorOrderRequests/") ? "vendorOrderRequests"
                      : workingListUrl.includes("/vendorOrders/") ? "vendorOrders"
                      : workingListUrl.includes("/purchaseOrders/") ? "purchaseOrders"
                      : "orders";
    const detailBase = isJobScoped
      ? `/jobs/${encodeURIComponent(simproJobNo)}/${resourceName}`
      : `/${resourceName}`;

    // 2. For each order, fetch line items. In Simpro v1, vendor order line
    //    items live at a SUB-RESOURCE (/vendorOrders/{id}/catalogs/), not
    //    embedded in the order detail. We try sub-resources first, fall back
    //    to embedded fields if the order body carries them inline.
    const byCatalogId = {};
    let countedOrders = 0;
    let _debugFirstOrder = null;
    let _debugFirstLines = null;

    const tasks = orders.map(o => async () => {
      const orderId = o?.ID ?? o?.Id ?? o?.id;
      if (!orderId) return;

      // Pull detail for status check + inline line items if present.
      const detailRes = await simproReqWithRetry("GET", `${detailBase}/${orderId}`);
      if (!detailRes.ok) return;
      const order = detailRes.data || {};
      const status = order?.Status?.Name || order?.Stage || order?.Status || "";
      const statusLower = String(status).toLowerCase();
      if (statusLower.includes("cancel") || statusLower.includes("void")) return;

      if (!_debugFirstOrder) {
        _debugFirstOrder = { topKeys: Object.keys(order), status, sample: order };
      }

      // Sub-resource for line items. /catalogs/ is the canonical Simpro v1
      // path. Only fall through to alternatives for the FIRST order (so we
      // don't multiply every order by 4 round-trips — that re-triggers the
      // deadline-exceeded timeout).
      let lines = [];
      let usedSubUrl = null;
      let subAttempts = [];
      const tryPaths = _debugFirstLines ? ["catalogs"] : ["catalogs", "items", "lineItems", "orderRequestItems"];
      for (const sp of tryPaths) {
        const subUrl = `${detailBase}/${orderId}/${sp}/?pageSize=250`;
        const sub = await simproReqWithRetry("GET", subUrl, null, { maxAttempts: 2 });
        subAttempts.push({ url: subUrl, status: sub.status, count: Array.isArray(sub.data) ? sub.data.length : null });
        if (sub.ok && Array.isArray(sub.data) && sub.data.length > 0) {
          lines = sub.data;
          usedSubUrl = subUrl;
          break;
        }
      }
      if (lines.length === 0) {
        // Fall back to whatever the order body inlined.
        lines =
          order?.Catalogs ??
          order?.LineItems ??
          order?.Items ??
          order?.Lines ??
          order?.OrderRequestItems ??
          [];
      }

      if (!_debugFirstLines && Array.isArray(lines) && lines.length > 0) {
        _debugFirstLines = {
          orderId,
          subAttempts,
          usedSubUrl,
          count: lines.length,
          topKeys: Object.keys(lines[0] || {}),
          sample: lines[0],
        };
      }

      (Array.isArray(lines) ? lines : []).forEach(line => {
        const catalogId =
          line?.Catalog?.ID ??
          line?.Prebuild?.ID ??
          line?.CatalogID ??
          line?.PrebuildID ??
          line?.ID ?? // in the /catalogs/ sub-resource, top-level ID is often the catalog ID
          null;
        if (catalogId == null) return;
        const lineQty =
          (typeof line?.Quantity === "number" ? line.Quantity : null) ??
          line?.Quantity?.Value ??
          line?.Qty ??
          line?.OrderedQuantity ??
          line?.Ordered ??
          0;
        if (!lineQty) return;
        byCatalogId[catalogId] = (byCatalogId[catalogId] || 0) + lineQty;
      });
      countedOrders++;
    });

    await _pLimit(tasks, 3);

    return {
      byCatalogId,
      totalOrders: orders.length,
      countedOrders,
      fetchedAt: new Date().toISOString(),
      _debug: {
        workingListUrl,
        resourceName,
        listAttempts: _debugListAttempts,
        firstOrder: _debugFirstOrder,
        firstLines: _debugFirstLines,
      },
    };
  });

// ─── Get Simpro Schedule ──────────────────────────────────────────────────────
// v627 (audit 2026-11-11): Simpro lists schedules newest date first, 250 a page,
// about 21,000 rows in all. This used to read ONE page with no date filter and
// then filter by date here, so it only ever saw the newest 250 rows: fine while
// little is booked ahead, but the first rows to fall off are today's. With both
// dates given it now asks Simpro for just that range (Date=between) and pages
// through it, up to 8 pages (2,000 rows; about 14 weeks at the current rate).
// With a date missing it behaves as before. Read-only on Simpro; no Firestore.
const SIMPRO_SCHEDULE_MAX_PAGES = 8;
const isIsoDay = (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d);
exports.getSimproSchedule = functions.https.onCall(async (data) => {
    requireAppKey(data);
  const { dateFrom, dateTo } = data || {};
  const ranged = isIsoDay(dateFrom) && isIsoDay(dateTo);
  const base = `${SIMPRO_BASE}/schedules/?pageSize=250${ranged ? `&Date=between(${dateFrom},${dateTo})` : ""}`;

  let schedules = [];
  for (let page = 1; page <= (ranged ? SIMPRO_SCHEDULE_MAX_PAGES : 1); page++) {
    const resp = await fetch(`${base}&page=${page}`, {
      headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` },
    });
    if (!resp.ok) {
      throw new functions.https.HttpsError("internal", `Simpro error: ${resp.status}`);
    }
    const rows = await resp.json();
    if (!Array.isArray(rows)) break;
    schedules = schedules.concat(rows);
    if (rows.length < 250) break;
  }

  if (dateFrom) schedules = schedules.filter(s => s.Date >= dateFrom);
  if (dateTo)   schedules = schedules.filter(s => s.Date <= dateTo);

  return schedules;
});

// ─── Get Simpro Schedule grouped by Job ───────────────────────────────────────
// Paginates the full /schedules/ feed, filters to Type === "job" and the
// supplied date range, and groups by Simpro project ID → sorted array of
// unique YYYY-MM-DD dates that project appeared on the schedule.
// Used by the Scoreboard to count "active days" (days a crew was scheduled
// on a job) so we can tell which days a daily update was missed.
// Data-safety: read-only on Simpro. No Firestore writes. A non-OK page
// response logs a warning and returns whatever we've accumulated so far
// rather than throwing, so the Scoreboard degrades gracefully instead of
// losing all miss data on a transient 429/5xx.
exports.getSimproScheduleByJob = functions
  .runWith({ timeoutSeconds: 120, memory: "512MB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    const { dateFrom, dateTo } = data || {};

    const all = [];
    let page = 1;
    const MAX_PAGES = 60;
    while (page <= MAX_PAGES) {
      const resp = await fetch(
        `${SIMPRO_BASE}/schedules/?pageSize=250&page=${page}`,
        { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` } }
      );
      if (!resp.ok) {
        functions.logger.warn("getSimproScheduleByJob page failed", {
          page, status: resp.status,
        });
        break;
      }
      const batch = await resp.json();
      if (!Array.isArray(batch) || batch.length === 0) break;
      all.push(...batch);
      if (batch.length < 250) break;
      page++;
    }

    // Group Type === "job" rows by Project.ProjectID → { date → Set<staffName> }
    // We track staff-per-day (not just dates) so the Scoreboard can attribute
    // credit/miss to whichever lead was actually on the job that day, even
    // when that isn't the assigned lead on the job doc.
    const byJob = {};
    all.forEach(s => {
      if (!s || s.Type !== "job") return;
      const date = s.Date;
      if (!date) return;
      if (dateFrom && date < dateFrom) return;
      if (dateTo   && date > dateTo)   return;
      const pid = String((s.Project && s.Project.ProjectID) || "");
      if (!pid) return;
      const staffName = (s.Staff && s.Staff.Name) || "";
      if (!byJob[pid]) byJob[pid] = {};
      if (!byJob[pid][date]) byJob[pid][date] = new Set();
      if (staffName) byJob[pid][date].add(staffName);
    });

    // Materialize staff-name sets as arrays for JSON transport.
    const byJobOut = {};
    Object.entries(byJob).forEach(([pid, dateMap]) => {
      const outDates = {};
      Object.entries(dateMap).forEach(([date, staffSet]) => {
        outDates[date] = [...staffSet].sort();
      });
      byJobOut[pid] = outDates;
    });

    return {
      byJob: byJobOut,
      totalRows: all.length,
      jobsCovered: Object.keys(byJobOut).length,
      fetchedAt: new Date().toISOString(),
    };
  });

// ─────────────────────────────────────────────────────────────
// MEETING PREP — the three weekly doc pulls (Koy, 2026-10-15 night: one Drive
// folder "Meeting Prep" holding the Monday Scramble, the Wednesday Lead Meeting
// and the Friday Strategy pulls, and nothing else).
//   Monday    — claude.ai routine "Monday office meeting prefill" (not this file)
//   Wednesday — foremanMeetingPrep (Tue 4 PM) writes "Weekly Lead Meeting — <date>"
//   Friday    — strategyPrep (Fri 6 AM) writes "Friday Strategy Prep — <date>"
// The Friday Packet (fridayPacket / sendTestFridayPacket, Fri 5:30 AM, 2026-07-30
// → 2026-10-15) and the Tuesday 6 AM Lead Meeting Prep were RETIRED 2026-10-15
// in favour of the Friday Strategy Prep. ./fridayPacket.js STAYS a pure module:
// dailySimproTotals (v542) uses its collectMoneyCandidates for the dashboard's
// money lines.
// ─────────────────────────────────────────────────────────────

// "Meeting Prep" Drive folders (Koy, 2026-10-15 night): the Monday routine, the Wednesday
// Lead Meeting doc and the Friday Strategy doc each land in their own folder. The service
// account needs Editor on the wednesday + friday ones (the monday one belongs to the routine).
const MEETING_PREP_FOLDERS = { monday: "17WmRG9qdErbJcvl4vDShRjSduJOZARZ0", wednesday: "1tAFxgYFL7su4xDviMDvPo0Xe355tGaRR", friday: "1q107o80DtOadifPymLZzzImSMQBf74_3" };

const { google } = require("googleapis");
const fridayPacketLib = require("./fridayPacket.js");
const { digestCounts, digestLine, chaseTargets, chaseMessages } = require("./myDayDigest.js");

// (The packet's date/escape/flatten helpers moved into ./fridayPacket.js with
// the 2026-07-30 rewrite. _stripHtml stays — it has callers outside this block.)
function _stripHtml(s) {
  return String(s || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// ─── Simpro candidates inbox ──────────────────────────────────────────────
// Fetches Pending-stage Simpro jobs and stores ones that aren't yet in the
// app to settings/simproCandidates. The app shows a header badge with the
// count and a modal to Import or Ignore each one. Nothing actually creates
// an app job here — that only happens when Koy clicks Import in the UI.
//
// Data safety:
//   • Read-only on Simpro.
//   • Writes only to settings/simproCandidates. Never touches /jobs.
//   • Preserves existing `ignored` flags on candidates across runs (so a
//     dismissed Simpro job stays dismissed).
//   • A bad Simpro response (5xx, timeout) bails the whole run instead of
//     half-updating the doc.
//   • Removes candidates whose Simpro job has been imported into the app
//     (matched by simproNo) so they stop reappearing.
// ── Commercial division from Simpro (2026-09-25) ─────────────────────────────
// On this tenant the Business Group is a JOB CUSTOM FIELD (probe runs 1-3):
//   GET /jobs/{id}/customFields/ → [{ CustomField:{Name:"Business Group"}, Value:"Residential"|"Commercial"|"Multi Family" }]
// It is NOT on the job record, NOT accepted as a bulk `columns=` value (422), and
// not on the cost center or customer — so it costs one call per job.
async function _simproBusinessGroup(simproId) {
  const r = await simproReqWithRetry("GET", `/jobs/${encodeURIComponent(simproId)}/customFields/`, null, { maxAttempts: 2 });
  const rows = Array.isArray(r && r.data) ? r.data : [];
  const bg = rows.find(x => x && x.CustomField && /^business\s*group$/i.test(String(x.CustomField.Name || "").trim()));
  return bg && bg.Value != null ? String(bg.Value).trim() : "";
}
// Which group names count as commercial. config/app.commercialBusinessGroups
// (array of names) wins; default = Commercial + Multi Family (Koy, 2026-09-25:
// "multifamily is probably commercial but unsure" — a settings edit flips it).
async function _commercialGroups() {
  const snap = await db.doc("config/app").get().catch(() => null);
  const list = snap && snap.exists && Array.isArray(snap.data().commercialBusinessGroups) ? snap.data().commercialBusinessGroups : ["commercial", "multi family"];
  return list.map(x => String(x).toLowerCase().trim()).filter(Boolean);
}
const _divisionHintFor = (businessGroup, commGroups) => businessGroup ? (commGroups.includes(String(businessGroup).toLowerCase().trim()) ? "commercial" : "resi") : "";

async function _runSimproCandidateRefresh() {
  // Walk Simpro /jobs/?Stage=Pending paginated. Defensive about field shape:
  // Simpro returns minimal columns by default, so we explicitly request
  // ID/Name/Description/Site/Customer/Stage to keep the inbox useful.
  const cols = encodeURIComponent("ID,Name,Description,Site,Customer,Stage,DateIssued");
  const commGroups = await _commercialGroups();
  const fetched = [];
  let page = 1;
  const MAX_PAGES = 30;
  while (page <= MAX_PAGES) {
    const url = `${SIMPRO_BASE}/jobs/?Stage=Pending&columns=${cols}&pageSize=100&page=${page}`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` },
    });
    if (!resp.ok) {
      functions.logger.warn("refreshSimproCandidates: page failed", {
        page, status: resp.status,
      });
      // Hard fail — don't write a partial list. Keep last good doc intact.
      throw new Error(`Simpro /jobs/ returned ${resp.status} on page ${page}`);
    }
    const batch = await resp.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    fetched.push(...batch);
    if (batch.length < 100) break;
    page++;
  }

  // Existing app jobs by simproNo (string-compared) — anything already
  // imported is excluded from the candidates list automatically.
  const jobsSnap = await db.collection("jobs").get();
  const importedSimproNos = new Set();
  jobsSnap.docs.forEach(d => {
    const sn = d.data()?.data?.simproNo;
    if (sn) importedSimproNos.add(String(sn));
  });

  // Existing candidates doc — preserve any `ignored` flags users have set.
  const candDoc = await db.doc("settings/simproCandidates").get();
  const prev = candDoc.exists ? (candDoc.data().candidates || []) : [];
  const prevById = new Map(prev.map(c => [String(c.simproId), c]));

  const nowIso = new Date().toISOString();
  const candidates = [];
  for (const j of fetched) {
    const simproId = j && j.ID ? String(j.ID) : null;
    if (!simproId) continue;
    if (importedSimproNos.has(simproId)) continue; // already in app — skip

    // Pull a sensible name. Simpro varies: some installs put the project name
    // in Name, others in Description. Take whichever is non-empty.
    const name = (j.Name && String(j.Name).trim()) || (j.Description && String(j.Description).trim()) || `Simpro ${simproId}`;
    // Site address. The list endpoint returns Site as a STUB {ID, Name} — no
    // address — and the old Site.Name fallback wrote the site name into the
    // address (on this tenant that's usually the job name, so every import
    // needed a manual clear + re-pull; Koy, 2026-09-17). Never use Site.Name:
    // take an inline address if Simpro ever sends one, else resolve the site
    // once via /sites/{ID} (same helper the pull path uses) and cache it on
    // the candidate (`addressFrom:"site"`) so later runs cost no extra calls.
    const existing = prevById.get(simproId) || {};
    const siteInfo = candidateSiteInfo(j.Site);
    let address = siteInfo.address, addressFrom = address ? "inline" : "";
    if (!address && existing.addressFrom === "site" && existing.siteId === siteInfo.siteId && existing.address) {
      address = existing.address; addressFrom = "site";
    } else if (!address && siteInfo.siteId) {
      address = await _simproSiteAddress(siteInfo.siteId);
      addressFrom = address ? "site" : "";
    }
    const customer = (j.Customer && (j.Customer.CompanyName || j.Customer.Name)) || "";
    const dateIssued = j.DateIssued || "";
    // Business Group (division): one customFields call per NEW candidate; a
    // candidate seen on an earlier run keeps its cached value (re-runs cost nothing).
    let businessGroup = existing.businessGroup || "";
    if (!businessGroup) { try { businessGroup = await _simproBusinessGroup(simproId); } catch (e) { functions.logger.warn("refreshSimproCandidates: customFields failed", { simproId, error: e.message }); } }
    const divisionHint = _divisionHintFor(businessGroup, commGroups);

    candidates.push({
      businessGroup,
      divisionHint,
      simproId,
      name,
      address,
      addressFrom,
      siteId: siteInfo.siteId,
      customer,
      dateIssued,
      stage: j.Stage || "Pending",
      firstSeenAt: existing.firstSeenAt || nowIso,
      lastSeenAt:  nowIso,
      ignored:     !!existing.ignored,
      ignoredAt:   existing.ignoredAt || null,
    });
  }

  // Sort newest-first by firstSeenAt for display.
  candidates.sort((a, b) => (b.firstSeenAt || "").localeCompare(a.firstSeenAt || ""));

  await db.doc("settings/simproCandidates").set({
    candidates,
    updated_at: nowIso,
  });

  // Push notify Koy if there are any NEW non-ignored candidates this run.
  const prevIds = new Set(prev.map(c => String(c.simproId)));
  const newOnes = candidates.filter(c =>
    !c.ignored && !prevIds.has(String(c.simproId))
  );
  if (newOnes.length > 0) {
    const names = newOnes.slice(0, 3).map(c => c.name).join(", ");
    const more = newOnes.length > 3 ? ` +${newOnes.length - 3} more` : "";
    try {
      await sendToName("Koy", {
        title: `${newOnes.length} new Simpro job${newOnes.length===1?"":"s"} pending review`,
        body:  `${names}${more}`,
      });
    } catch (e) {
      functions.logger.warn("refreshSimproCandidates: push failed", { error: e.message });
    }
  }

  return {
    fetched: fetched.length,
    pending: candidates.filter(c => !c.ignored).length,
    ignored: candidates.filter(c =>  c.ignored).length,
    newOnes: newOnes.length,
  };
}

// Callable for the on-demand "Sync from Simpro now" button. Returns the
// summary so the UI can show a toast like "2 new pending jobs".
exports.refreshSimproCandidates = functions
  .runWith({ timeoutSeconds: 120, memory: "256MB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    try {
      const summary = await _runSimproCandidateRefresh();
      return { ok: true, ...summary };
    } catch (e) {
      functions.logger.error("refreshSimproCandidates failed", { error: e.message });
      throw new functions.https.HttpsError("internal", e.message || "Simpro fetch failed");
    }
  });

// ── Commercial division scan (2026-09-25) ────────────────────────────────────
// Admin button in Settings → COMMERCIAL DIVISION. For every app job with a
// Simpro #, read its Business Group and list the ones whose app `division`
// disagrees. Writes ONLY settings/simproCandidates.divisionMismatches (merge);
// never touches /jobs — the app's Apply button does that one job at a time.
exports.scanSimproDivisions = functions
  .runWith({ timeoutSeconds: 540, memory: "256MB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    const commGroups = await _commercialGroups();
    const snap = await db.collection("jobs").get();
    const mismatches = [];
    let checked = 0, errors = 0;
    const startedAt = new Date().toISOString();
    for (const d of snap.docs) {
      const j = d.data()?.data || {};
      const sn = String(j.simproNo || "").trim();
      if (!sn || j.type === "quote" || j.archived || j.deleted || j.archivedAt) continue;
      let bg = "";
      try { bg = await _simproBusinessGroup(sn); checked++; } catch (e) { errors++; continue; }
      await new Promise(r => setTimeout(r, 350));   // stay under Simpro's per-token rate limit
      const hint = _divisionHintFor(bg, commGroups);
      if (!hint) continue;
      const appDiv = j.division === "commercial" ? "commercial" : "resi";
      if (hint !== appDiv) mismatches.push({ jobId: d.id, name: j.name || "", simproNo: sn, businessGroup: bg, simproDivision: hint, appDivision: appDiv });
    }
    await db.doc("settings/simproCandidates").set({ divisionMismatches: mismatches, divisionScan: { startedAt, finishedAt: new Date().toISOString(), checked, errors, mismatches: mismatches.length } }, { merge: true });
    functions.logger.info("scanSimproDivisions done", { checked, errors, mismatches: mismatches.length });
    return { checked, errors, mismatches: mismatches.length };
  });

// Scheduled run every 4 hours. Uses the same helper so behaviour is
// identical to the on-demand button.
exports.scheduledSimproCandidateRefresh = functions.pubsub
  .schedule("0 */4 * * *")
  .timeZone(TZ)
  .onRun(async () => {
    try {
      const summary = await _runSimproCandidateRefresh();
      functions.logger.info("scheduledSimproCandidateRefresh ran", summary);
    } catch (e) {
      functions.logger.error("scheduledSimproCandidateRefresh failed", { error: e.message });
    }
    return null;
  });

// Live Simpro Totals for a list of job numbers (concurrency 5) — the job's total
// incl. tax and its margin. Parsing mirrors getSimproJobFinancials (Actual===100 →
// no costs tracked yet → use Estimate). A job whose fetch fails is left out.
// v551 (decisions audit 2026-10-17): also what Simpro has billed (InvoicedValue,
// InvoicePercentage) and where the job sits (Stage, Status), so the dashboard can
// say "left to bill" and "closed in Simpro". A 429 waits and tries again.
// v552: plus the job's Technicians (names), the suggested foreman on a job with none.
// Used by dailySimproTotals (v542); the Friday Packet that shared it was retired 2026-10-15.
async function _simproGetJson(path) {
  for (let a = 0; a < 3; a++) {
    const resp = await fetch(`${SIMPRO_BASE}${path}`, { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` }, signal: AbortSignal.timeout(20000) });
    if (resp.status === 429) { await new Promise(r => setTimeout(r, 1500 * (a + 1))); continue; }
    if (!resp.ok) return null;
    return resp.json();
  }
  return null;
}
// v553: the version-lock build the Simpro sync stamps on its job writes (the app
// release that shipped it), so they read as stamped writes like the app's own.
const SIMPRO_SYNC_BUILD = 553;
const simproSync = require("./simproSync.js");
async function fetchSimproTotals(sns) {
  const out = {};
  const CHUNK = 5;
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
  for (let i = 0; i < sns.length; i += CHUNK) {
    await Promise.all(sns.slice(i, i + CHUNK).map(async (sn) => {
      try {
        const results = await _simproGetJson(`/jobs/?ID=${encodeURIComponent(sn)}&pageSize=1&columns=ID,Stage,Status,Total,Totals,Technicians`);
        const sj = Array.isArray(results) ? results[0] : null;
        if (!sj) return;
        const t = sj.Totals || {};
        const actual = t.NettMargin?.Actual ?? null;
        const estimate = t.NettMargin?.Estimate ?? null;
        const hasRealActual = actual !== null && actual !== 100;
        const top = sj.Total || {};
        out[sn] = {
          total: (typeof top.IncTax === "number") ? top.IncTax : (typeof t.IncTax === "number" ? t.IncTax : null),
          margin: hasRealActual ? actual : estimate,
          isEstimate: !hasRealActual,
          inv: num(t.InvoicedValue),
          invPct: num(t.InvoicePercentage),
          stage: String(sj.Stage || ""),
          status: String((sj.Status && sj.Status.Name) || ""),
          // v552: Simpro's technicians, the dashboard's suggested foreman for a job with none.
          techs: (Array.isArray(sj.Technicians) ? sj.Technicians : []).map(x => String((x && x.Name) || "").trim()).filter(Boolean).slice(0, 4),
        };
      } catch (e) { /* one job's fetch failing just means no number for it */ }
    }));
  }
  return out;
}

// v551: Simpro quote totals for change orders (the dashboard's "waiting on the GC
// 60+ days" line shows what the quotes are worth, not the whole job). Keyed by the
// quote number on the CO. A quote whose fetch fails is left out.
async function fetchSimproQuotes(qns) {
  const out = {};
  const CHUNK = 5;
  for (let i = 0; i < qns.length; i += CHUNK) {
    await Promise.all(qns.slice(i, i + CHUNK).map(async (qn) => {
      try {
        const r = await _simproGetJson(`/quotes/${encodeURIComponent(qn)}?columns=ID,Stage,Status,Total,IsClosed`);
        if (!r || typeof r !== "object" || Array.isArray(r)) return;
        const top = r.Total || {};
        // v626 ship 2: `closed` = Simpro's IsClosed (the quote was converted into its job). The invoicing
        // sync completes an approved change order only once its own quote is closed (simproSync.coQuoteState).
        out[qn] = { total: typeof top.IncTax === "number" ? top.IncTax : null, stage: String(r.Stage || ""), status: String((r.Status && r.Status.Name) || ""), closed: r.IsClosed === true };
      } catch (e) { /* no number for this quote */ }
    }));
  }
  return out;
}

// v542: every automated-doc run stamps settings/autoDocRuns.<key> — when it ran,
// whether it worked, and the error if not — so the office dashboard can say
// "made Tue 6:02 AM" or "did not run" without depending on a Drive listing.
async function stampAutoRun(key, run, { test = false } = {}) {
  const at = new Date().toISOString();
  const write = (v) => db.doc("settings/autoDocRuns").set({ [key]: { lastRunAt: at, test, ...v } }, { merge: true })
    .catch(e => functions.logger.warn("autoDocRuns stamp failed", { key, error: e.message }));
  try {
    const r = await run();
    await write(r && r.ok === false ? { ok: false, error: String(r.error || "failed").slice(0, 200) } : { ok: true, error: "" });
    return r;
  } catch (e) {
    await write({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
    throw e;
  }
}

// ─────────────────────────────────────────────────────────────
// SCHEDULED — weekdays 6:15am Mountain Time (v542)
// Simpro job totals for the office dashboard's money lines. v551 (decisions audit
// 2026-10-17): every ready-to-invoice job (never capped), every open job (for
// "Closed in Simpro"), jobs with approved change orders (billed in Simpro?), jobs
// with a change order sent 55+ days ago, and finished jobs still carrying open
// change orders (fridayPacket.collectMoneyCandidates, cap 250) — each with what
// Simpro has billed and its Stage — plus the Simpro quote totals of change orders
// waiting on the GC 55+ days (collectQuoteCandidates). Reads the jobs with a field
// mask (not whole docs: the 256 MiB cliff), reads Simpro, and writes ONE doc:
// settings/simproTotals (merge). No job write.
// ─────────────────────────────────────────────────────────────
exports.dailySimproTotals = functions
  .runWith({ timeoutSeconds: 300, memory: "512MB" })
  .pubsub.schedule("15 6 * * 1-5")
  .timeZone(TZ)
  // v626 ship 2: the run stamps settings/autoDocRuns.feedSimproTotals (ok / error), so a morning that
  // failed is on record for the dashboard's feed check instead of only in the function log.
  .onRun(() => stampAutoRun("feedSimproTotals", async () => {
    const snap = await db.collection("jobs").select("data.name", "data.type", "data.archived", "data.archivedAt", "data.deleted", "data.simproNo",
      "data.readyToInvoice", "data.invoiceDismissed", "data.finishStatus", "data.finishStage", "data.changeOrders",
      "data.quickJob", "data.quickJobStatus", "data.tempPed", "data.tempPedStatus", "data.simproInvoicedPct",
      "data.simproInvoicedSeenAt", "data.simproSync.cos").get();
    const jobs = snap.docs.map(d => ({ id: d.id, ...((d.data() || {}).data || {}) }));
    const now = new Date();
    const wanted = fridayPacketLib.collectMoneyCandidates(jobs, now);
    const byNo = await fetchSimproTotals(wanted);
    const quoteNos = fridayPacketLib.collectQuoteCandidates(jobs, now);
    const quotes = await fetchSimproQuotes(quoteNos);
    // v626 ship 2: the quotes behind approved / scheduled change orders on jobs this morning's numbers
    // show invoiced in full, so the sync below can tell "its quote is inside the job" from "its quote
    // is still open in Simpro" before it completes a change order (simproSync.coQuoteState).
    const coQuoteNos = simproSync.openCoQuoteNos(jobs, byNo).filter(q => !(q in quotes));
    const coQuotes = coQuoteNos.length ? await fetchSimproQuotes(coQuoteNos) : {};
    const quotesToday = { ...quotes, ...coQuotes };
    // v553: Simpro → app invoicing sync (functions/simproSync.js). settings/simproSync.mode:
    // "off" = no job writes, "dry" = plan only (listed in settings/simproTotals.syncLast),
    // anything else = live. Each job is read and written in one transaction, so the plan
    // always runs on the latest copy and a crew edit in between is never overwritten.
    let syncMode = "live";
    try { const m = await db.doc("settings/simproSync").get(); if (m.exists && ["off", "dry"].includes((m.data() || {}).mode)) syncMode = m.data().mode; } catch (e) { /* default live */ }
    const syncRows = [];
    if (syncMode !== "off") {
      const nowIso = new Date().toISOString();
      const bySn = {}; jobs.filter(j => j.type !== "quote" && !j.archived && !j.deleted && !j.archivedAt).forEach(j => { const sn = String(j.simproNo || "").trim(); if (sn && byNo[sn]) (bySn[sn] = bySn[sn] || []).push(j.id); });
      for (const [sn, ids] of Object.entries(bySn)) {
        if (ids.length > 1) { syncRows.push({ sn, skipped: `${ids.length} app jobs share this Simpro #` }); continue; }   // never guess which one
        const ref = db.doc(`jobs/${ids[0]}`);
        try {
          const row = await db.runTransaction(async (tx) => {
            const cur = await tx.get(ref);
            const raw = cur.exists ? (cur.data() || {}) : null;
            if (!raw || !raw.data || raw.data.archived || raw.data.deleted) return null;
            const plan = simproSync.planSimproSync(raw.data, byNo[sn], nowIso, quotesToday);
            const held = simproSync.heldCos(raw.data, byNo[sn], quotesToday);   // v626: change orders left as they are because their own quote is not closed in Simpro yet
            if (!plan) return held.length ? { id: ids[0], sn, name: String(raw.data.name || "").trim(), kinds: [], changes: 0, held } : null;
            if (syncMode === "live") {
              const upd = { updated_at: nowIso, saved_by: simproSync.SYNC_BY, device: "server", tab: "simpro-sync",
                // Same version-lock stamp shape the app writes (app_build int + a fresh w).
                app_build: SIMPRO_SYNC_BUILD, w: `${SIMPRO_SYNC_BUILD}.sync${Math.random().toString(36).slice(2, 10)}` };
              Object.entries(plan.patch).forEach(([k, v]) => { upd[`data.${k}`] = v; });
              tx.update(ref, upd);
            }
            return { id: ids[0], sn, name: String(raw.data.name || "").trim(), kinds: plan.kinds, changes: plan.entry.changes.filter(c => c.undo !== false || c.co).length, ...(held.length ? { held } : {}) };
          });
          if (row && (row.kinds.length || row.changes || row.held)) syncRows.push(row);
        } catch (e) { syncRows.push({ id: ids[0], sn, error: String(e.message || e).slice(0, 120) }); }
      }
    }
    // v626 ship 2: byNo and quotes are written WHOLE (mergeFields), each entry carrying its own `at`. The
    // old deep merge kept an entry forever once the pull stopped reading that job, with nothing to say
    // how old it was. Entries not re-read this morning keep their own date; one whose job has left the
    // app, or that is over 180 days old, is dropped (simproSync.carryTotals).
    const atIso = new Date().toISOString();
    let prevTotals = {};
    try { const pv = await db.doc("settings/simproTotals").get(); prevTotals = pv.exists ? (pv.data() || {}) : {}; } catch (e) { functions.logger.warn("dailySimproTotals: previous doc unreadable, writing today's entries only", { error: e.message }); }
    const liveSns = new Set(jobs.filter(j => j.type !== "quote" && !j.archived && !j.deleted && !j.archivedAt).map(j => String(j.simproNo || "").trim()).filter(Boolean));
    const liveQuotes = new Set(); jobs.forEach(j => { if (j.type === "quote" || j.archived || j.deleted || j.archivedAt) return; (j.changeOrders || []).forEach(co => { const q = String((co && co.quoteNumber) || "").replace(/^#/, "").trim(); if (q) liveQuotes.add(q); }); });
    const byNoAll = simproSync.carryTotals(prevTotals.byNo, byNo, { live: liveSns, nowIso: atIso, prevAt: prevTotals.at || "" });
    const quotesAll = simproSync.carryTotals(prevTotals.quotes, quotesToday, { live: liveQuotes, nowIso: atIso, prevAt: prevTotals.at || "" });
    await db.doc("settings/simproTotals").set({ at: atIso, source: "dailySimproTotals", byNo: byNoAll, quotes: quotesAll,
      syncLast: { at: atIso, mode: syncMode, rows: syncRows.slice(0, 150) } }, { mergeFields: ["at", "source", "byNo", "quotes", "syncLast"] });
    functions.logger.info("dailySimproTotals", { wanted: wanted.length, got: Object.keys(byNo).length, kept: Object.keys(byNoAll).length, quotesWanted: quoteNos.length + coQuoteNos.length, quotesGot: Object.keys(quotesToday).length,
      syncMode, synced: syncRows.filter(r => !r.error && !r.skipped && (r.kinds || []).length).length, cosHeld: syncRows.reduce((n, r) => n + ((r.held || []).length), 0), syncErrors: syncRows.filter(r => r.error).length });
    return null;
  }));

// ─────────────────────────────────────────────────────────────
// SCHEDULED — every day 5:55am Mountain Time (v722, Koy 2026-12-03 "okay lets do it")
// The dashboard's Upcoming view: Simpro quote status (verbal win / signed / out / converted / lost),
// hours left and contract size for the Upcoming board's rows and the app's jobs whose finish has not
// started, and who is booked in Simpro over the next 14 days ("The book should just go strictly off of
// what's scheduled in Simpro"). READ-ONLY on Simpro and on jobs (field mask). Writes ONE doc,
// settings/upcomingSimpro. upcomingPullNow is the dashboard's "Pull now" (app key).
// ─────────────────────────────────────────────────────────────
const _upcomingPull = require("./upcomingPull.js");
async function runUpcomingPullJob() {
  const [up, snap] = await Promise.all([
    db.doc("settings/upcoming_jobs").get(),
    db.collection("jobs").select("data.simproNo", "data.type", "data.archived", "data.deleted", "data.roughStatus", "data.finishStatus", "data.division").get(),
  ]);
  const upcomingItems = up.exists && Array.isArray((up.data() || {}).items) ? up.data().items : [];
  const appJobs = snap.docs.map(d => ((d.data() || {}).data || {})).filter(j => j.division !== "commercial");
  const out = await _upcomingPull.runUpcomingPull({ get: _simproGetJson, upcomingItems, appJobs, now: new Date() });
  await db.doc("settings/upcomingSimpro").set(out);
  functions.logger.info("upcomingPull", { ...out.counts, errors: out.errors.length });
  return { ok: true, ...out.counts, errors: out.errors.length };
}
// v760 (Koy, Dec 8: "auto pull should be live wtf. get it live assap"): it ran once a day at 5:55 AM, so a row added
// at 2:50 PM (#2609 Cox) or a quote marked Won - Verbal at 3:43 PM showed nothing until the next morning. Now every
// 15 minutes, 5 AM to 9:45 PM Denver (the name stays: the deploy never deletes a live function), plus right away when
// a board save adds a number (upcomingPullOnBoard below).
exports.upcomingPullDaily = functions
  .runWith({ timeoutSeconds: 300, memory: "512MB" })
  .pubsub.schedule("*/15 5-21 * * *")
  .timeZone(TZ)
  .onRun(() => stampAutoRun("feedUpcoming", runUpcomingPullJob).then(() => null));
// v760: a save of the Upcoming board (settings/upcoming_jobs: the board's + Add, the dashboard's + Add job, Duet's
// cc_upcoming_job) that adds a number the last pull didn't try reads Simpro now. Edits that add no number (notes,
// foreman, dates) start nothing. It writes only settings/upcomingSimpro, so it can't trigger itself.
exports.upcomingPullOnBoard = functions
  .runWith({ timeoutSeconds: 300, memory: "512MB" })
  .firestore.document("settings/upcoming_jobs")
  .onWrite(async (change) => {
    const after = change.after.exists ? (change.after.data() || {}) : {};
    const items = Array.isArray(after.items) ? after.items : [];
    const last = await db.doc("settings/upcomingSimpro").get();
    const added = _upcomingPull.boardNosAdded(items, _upcomingPull.triedNos(last.exists ? last.data() : null));
    if (!added.length) return null;
    functions.logger.info("upcomingPullOnBoard", { added: added.slice(0, 20) });
    try { await stampAutoRun("feedUpcoming", runUpcomingPullJob); }
    catch (e) { functions.logger.error("[upcomingPull] board pull failed", { error: e.message }); }
    return null;
  });
exports.upcomingPullNow = functions
  .runWith({ timeoutSeconds: 300, memory: "512MB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    try { return await stampAutoRun("feedUpcoming", runUpcomingPullJob); }
    catch (e) { functions.logger.error("[upcomingPull] manual pull failed", { error: e.message }); return { ok: false, error: e.message }; }
  });

// ─────────────────────────────────────────────────────────────
// SCHEDULED — every 15 minutes, 5 AM to 9:45 PM Denver (v804, Koy 2026-12-15)
// Every open Simpro quote gets its own quote card, named and numbered from Simpro ("Quote 3272"), and a card whose
// Simpro quote became a job turns into that job card. Change-order quotes and commercial quotes are left out
// (settings/quoteCards.commercial: true adds commercial). READ-ONLY on Simpro; jobs are created with create() (never
// overwrite) or patched in a transaction on the live copy; no stage or status is ever written. quoteCardsNow = run now.
// ─────────────────────────────────────────────────────────────
const _quoteCards = require("./quoteCards.js");
const _jobShapeQC = require("./jobShape.js");
const QUOTE_CARDS_BUILD = 804;
async function runQuoteCardsJob() {
  const nowIso = new Date().toISOString();
  const stateRef = db.doc("settings/quoteCards");
  const stateSnap = await stateRef.get();
  const state = stateSnap.exists ? (stateSnap.data() || {}) : {};
  if (state.mode === "off") return { ok: true, off: true };
  const made = state.made && typeof state.made === "object" ? state.made : {};
  // 1. Every open quote in Simpro (paged).
  const cols = "ID,Name,Status,Customer,Site,JobNo,IsClosed,IsVariation,CreatedFromJob,CustomFields";
  const open = [];
  for (let page = 1; page <= 10; page++) {
    const rows = await _simproGetJson(`/quotes/?IsClosed=false&pageSize=250&page=${page}&columns=${cols}`);
    if (!Array.isArray(rows)) { if (page === 1) return { ok: false, error: "Simpro quotes unreadable" }; break; }
    rows.forEach(q => { const s = _quoteCards.shapeQuote(q); if (s) open.push(s); });
    if (rows.length < 250) break;
  }
  // 2. The app's jobs (field mask: archived and deleted too, so nothing is made twice).
  const snap = await db.collection("jobs").select("data.id", "data.name", "data.type", "data.simproNo", "data.simproQuoteNo", "data.archived", "data.archivedAt", "data.deleted", "data.division").get();
  const appJobs = snap.docs.map(d => ({ ...((d.data() || {}).data || {}), id: d.id }));
  const plan = _quoteCards.planNewCards({ quotes: open, appJobs, made, commercial: state.commercial === true });
  const stamp = (tab) => ({ updated_at: nowIso, saved_by: "Quote cards (Simpro)", device: "server", tab, app_build: QUOTE_CARDS_BUILD, w: `${QUOTE_CARDS_BUILD}.qc${Math.random().toString(36).slice(2, 10)}` });
  const dry = state.mode === "dry";
  const log = { created: [], linked: [], converted: [], archived: [], errors: [] };
  // 3. Link old cards (the app's Q-001 numbering) to their quote by exact name: fills a blank Simpro quote # only.
  for (const l of plan.link) {
    if (dry) { log.linked.push(l); continue; }
    try {
      const ref = db.doc(`jobs/${l.jobId}`);
      const done = await db.runTransaction(async (tx) => {
        const cur = await tx.get(ref); const d = cur.exists ? ((cur.data() || {}).data || {}) : null;
        if (!d || d.type !== "quote" || String(d.simproQuoteNo || "").trim()) return false;
        tx.update(ref, { ...stamp("quote-cards-link"), "data.simproQuoteNo": l.quoteId });
        return true;
      });
      if (done) { made[l.quoteId] = l.jobId; log.linked.push(l); }
    } catch (e) { log.errors.push(`link ${l.quoteId}: ${String(e.message || e).slice(0, 100)}`); }
  }
  // 4. New cards (create-only: an id already taken fails instead of overwriting).
  let n = Date.now();
  const taken = new Set(appJobs.map(j => String(j.id)));
  const uid = () => { do { n += 1; } while (taken.has(String(n))); taken.add(String(n)); return String(n); };
  for (const q of plan.create.slice(0, _quoteCards.MAX_CREATES)) {
    if (dry) { log.created.push({ quoteId: q.id, name: q.name }); continue; }
    try {
      if (q.siteId) { try { q.address = await _simproSiteAddress(q.siteId); } catch (e) { /* address fills in later from the card's own Simpro pull */ } }
      const j = _quoteCards.newCard(_jobShapeQC, uid, q, nowIso);
      await db.doc(`jobs/${j.id}`).create({ data: j, ...stamp("quote-cards") });
      made[q.id] = j.id;
      log.created.push({ quoteId: q.id, jobId: j.id, name: q.name });
    } catch (e) { log.errors.push(`create ${q.id}: ${String(e.message || e).slice(0, 100)}`); }
  }
  // 5. Quote cards whose Simpro quote became a job: the card turns into that job card (type cleared, Simpro job # set,
  // the same thing the card's Convert to Job button saves). If that job is already on the board, the card is archived
  // (reversible: Archived jobs → Unarchive) so the job shows once.
  const openById = {}; open.forEach(q => { openById[q.id] = q; });
  const cards = appJobs.filter(j => j.type === "quote" && !j.archived && !j.deleted && !j.archivedAt && String(j.simproQuoteNo || "").trim());
  const info = {};
  const toRead = cards.map(c => String(c.simproQuoteNo).replace(/^#/, "").trim()).filter(qn => !openById[qn] || openById[qn].jobNo);
  for (const qn of toRead.slice(0, 80)) {
    if (openById[qn] && openById[qn].jobNo) { info[qn] = { jobNo: openById[qn].jobNo }; continue; }
    const q = await _simproGetJson(`/quotes/${encodeURIComponent(qn)}?columns=ID,JobNo,IsClosed`);
    if (q && q.JobNo) info[qn] = { jobNo: String(q.JobNo) };
  }
  for (const c of _quoteCards.planConversions({ cards, info, appJobs })) {
    if (dry) { (c.action === "convert" ? log.converted : log.archived).push(c); continue; }
    try {
      const ref = db.doc(`jobs/${c.jobId}`);
      const done = await db.runTransaction(async (tx) => {
        const cur = await tx.get(ref); const d = cur.exists ? ((cur.data() || {}).data || {}) : null;
        if (!d || d.type !== "quote" || d.archived || d.deleted || String(d.simproQuoteNo || "").replace(/^#/, "").trim() !== c.quoteId) return false;
        if (c.action === "convert") tx.update(ref, { ...stamp("quote-cards-convert"), "data.type": "", "data.simproNo": c.jobNo, "data.convertedFromQuoteAt": nowIso });
        else tx.update(ref, { ...stamp("quote-cards-archive"), "data.archived": true, "data.archivedAt": nowIso, "data.archivedBy": "Quote cards (Simpro)", "data.archivedWhy": c.why });
        return true;
      });
      if (done) (c.action === "convert" ? log.converted : log.archived).push(c);
    } catch (e) { log.errors.push(`${c.action} ${c.quoteId}: ${String(e.message || e).slice(0, 100)}`); }
  }
  const counts = { open: open.length, created: log.created.length, linked: log.linked.length, converted: log.converted.length, archived: log.archived.length,
    waiting: Math.max(0, plan.create.length - _quoteCards.MAX_CREATES), skipped: plan.skipped, errors: log.errors.length };
  await stateRef.set({ made, last: { at: nowIso, mode: dry ? "dry" : "live", counts, created: log.created.slice(0, 60), linked: log.linked.slice(0, 40),
    converted: log.converted.slice(0, 40), archived: log.archived.slice(0, 40), errors: log.errors.slice(0, 20) } }, { mergeFields: ["made", "last"] });
  functions.logger.info("quoteCards", counts);
  return { ok: true, ...counts };
}
exports.quoteCardsSync = functions
  .runWith({ timeoutSeconds: 540, memory: "512MB" })
  .pubsub.schedule("*/15 5-21 * * *")
  .timeZone(TZ)
  .onRun(() => stampAutoRun("feedQuoteCards", runQuoteCardsJob).then(() => null));
exports.quoteCardsNow = functions
  .runWith({ timeoutSeconds: 540, memory: "512MB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    try { return await stampAutoRun("feedQuoteCards", runQuoteCardsJob); }
    catch (e) { functions.logger.error("[quoteCards] manual run failed", { error: e.message }); return { ok: false, error: e.message }; }
  });

// ─────────────────────────────────────────────────────────────
// SCHEDULED — Friday 6:00am Mountain Time
// Weekly Strategy/Scheduling Meeting pre-fill — writes this week's doc
// "Friday Strategy Prep — <date>" to the Meeting Prep / Friday Strategy Drive folder, styled like a Docs
// section so Koy pastes its body into Josh's running notes doc (Koy, 2026-10-15:
// "lets just have it on its own doc, ill copy and paste each week to the meeting
// doc"). Lands in Drive > Meeting Prep > Friday Strategy; NO push on success (Koy,
// 2026-10-15 night) — only a failure alert. Content is the PURE builder ./strategyPrep.js so scripts/strategyprep-dryrun.js
// renders the identical doc as a PREVIEW for sign-off. Replaces fridayPacket
// (spec docs/superpowers/specs/2026-10-15-friday-strategy-prep-design.md).
// Reads jobs/needs/settings/agentFindings, Simpro schedules + totals, Koy's
// calendar (PLAN_INTAKE_GOOGLE_OAUTH, same as the plan-intake watcher), Josh's
// doc read-only (carry-forward); writes ONE new doc + ONE additive merge to
// settings/strategyPrep; no push.
// ─────────────────────────────────────────────────────────────
const STRATEGY_NOTES_DOC_ID = "1u5Z63PnYVANQJyjam1USUSDbKj6P62sRFJCpxjgkvOM";   // Josh's notes doc — READ ONLY here
const strategyLib = require("./strategyPrep.js");

// Steps 1–4 of the Friday prep's reads, shared by the Friday doc (runStrategyPrep) and, since v657, the
// Thursday-night Friday Strategy meeting prefill (runStrategyMeetingPrefill). Read only. A failed jobs/users
// read comes back as { fatal: Error }; every other failed read is named in inputErrors.
async function gatherStrategyInputs(now) {
  const w = strategyLib.weekOf(now);
  const windowStart = w.weekYmds[0], windowEnd = w.weekYmds[4];
  const inputErrors = [];

  // 1 · Firestore reads (jobs/needs wrapped {data}; settings docs not wrapped). jobs + users are FATAL (alert Koy);
  //     every other read degrades to "missing" and is named in the doc's grey "did not load" line.
  const soft = (name, p) => p.catch(e => { inputErrors.push(`${name}: ${String(e.message).slice(0, 80)}`); return null; });
  let snap, users, needSnap, upSnap, planSnap, ptoSnap, toSnap, stateSnap, findSnap;
  try {
    [snap, users, needSnap, upSnap, planSnap, ptoSnap, toSnap, stateSnap, findSnap] = await Promise.all([
      db.collection("jobs").get(), getUsers(),
      soft("needs", db.collection("needs").get()), soft("upcoming_jobs", db.doc("settings/upcoming_jobs").get()),
      soft("schedule", db.doc(`settings/schedule_${w.weekYmds[0]}`).get()), soft("crewPTO", db.doc("settings/crewPTO").get()),
      soft("timeOffRequests", db.doc("settings/timeOffRequests").get()), soft("strategyPrep state", db.doc("settings/strategyPrep").get()),
      soft("agentFindings", db.collection("agentFindings").where("day", ">=", strategyLib.ymd(strategyLib.addDays(w.today, -7))).get()),
    ]);
  } catch (e) {
    functions.logger.error("strategyPrep fatal read failed (jobs/users)", { error: e.message });
    return { fatal: e };
  }
  const unwrap = (d) => { const raw = d.data() || {}; return { id: d.id, ...(raw.data || {}) }; };
  const jobs = snap.docs.map(unwrap), needs = needSnap ? needSnap.docs.map(unwrap) : [];
  const upcoming = upSnap && upSnap.exists ? (upSnap.data().items || upSnap.data().list || []) : [];
  const plannerDoc = planSnap && planSnap.exists ? planSnap.data() : null;
  const pto = ptoSnap && ptoSnap.exists ? (ptoSnap.data().list || []) : [];
  const timeOffRequests = toSnap && toSnap.exists ? (toSnap.data().list || []) : [];
  const prevState = stateSnap && stateSnap.exists ? stateSnap.data() : null;
  const agentFindings = findSnap ? findSnap.docs.map(d => d.data()) : [];

  // 2 · Simpro schedules for next week — between() filter (verified 2026-10-15), paged just in case.
  let scheduleEntries = [], simproOk = true, pagesRead = 0, lastPageLen = 0;
  try {
    for (let page = 1; page <= 10; page++) {
      const resp = await fetch(`${SIMPRO_BASE}/schedules/?pageSize=250&page=${page}&Date=between(${windowStart},${windowEnd})&columns=ID,Type,Date,Staff,Project`, { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` }, signal: AbortSignal.timeout(20000) });
      if (!resp.ok) { simproOk = false; functions.logger.warn("strategyPrep simpro schedule page failed", { page, status: resp.status }); break; }
      const batch = await resp.json();
      if (!Array.isArray(batch)) { simproOk = false; functions.logger.warn("strategyPrep simpro schedule non-array"); break; }
      scheduleEntries.push(...batch); pagesRead = page; lastPageLen = batch.length;
      if (batch.length < 250) break;
    }
  } catch (e) { simproOk = false; functions.logger.warn("strategyPrep simpro schedule fetch error", { error: e.message }); }
  if (simproOk && pagesRead === 10 && lastPageLen === 250) {   // the loop stopped on its cap, not at the end of the data
    functions.logger.warn("strategyPrep simpro schedule page cap hit", { pages: pagesRead, entries: scheduleEntries.length });
    inputErrors.push("simpro schedule: 10 full pages read, later entries not loaded");
  }
  if (!simproOk) scheduleEntries = [];

  // 3 · Simpro totals for ready-to-invoice + finishing jobs (cap 50, concurrency 5). Parsing mirrors getSimproJobFinancials.
  const simproTotalsById = {};
  try {
    const wanted = strategyLib.collectSimproCandidates(jobs);
    for (let i = 0; i < wanted.length; i += 5) {
      await Promise.all(wanted.slice(i, i + 5).map(async (sn) => {
        try {
          const resp = await fetch(`${SIMPRO_BASE}/jobs/?ID=${encodeURIComponent(sn)}&pageSize=1&columns=ID,Total,Totals`, { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` }, signal: AbortSignal.timeout(20000) });
          if (!resp.ok) return;
          const results = await resp.json(); const sj = Array.isArray(results) ? results[0] : null; if (!sj) return;
          const t = sj.Totals || {}, actual = t.NettMargin?.Actual ?? null, estimate = t.NettMargin?.Estimate ?? null, hasReal = actual !== null && actual !== 100, top = sj.Total || {};
          simproTotalsById[sn] = { total: typeof top.IncTax === "number" ? top.IncTax : (typeof t.IncTax === "number" ? t.IncTax : null), margin: hasReal ? actual : estimate, isEstimate: !hasReal };
        } catch (e) { /* cache fallback */ }
      }));
    }
  } catch (e) { functions.logger.warn("strategyPrep simpro totals error", { error: e.message }); }

  // 4 · Koy's calendar next week (read as Koy via the plan-intake OAuth secret). Missing secret ⇒ no calendar rows.
  let calendarEvents = [];
  try {
    const raw = process.env.PLAN_INTAKE_GOOGLE_OAUTH; if (!raw) throw new Error("PLAN_INTAKE_GOOGLE_OAUTH not set");
    const o = JSON.parse(raw); const auth = new google.auth.OAuth2(o.client_id, o.client_secret); auth.setCredentials({ refresh_token: o.refresh_token });
    const cal = google.calendar({ version: "v3", auth });
    const r = await cal.events.list({ calendarId: "koy@homesteadelectric.net", timeMin: `${windowStart}T00:00:00-06:00`, timeMax: `${windowEnd}T23:59:59-07:00`, singleEvents: true, maxResults: 250 }, { timeout: 20000 });   // window one hour WIDER on both ends in every DST state (-06 starts earlier, -07 ends later)
    calendarEvents = (r.data && r.data.items) || [];
  } catch (e) { inputErrors.push(`calendar: ${e.message}`); functions.logger.warn("strategyPrep calendar read failed", { error: e.message }); }

  return { w, inputErrors, jobs, users, needs, upcoming, plannerDoc, pto, timeOffRequests, prevState, agentFindings, scheduleEntries, simproOk, simproTotalsById, calendarEvents };
}

async function runStrategyPrep({ testRun = false } = {}) {
  const now = new Date();
  const G = await gatherStrategyInputs(now);
  if (G.fatal) {
    try { await sendToName("Koy", { title: "Friday prep failed", body: G.fatal.message.slice(0, 120) }); } catch (e2) { /* nothing more to do */ }
    return { ok: false, error: G.fatal.message };
  }
  const { inputErrors, jobs, users, needs, upcoming, plannerDoc, pto, timeOffRequests, prevState, agentFindings, scheduleEntries, simproOk, simproTotalsById, calendarEvents } = G;

  // 5 · Josh's notes doc, READ ONLY, for carry-forward. 403 until shared with the service account as Viewer ⇒ section degrades.
  let notesDoc = null, notesError = null;
  try {
    const roAuth = new google.auth.GoogleAuth({ scopes: ["https://www.googleapis.com/auth/documents.readonly"] });
    notesDoc = (await google.docs({ version: "v1", auth: roAuth }).documents.get({ documentId: STRATEGY_NOTES_DOC_ID })).data || null;
  } catch (e) {
    inputErrors.push(`notes doc read: ${e.message.slice(0, 80)}`); functions.logger.warn("strategyPrep notes doc read failed", { error: e.message });
    notesError = strategyLib.NOTES_READ_HINT;   // the Carried section prints this instead of "Nothing carried."
  }

  // 6 · Build (pure).
  const model = strategyLib.buildModel({ jobs, users, scheduleEntries, plannerDoc, pto, timeOffRequests, needs, upcoming, agentFindings, calendarEvents, prevState, simproTotalsById, notesDoc, notesError, simproOk, now });
  const lines = strategyLib.renderLines(model);
  if (inputErrors.length) lines.splice(0, 0, { text: `Some data did not load this run: ${inputErrors.join("; ")}`, kind: "grey" });   // top of the doc: there is no pre-line any more (v547 layout)
  const docTitle = `${testRun ? "TEST — " : ""}${model.heading}`;

  // 7 · Create the week's doc in the Meeting Prep / Friday Strategy folder and fill it with the Docs API (styled, pastes clean).
  //     If styling fails, fall back to an HTML-converted Drive doc so the meeting still has one.
  const auth = new google.auth.GoogleAuth({ scopes: ["https://www.googleapis.com/auth/drive.file", "https://www.googleapis.com/auth/documents"] });
  const drive = google.drive({ version: "v3", auth }), docs = google.docs({ version: "v1", auth });
  let docId = "", docLink = "", fallback = false;
  try {
    const created = await drive.files.create({ requestBody: { name: docTitle, parents: [MEETING_PREP_FOLDERS.friday], mimeType: "application/vnd.google-apps.document" }, fields: "id, webViewLink", supportsAllDrives: true });
    docId = created.data.id; docLink = created.data.webViewLink || `https://docs.google.com/document/d/${docId}/edit`;
    await docs.documents.batchUpdate({ documentId: docId, requestBody: { requests: strategyLib.docsRequests(lines, 1) } });
  } catch (e) {
    functions.logger.error("strategyPrep doc create/fill failed", { error: e.message, docId });
    if (docId) { await drive.files.delete({ fileId: docId, supportsAllDrives: true }).catch(() => {}); docId = ""; docLink = ""; }   // no blank doc beside the fallback
    try {
      const esc = strategyLib.esc;
      let body = "", inList = false;
      for (const l of lines) {
        const isLi = l.kind === "bullet" || l.kind === "check";
        if (inList && !isLi) { body += "</ul>"; inList = false; }
        if (isLi && !inList) { body += "<ul>"; inList = true; }
        const depth = (l.text.match(/^\t*/) || [""])[0].length, plain = l.text.slice(depth);   // tab-nested rows (v547 trees) indent in the fallback too
        body += l.kind === "h3" ? `<h2>${esc(l.text)}</h2>` : l.kind === "h4" ? `<h3>${esc(l.text)}</h3>` : l.kind === "grey" ? `<p style="color:#777">${esc(l.text)}</p>` : isLi ? `<li style="margin-left:${depth * 18}px">${l.kind === "check" ? "☐ " : ""}${esc(plain) || "&nbsp;"}</li>` : `<p>${esc(l.text)}</p>`;
      }
      if (inList) body += "</ul>";
      const html = `<html><head><meta charset="utf-8"></head><body><div style="font-family:Arial,sans-serif;font-size:13px">${body}</div></body></html>`;
      const created = await drive.files.create({ requestBody: { name: `${docTitle} (fallback)`, parents: [MEETING_PREP_FOLDERS.friday], mimeType: "application/vnd.google-apps.document" }, media: { mimeType: "text/html", body: html }, fields: "id, webViewLink", supportsAllDrives: true });
      docId = created.data.id; docLink = created.data.webViewLink || `https://docs.google.com/document/d/${docId}/edit`; fallback = true;
      await sendToName("Koy", { title: "Friday prep: plain-text fallback", body: `${e.message.slice(0, 80)} — unstyled doc "${docTitle}" is in the Meeting Prep / Friday Strategy folder`, url: docLink });
    } catch (e2) {
      functions.logger.error("strategyPrep fallback failed", { error: e2.message });
      await sendToName("Koy", { title: "Friday prep failed", body: e.message.slice(0, 120) });
      return { ok: false, error: e.message };
    }
  }

  // 8 · State (real runs only; additive merge).
  if (!testRun && model.nextState) {
    // mergeFields: each listed field is replaced whole (dates / marginByJob / history are whole maps; merge:true would keep stale keys).
    const statePayload = { ...model.nextState, lastRunAt: now.toISOString(), history: [{ date: model.meetingYmd, docId, docLink }, ...(Array.isArray(prevState && prevState.history) ? prevState.history : []).filter(h => !(h && h.date === model.meetingYmd))].slice(0, 26) };
    try { await db.doc("settings/strategyPrep").set(statePayload, { mergeFields: Object.keys(statePayload) }); }
    catch (e) { functions.logger.warn("strategyPrep state write failed", { error: e.message }); }
  }

  functions.logger.info("strategyPrep done", { docId, docLink, testRun, fallback, inputErrors, ...model.counts });
  return { ok: true, docId, docLink, fallback, counts: model.counts, inputErrors };
}

exports.strategyPrep = functions
  .runWith({ timeoutSeconds: 540, memory: "512MB", secrets: ["PLAN_INTAKE_GOOGLE_OAUTH"] })
  .pubsub.schedule("0 6 * * 5")
  .timeZone(TZ)
  .onRun(async () => { await stampAutoRun("friday", () => runStrategyPrep()); return null; });

// Manual test: a full real run that writes a "TEST — …" doc and does NOT advance state (no push either way).
exports.sendTestStrategyPrep = functions
  .runWith({ timeoutSeconds: 540, memory: "512MB", secrets: ["PLAN_INTAKE_GOOGLE_OAUTH"] })
  .https.onCall(async (data) => {
    requireAppKey(data);
    return await stampAutoRun("friday", () => runStrategyPrep({ testRun: true }), { test: true });
  });

// ─────────────────────────────────────────────────────────────
// SCHEDULED — Thursday 9:00 PM Mountain Time (SW v657, Koy 2026-11-19)
// Friday Strategy meeting prefill for /dashboard › Meetings › Friday Strategy. Same reads and the
// same pure model as the Friday doc (gatherStrategyInputs + strategyPrep.buildModel), turned into the
// meeting's rows by ./strategyMeeting.js and saved to meetings/strategy_<Friday>.prefill.
// Writes ONLY the prefill fields of that one meeting doc (mergeFields), so notes, edits, hides and
// action items typed in the meeting are never touched. Never advances settings/strategyPrep (the
// Friday 6 AM doc run owns that state), never writes a job, never touches Simpro.
// ─────────────────────────────────────────────────────────────
const strategyMeetingLib = require("./strategyMeeting.js");
async function runStrategyMeetingPrefill({ by = "Thursday prefill" } = {}) {
  const now = new Date();
  const G = await gatherStrategyInputs(now);
  if (G.fatal) {
    try { await sendToName("Koy", { title: "Friday Strategy prefill failed", body: G.fatal.message.slice(0, 120) }); } catch (e2) { /* nothing more to do */ }
    return { ok: false, error: G.fatal.message };
  }
  let totals = {};
  try { const t = await db.doc("settings/simproTotals").get(); totals = (t.exists && (t.data() || {}).byNo) || {}; }
  catch (e) { G.inputErrors.push(`simproTotals: ${String(e.message).slice(0, 80)}`); }
  const model = strategyLib.buildModel({ jobs: G.jobs, users: G.users, scheduleEntries: G.scheduleEntries, plannerDoc: G.plannerDoc, pto: G.pto, timeOffRequests: G.timeOffRequests,
    needs: G.needs, upcoming: G.upcoming, agentFindings: G.agentFindings, calendarEvents: G.calendarEvents, prevState: G.prevState, simproTotalsById: G.simproTotalsById, notesDoc: null, notesError: "not read", simproOk: G.simproOk, now });
  // v715: QCs to schedule. How long each has waited, from the job change log (job_events): QC status and phase moves.
  let qcSince = {};
  try {
    const ev = await db.collection("job_events").where("field", "in", ["qcStatus", "finishQcStatus", "roughStatus", "finishStatus", "finishStage"]).select("jobId", "kind", "field", "to", "at").get();
    qcSince = strategyMeetingLib.qcSinceFrom(ev.docs.map(d => d.data()));
  } catch (e) { G.inputErrors.push(`QC waiting times: ${String(e.message).slice(0, 80)}`); }
  const P = strategyMeetingLib.buildPrefill({ model, jobs: G.jobs, totals, now, qcSince });
  const at = now.toISOString();
  const prefill = { at, by, builtAt: P.builtAt, weekLabel: P.weekLabel, weekYmds: P.weekYmds, rows: P.rows, errors: [...P.errors, ...G.inputErrors].slice(0, 12), simproOk: G.simproOk !== false };
  await db.doc(`meetings/strategy_${P.meetingYmd}`).set({ type: "strategy", date: P.meetingYmd, prefill, prefill_at: at, updated_at: at }, { mergeFields: ["type", "date", "prefill", "prefill_at", "updated_at"] });
  const counts = Object.fromEntries(Object.entries(P.rows).map(([k, v]) => [k, v.length]));
  functions.logger.info("strategyMeetingPrefill done", { meeting: P.meetingYmd, by, counts, inputErrors: G.inputErrors });
  return { ok: true, meeting: P.meetingYmd, counts, errors: prefill.errors };
}

exports.strategyMeetingPrefill = functions
  .runWith({ timeoutSeconds: 540, memory: "512MB", secrets: ["PLAN_INTAKE_GOOGLE_OAUTH"] })
  .pubsub.schedule("0 21 * * 4")
  .timeZone(TZ)
  .onRun(async () => { await runStrategyMeetingPrefill(); return null; });

// "Prefill now" on the meeting page: an admin (name + live PIN) re-runs the same prefill for this Friday.
exports.refreshStrategyMeeting = functions
  .runWith({ timeoutSeconds: 540, memory: "512MB", secrets: ["PLAN_INTAKE_GOOGLE_OAUTH"] })
  .https.onCall(async (data) => {
    const user = await requireMember(data);
    const legacy = { admin: "admin", justin: "admin", jeromy: "manager", foreman: "standard", lead: "limited", crew: "limited" };
    if ((user.access || legacy[user.role] || "limited") !== "admin") throw new functions.https.HttpsError("permission-denied", "Only owners and admins can prefill the Friday Strategy meeting.");
    return await runStrategyMeetingPrefill({ by: String(user.name || "").trim() || "admin" });
  });

// Lead Meeting Prep (Tuesday 6 AM, runLeadMeetingPrep + leadMeetingPrep/sendTestLeadMeetingPrep)
// was RETIRED 2026-10-15 — foremanMeetingPrep (Tue 4 PM) is the one Wednesday-meeting pull.
// The PURE module ./leadMeetingPrep.js stays: foremanMeetingPrep builds its upcomingBoard
// (buildModel().upcoming) and shipped list (extractShipped) through it.
const leadPrepLib = require("./leadMeetingPrep.js");
// The repo is public, so foremanMeetingPrep reads FEATURES.md straight from GitHub
// (the function can't see the bundle's inlined copy).
const FEATURES_MD_RAW_URL = "https://raw.githubusercontent.com/koywilk/homestead-electric/main/FEATURES.md";

// ─────────────────────────────────────────────────────────────
// SCHEDULED — Tuesday 4:00pm Mountain Time
// Foreman + Lead Meeting Prep — fills the ONE running notes doc that is attached
// to the Wednesday 6:30 meeting. Runs Tuesday 4pm. Inserts the coming meeting's section at the top:
// action items carried from last week (unchecked only), open needs, this week's
// + next week's Simpro schedule, hours vs bid, inspections since last meeting,
// crew out, blank action items. Content comes from the PURE builder
// ./foremanMeetingPrep.js so a dry run renders byte-identical output.
// Data safety: read-only on Firestore (jobs, needs, crewPTO, upcoming_jobs) apart from the
// v542 run stamp (settings/autoDocRuns.weekly). The only write is a Docs API insert at index 1 of the notes doc —
// it never deletes or restyles existing text (updates are range-limited to the
// freshly inserted characters). Koy shares the doc Editor with
// <project>@appspot.gserviceaccount.com; unreadable ⇒ the carried section
// degrades to a note and the run still writes the rest.
// ─────────────────────────────────────────────────────────────
const foremanPrepLib = require("./foremanMeetingPrep.js");
// "Foreman + Lead Meeting — Weekly Notes" (Drive folder: Head of Residential — 90-Day Plan)
const FOREMAN_NOTES_DOC_ID = "1t7i3gFiLsWmb-htGleutCZFh6TXSAnNbqbq9_ma3e80";
// Crew filter — empty means EVERY job (Koy, 2026-09-21: "I'm over every single
// person, pull everything"). Put first names here to narrow it again.
const RES_CREW = [];

async function runForemanMeetingPrep({ testRun = false } = {}) {
  const now = new Date();
  const mtNow = new Date(now.toLocaleString("en-US", { timeZone: TZ }));
  const today = new Date(mtNow.getFullYear(), mtNow.getMonth(), mtNow.getDate());
  const monday = new Date(today); monday.setDate(today.getDate() - ((today.getDay() + 6) % 7));
  const nextFriday = new Date(monday); nextFriday.setDate(monday.getDate() + 11);
  const ymdOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const windowStart = ymdOf(monday), windowEnd = ymdOf(nextFriday);

  // 1 · Firestore reads (jobs + needs are wrapped {data:{...}}; settings docs are not).
  const [snap, needSnap, ptoSnap, upSnap] = await Promise.all([
    db.collection("jobs").get(),
    db.collection("needs").get(),
    db.doc("settings/crewPTO").get(),
    db.doc("settings/upcoming_jobs").get(),
  ]);
  const jobs = snap.docs.map(d => { const raw = d.data() || {}; return { id: d.id, ...(raw.data || {}), updated_at: raw.updated_at || "" }; }).filter(j => !isCommercialJob(j));   // Commercial mode: residential lead meeting
  const needs = needSnap.docs.map(d => { const raw = d.data() || {}; return { id: d.id, ...(raw.data || {}) }; });
  const pto = ptoSnap.exists ? (ptoSnap.data().list || []) : [];
  const upcomingRaw = upSnap.exists ? (upSnap.data().items || upSnap.data().list || []) : [];

  // 1b · "What shipped" (Training) uses the lead prep's FEATURES.md parser, read
  //      from GitHub like the lead prep does; failure ⇒ null ⇒ the section degrades.
  let featuresMd = null;
  try {
    const resp = await fetch(FEATURES_MD_RAW_URL, { signal: AbortSignal.timeout(15000) });
    if (resp.ok) featuresMd = await resp.text();
  } catch (e) { functions.logger.warn("foremanMeetingPrep FEATURES.md fetch error", { error: e.message }); }
  // Upcoming = every row on the app's Upcoming tab (as-is) PLUS the job-board
  // rows the lead prep computes (dated rough/finish starts, pipeline); the pure
  // builder de-dups by job name.
  const upcoming = upcomingRaw;
  let upcomingBoard = null, shipped = null;
  try { upcomingBoard = leadPrepLib.buildModel({ jobs, upcoming: upcomingRaw, pto: [], featuresMd: null, notesDoc: null, now }).upcoming; }
  catch (e) { functions.logger.warn("foremanMeetingPrep board upcoming build failed", { error: e.message }); }
  try { if (featuresMd) shipped = leadPrepLib.extractShipped(featuresMd, new Date(now.toLocaleString("en-US", { timeZone: TZ }))); }
  catch (e) { functions.logger.warn("foremanMeetingPrep shipped parse failed", { error: e.message }); }

  // 2 · Simpro schedule, this Monday → next Friday (same paging as the Friday Packet).
  let scheduleEntries = [];
  try {
    let page = 1;
    while (page <= 60) {
      const resp = await fetch(`${SIMPRO_BASE}/schedules/?pageSize=250&page=${page}`, { headers: { Authorization: `Bearer ${SIMPRO_TOKEN}` } });
      if (!resp.ok) { functions.logger.warn("foremanMeetingPrep simpro schedule page failed", { page, status: resp.status }); break; }
      const batch = await resp.json();
      if (!Array.isArray(batch) || batch.length === 0) break;
      scheduleEntries.push(...batch);
      if (batch.length < 250) break;
      page++;
    }
    scheduleEntries = scheduleEntries.filter(s => s && s.Date && s.Date >= windowStart && s.Date <= windowEnd);
  } catch (e) { functions.logger.warn("foremanMeetingPrep simpro schedule fetch error", { error: e.message }); scheduleEntries = []; }

  // 3 · Simpro margin + per-phase labor hours (rough / finish / extras cost centers)
  //     for active residential jobs, 5 jobs in flight at a time.
  const simproTotalsById = await (async () => {
    try {
      const wanted = [];
      const seen = new Set();
      // Active residential jobs + anything residential completed in the last 30 days.
      jobs.forEach(j => {
        if (!j || !j.name || j.type === "quote" || j.deleted) return;
        if (!foremanPrepLib.isResJob(j, RES_CREW)) return;
        const done = j.finishStatus === "complete" || parseInt(j.finishStage) === 100;
        if (done ? !foremanPrepLib.recentlyCompleted(j, today) : (j.archived || j.archivedAt)) return;
        const sn = j.simproNo ? String(j.simproNo).trim() : "";   // "1182 " (trailing space) 404'd every week
        if (sn && !seen.has(sn)) { seen.add(sn); wanted.push(sn); }
      });
      // No cap on the list (2026-09-29): the old `wanted.length < 90` guard
      // silently left the 10 newest jobs (Namjoshi, Oak Hill 5, Cox floor boxes…)
      // out of Hours vs bid once the board passed 90 Simpro jobs. The collector
      // now needs ~2 calls per section instead of one per cost center, so the
      // whole board is well inside the 540s budget.
      // simproReqWithRetry backs off on 429/5xx — the function hits Simpro far
      // faster than a laptop and tripped the rate limit with a plain fetch
      // (2026-09-21: 4 of 35 jobs came back). Three jobs in flight at a time.
      const getJson = async (path) => {
        const r = await simproReqWithRetry("GET", path);
        if (!r.ok) { functions.logger.warn("foremanMeetingPrep simpro miss", { path, status: r.status }); return null; }
        return r.data;
      };
      const totals = await foremanPrepLib.collectSimproHours(wanted, getJson, {
        concurrency: 3,
        onError: (sn, e) => functions.logger.warn("foremanMeetingPrep simpro job dropped", { simproNo: sn, error: e && e.message }),
      });
      functions.logger.info("foremanMeetingPrep simpro hours", { wanted: wanted.length, fetched: Object.keys(totals).length });
      return totals;
    } catch (e) { functions.logger.warn("foremanMeetingPrep simpro hours fetch error", { error: e.message }); return {}; }
  })();

  // 4 · Read the notes doc (last week's unchecked action items). Unreadable ⇒ null ⇒ section degrades.
  const docsAuth = new google.auth.GoogleAuth({ scopes: ["https://www.googleapis.com/auth/documents"] });
  const docs = google.docs({ version: "v1", auth: docsAuth });
  let lastActions = null;
  try {
    const res = await docs.documents.get({ documentId: FOREMAN_NOTES_DOC_ID });
    lastActions = foremanPrepLib.parseLastActions(res.data || null);
  } catch (e) { functions.logger.warn("foremanMeetingPrep notes doc read failed", { error: e.message }); }

  // 5 · Build + render (pure — no I/O inside).
  const model = foremanPrepLib.buildModel({ jobs, needs, pto, scheduleEntries, simproTotalsById, lastActions, upcoming, upcomingBoard, shipped, now, crew: RES_CREW });
  const lines = foremanPrepLib.renderLines(model);
  const requests = foremanPrepLib.docsRequests(lines, 1);

  // 6 · Insert at the top of the doc. Range-limited to the inserted text; nothing existing is touched.
  try {
    await docs.documents.batchUpdate({ documentId: FOREMAN_NOTES_DOC_ID, requestBody: { requests } });
  } catch (e) {
    functions.logger.error("foremanMeetingPrep docs insert failed", { error: e.message });
    await sendToName("Koy", { title: "⚠️ Foreman + Lead prep failed", body: `Docs write error: ${e.message.slice(0, 120)}` });
    return { ok: false, error: e.message };
  }

  const docLink = `https://docs.google.com/document/d/${FOREMAN_NOTES_DOC_ID}/edit`;

  // 7 · Weekly Lead Meeting doc (v536): the same section as its own Google Doc,
  //     Hours vs bid trimmed to jobs whose margin moved since last week. Never
  //     affects the notes-doc insert above; a failure is logged and reported.
  let weekly = null;
  try { weekly = await writeWeeklyLeadDoc(model, { testRun, docs, mtNow }); }
  catch (e) { functions.logger.error("weeklyLeadDoc failed", { error: e.message }); weekly = { error: e.message }; }

  await sendToName("Koy", {
    title: testRun ? "📝 Foreman + Lead notes (test) ready" : "📝 Foreman + Lead notes ready",
    body: `${model.heading} is at the top of the meeting doc` + (weekly && weekly.name ? ` · ${weekly.name} is in Drive (${weekly.moved} margin${weekly.moved === 1 ? "" : "s"} moved)` : weekly && weekly.error ? " · the Weekly Lead Meeting doc failed" : ""),
    jobId: "", section: "",
  });
  functions.logger.info("foremanMeetingPrep inserted", { docLink, testRun, weekly, ...model.counts });
  return { ok: true, docLink, weekly, counts: model.counts };
}

// Weekly Lead Meeting doc (v536) — Koy, 2026-10-13: "Yes, I want that every
// week" (the Oct 7 doc whose Hours vs bid showed only margins that moved).
// Pure logic in ./leadMeetingDoc.js; this does the I/O: margin history in the
// server-only meetingPrepState/leadMargins (closed to the app by the rules'
// catch-all), a new Google Doc in the Meeting Prep / Wednesday Lead Meeting folder (Shared Drive — the service
// account has no My Drive storage), filled with the same Docs requests as the
// notes doc. Test runs write the doc but never move the history.
const leadDocLib = require("./leadMeetingDoc.js");
async function writeWeeklyLeadDoc(model, { testRun, docs, mtNow }) {
  const ref = db.doc("meetingPrepState/leadMargins");
  const snap = await ref.get();
  const todayYmd = `${mtNow.getFullYear()}-${String(mtNow.getMonth() + 1).padStart(2, "0")}-${String(mtNow.getDate()).padStart(2, "0")}`;
  const { model: wm, history, moved, tracked } = leadDocLib.weeklyModel(model, snap.exists ? snap.data() : {}, todayYmd);
  const name = `Weekly Lead Meeting — ${leadDocLib.meetingYmd(model.heading) || todayYmd}${testRun ? " (test)" : ""}`;
  const auth = new google.auth.GoogleAuth({ scopes: ["https://www.googleapis.com/auth/drive.file"] });
  const drive = google.drive({ version: "v3", auth });
  const created = await drive.files.create({
    requestBody: { name, parents: [MEETING_PREP_FOLDERS.wednesday], mimeType: "application/vnd.google-apps.document" },
    fields: "id, webViewLink", supportsAllDrives: true,
  });
  const id = created.data.id;
  await docs.documents.batchUpdate({ documentId: id, requestBody: { requests: foremanPrepLib.docsRequests(foremanPrepLib.renderLines(wm), 1) } });
  if (!testRun) await ref.set(history);
  return { id, name, link: created.data.webViewLink || `https://docs.google.com/document/d/${id}/edit`, moved, tracked };
}

// ── Dashboard: newest automated doc per folder (v535) ──────────────────────
// Koy 2026-10-13: "make the folder cards open the latest doc." Read-only: lists
// the fixed folders in ./autoDocs.js (never a caller-supplied id) with the
// read-only Drive scope and returns the newest doc of each kind. The service
// account sees the Meeting Prep folders through the Shared Drive; a folder it isn't
// shared on lists as empty ({ error: "none" }) or fails ({ error: "no_access" }),
// and either way the card keeps opening the folder. Cached 10 minutes per instance.
const autoDocsLib = require("./autoDocs.js");
let _autoDocsCache = { at: 0, val: null };
exports.autoDocsLatest = functions.https.onCall(async (data) => {
  requireAppKey(data);
  if (_autoDocsCache.val && Date.now() - _autoDocsCache.at < 10 * 60 * 1000 && !(data && data.refresh === true)) return _autoDocsCache.val;
  const auth = new google.auth.GoogleAuth({ scopes: ["https://www.googleapis.com/auth/drive.readonly"] });
  const drive = google.drive({ version: "v3", auth });
  const lists = {};
  const out = { at: new Date().toISOString(), docs: {} };
  for (const src of autoDocsLib.AUTO_DOC_SOURCES) {
    if (!(src.folder in lists)) {
      try {
        const r = await drive.files.list({
          q: `'${src.folder}' in parents and trashed=false and mimeType='application/vnd.google-apps.document'`,
          orderBy: "createdTime desc", pageSize: 100,
          fields: "files(id,name,createdTime,modifiedTime,webViewLink)",
          supportsAllDrives: true, includeItemsFromAllDrives: true,
        });
        lists[src.folder] = r.data.files || [];
      } catch (e) {
        functions.logger.warn("autoDocsLatest list failed", { folder: src.folder, code: e.code, error: e.message });
        lists[src.folder] = { error: e.code === 403 || e.code === 404 ? "no_access" : "error" };
      }
    }
    const l = lists[src.folder];
    out.docs[src.key] = Array.isArray(l) ? (autoDocsLib.pickLatest(l, src.prefix) || { error: "none" }) : l;
  }
  _autoDocsCache = { at: Date.now(), val: out };
  return out;
});

exports.foremanMeetingPrep = functions
  .runWith({ timeoutSeconds: 540, memory: "512MB" })
  .pubsub.schedule("0 16 * * 2")
  .timeZone(TZ)
  .onRun(async () => { await stampAutoRun("weekly", () => runForemanMeetingPrep()); return null; });

// Manual trigger — a full real run any day so the pipeline can be verified
// without waiting for a Tuesday. Inserts a section like the scheduled run does.
exports.sendTestForemanMeetingPrep = functions
  .runWith({ timeoutSeconds: 540, memory: "512MB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    return await stampAutoRun("weekly", () => runForemanMeetingPrep({ testRun: true }), { test: true });
  });

// ─────────────────────────────────────────────────────────────
// DRIVE — shared helpers for auto-folder-create & nightly sync
// ─────────────────────────────────────────────────────────────

// Parent folder in Drive where every job's folder lives.
// Koy must share this folder with the service account
// (<project>@appspot.gserviceaccount.com) as Editor before deploy.
const JOBS_PARENT_FOLDER_ID = "1laC4udt1sBdV-_QUMzzbKJfD03q4_Ml3";

// Normalize a name for fuzzy matching (mirrors App.js namesMatch).
function _normalizeName(name) {
  return String(name || "").toLowerCase()
    .replace(/#\d+\s*[-–—]?\s*/g, "")
    .replace(/\b(plans|residence|home|house|electrical)\b/gi, "")
    .replace(/[^a-z0-9]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function _namesMatch(driveName, jobName) {
  const dn = _normalizeName(driveName);
  const jn = _normalizeName(jobName);
  if (!dn || !jn) return false;
  if (dn.includes(jn) || jn.includes(dn)) return true;
  const jobWords = jn.split(" ").filter(w => w.length > 2);
  if (jobWords.length > 0 && jobWords.every(w => dn.includes(w))) return true;
  return false;
}

// Build a Drive v3 client scoped to files this service account creates or is granted access to.
function _driveClient() {
  const auth = new google.auth.GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/drive.file"],
  });
  return google.drive({ version: "v3", auth });
}

// Build the folder name we'd create for a given job.
// Preferred: "#<simproNo> - <name>".  Fallback: "<name>".
function _jobFolderName(job) {
  const n = String(job.name || "").trim();
  const s = String(job.simproNo || "").trim();
  if (!n) return "";
  if (s) return `#${s} - ${n}`;
  return n;
}

// Guard: is this job ready for a Drive folder?
// - Has a usable name (not placeholder)
// - Not a quote
// - Doesn't already have a driveFolderId
function _needsDriveFolder(job) {
  if (job.projectGroupId) return false; // Projects (spec 2026-10-15): a building's folder is made INSIDE its project folder (Phase 2), never at the top level
  const name = String(job.name || "").trim();
  if (!name || name.length < 3) return false;
  if (/^(new job|untitled|unnamed|test)$/i.test(name)) return false;
  if (job.type === "quote") return false;
  if (job.driveFolderId) return false;
  return true;
}

// ─────────────────────────────────────────────────────────────
// FIRESTORE TRIGGER — jobs/{jobId} onWrite
// Auto-create a Drive folder when a job first appears (or is
// promoted from quote) without a driveFolderId.
// Idempotent: after folder is created, driveFolderId is set,
// so the next onWrite exits early.
// Read-only on everything except the single job doc it wrote.
// ─────────────────────────────────────────────────────────────

exports.ensureJobDriveFolder = functions.firestore
  .document("jobs/{jobId}")
  .onWrite(async (change, context) => {
    const jobId = context.params.jobId;
    if (!change.after.exists) return null; // job was deleted
    const after = change.after.data()?.data || {};

    if (!_needsDriveFolder(after)) return null;

    // Try to match an existing folder in the parent before creating a new one.
    // This handles the case where Koy already made the folder by hand.
    let folderId = "";
    let folderName = "";
    let createdNew = false;

    try {
      const drive = _driveClient();

      // 1. List candidate folders in the parent.
      const listRes = await drive.files.list({
        q: `'${JOBS_PARENT_FOLDER_ID}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`,
        fields: "files(id,name)",
        pageSize: 200,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      });
      const existing = (listRes.data.files || []).filter(f => _namesMatch(f.name, after.name));

      if (existing.length === 1) {
        folderId   = existing[0].id;
        folderName = existing[0].name;
      } else if (existing.length === 0) {
        // No matching folder yet. Do NOT create one here. This trigger
        // fires on EVERY save to a job doc — including while the name is
        // still being typed — so auto-creating produced folders named
        // after a half-typed job name. Folder creation is now manual via
        // the "Create Drive folder" button (createJobDriveFolder callable).
        // This branch stays link-only: it still auto-links a folder Koy
        // made by hand, which is never wrong.
        return null;
      } else {
        // Ambiguous — bail out and let human review resolve.
        functions.logger.info("ensureJobDriveFolder ambiguous match", {
          jobId, name: after.name, candidates: existing.map(e => e.name),
        });
        return null;
      }
    } catch (e) {
      functions.logger.error("ensureJobDriveFolder failed", { jobId, error: e.message });
      return null;
    }

    if (!folderId) return null;

    // Persist the ID to the job doc.  Dotted path preserves the rest of data.
    try {
      await change.after.ref.update({
        "data.driveFolderId": folderId,
        updated_at: new Date().toISOString(), // ISO string, NOT a Timestamp: firestore.rules require `updated_at is string`, and the client baseline guard String()-compares it (H7).
      });
    } catch (e) {
      functions.logger.error("ensureJobDriveFolder failed to save folderId", {
        jobId, folderId, error: e.message,
      });
      return null;
    }

    await sendToName(isCommercialJob(after) ? await commHeadName() : "Koy", {
      title: createdNew ? "📁 Drive Folder Created" : "📁 Drive Folder Linked",
      body:  `${after.name} → ${folderName}`,
      jobId, section: "Job Info",
    });

    functions.logger.info("ensureJobDriveFolder done", {
      jobId, name: after.name, folderId, folderName, createdNew,
    });
    return null;
  });

// ─────────────────────────────────────────────────────────────
// SCHEDULED — Nightly Drive sync (3am Mountain Time)
// Catch any jobs still missing a driveFolderId — match-existing
// or create-new, same logic as ensureJobDriveFolder but as a
// batch backstop.  Summary push to Koy.
// Read-only on jobs except for the driveFolderId field.
// ─────────────────────────────────────────────────────────────

exports.nightlyDriveSync = functions.pubsub
  .schedule("0 3 * * *")
  .timeZone(TZ)
  .onRun(async () => {
    let driveFolders = [];
    try {
      const drive = _driveClient();
      const listRes = await drive.files.list({
        q: `'${JOBS_PARENT_FOLDER_ID}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`,
        fields: "files(id,name)",
        pageSize: 500,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      });
      driveFolders = listRes.data.files || [];
    } catch (e) {
      functions.logger.error("nightlyDriveSync: list folders failed", { error: e.message });
      await sendToName("Koy", {
        title: "⚠️ Nightly Drive Sync Failed",
        body:  `Could not list Drive folders: ${e.message.slice(0, 120)}`,
      });
      return null;
    }

    const jobsSnap = await db.collection("jobs").get();
    const jobs = jobsSnap.docs
      .map(d => ({ id: d.id, ref: d.ref, data: d.data()?.data || {} }))
      .filter(j => j.data && j.data.name);

    const linked   = [];
    const created  = [];
    const ambiguous = [];
    const errors   = [];

    for (const j of jobs) {
      if (!_needsDriveFolder(j.data)) continue;

      const matches = driveFolders.filter(f => _namesMatch(f.name, j.data.name));

      try {
        if (matches.length === 1) {
          await j.ref.update({
            "data.driveFolderId": matches[0].id,
            updated_at: new Date().toISOString(), // ISO string, NOT a Timestamp: firestore.rules require `updated_at is string`, and the client baseline guard String()-compares it (H7).
          });
          linked.push({ job: j.data.name, folder: matches[0].name });
        } else if (matches.length === 0) {
          // No matching folder — leave it. Auto-creation is intentionally
          // disabled (here and in ensureJobDriveFolder) so a job never gets
          // a folder named after an unfinished name. Folders are created
          // deliberately via the manual "Create Drive folder" button.
          // This sweep stays link-only as a backstop for hand-made folders.
        } else {
          ambiguous.push({ job: j.data.name, folders: matches.map(m => m.name) });
        }
      } catch (e) {
        errors.push({ job: j.data.name, error: e.message });
        functions.logger.warn("nightlyDriveSync: per-job failure", {
          job: j.data.name, error: e.message,
        });
      }
    }

    functions.logger.info("nightlyDriveSync summary", {
      linked:    linked.length,
      created:   created.length,
      ambiguous: ambiguous.length,
      errors:    errors.length,
    });

    // Only notify if something changed or needs attention.
    const acted = linked.length + created.length + ambiguous.length + errors.length;
    if (acted > 0) {
      const parts = [];
      if (linked.length)    parts.push(`linked ${linked.length}`);
      if (created.length)   parts.push(`created ${created.length}`);
      if (ambiguous.length) parts.push(`${ambiguous.length} ambiguous`);
      if (errors.length)    parts.push(`${errors.length} errors`);
      await sendToName("Koy", {
        title: "🗂️ Nightly Drive Sync",
        body:  parts.join(" · "),
      });
    }

    return null;
  });

// ─────────────────────────────────────────────────────────────
// CALLABLE — createJobDriveFolder
// Manually create (or link to an existing) Drive folder for a job.
// Triggered by the "Create Drive folder" button on Job Info, so the
// folder is only ever made once the name is final — no more folders
// named after a half-typed job name.
// Idempotent: if the job already has a driveFolderId, returns it.
// Prefers an existing hand-made folder before creating a new one.
// Read-only on Drive except the one folder it creates; writes only the
// single job's driveFolderId.
// ─────────────────────────────────────────────────────────────
exports.createJobDriveFolder = functions.https.onCall(async (data, context) => {
    requireAppKey(data);
  const jobId = String((data && data.jobId) || "").trim();
  if (!jobId) {
    throw new functions.https.HttpsError("invalid-argument", "Missing jobId");
  }

  const ref  = db.collection("jobs").doc(jobId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new functions.https.HttpsError("not-found", "Job not found");
  }

  const job = snap.data()?.data || {};
  if (job.driveFolderId) {
    return { folderId: job.driveFolderId, alreadyLinked: true };
  }

  const name = String(job.name || "").trim();
  if (!name || name.length < 3) {
    throw new functions.https.HttpsError("failed-precondition", "Give the job a name first.");
  }

  let folderId = "", folderName = "", createdNew = false;
  try {
    const drive = _driveClient();

    // Prefer an existing hand-made folder before creating a new one.
    const listRes = await drive.files.list({
      q: `'${JOBS_PARENT_FOLDER_ID}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`,
      fields: "files(id,name)",
      pageSize: 200,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    const existing = (listRes.data.files || []).filter(f => _namesMatch(f.name, name));

    if (existing.length >= 1) {
      folderId   = existing[0].id;
      folderName = existing[0].name;
    } else if (job.type === "quote") {
      // HQ makes every quote's folder in _Quotes (Josh, 2026-12-14: "stops making
      // its own quote folders"). The app links it (linkQuoteFolder) and never makes one.
      throw new functions.https.HttpsError("failed-precondition",
        `HQ makes quote folders now. Quote #${String(job.simproQuoteNo || "").trim() || "?"}'s folder isn't in _Quotes yet. Try again in an hour.`);
    } else {
      const wantName = _jobFolderName(job);
      const createRes = await drive.files.create({
        requestBody: {
          name:     wantName,
          parents:  [JOBS_PARENT_FOLDER_ID],
          mimeType: "application/vnd.google-apps.folder",
        },
        fields: "id,name",
        supportsAllDrives: true,
      });
      folderId   = createRes.data.id || "";
      folderName = createRes.data.name || wantName;
      createdNew = true;
    }
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    functions.logger.error("createJobDriveFolder drive error", { jobId, error: e.message });
    throw new functions.https.HttpsError("internal", e.message || "Drive request failed");
  }

  if (!folderId) {
    throw new functions.https.HttpsError("internal", "Could not create the Drive folder.");
  }

  try {
    await ref.update({
      "data.driveFolderId": folderId,
      updated_at: new Date().toISOString(), // ISO string, NOT a Timestamp: firestore.rules require `updated_at is string`, and the client baseline guard String()-compares it (H7).
    });
  } catch (e) {
    functions.logger.error("createJobDriveFolder save error", { jobId, folderId, error: e.message });
    throw new functions.https.HttpsError("internal", "Folder made but couldn't save the link — paste it manually.");
  }

  functions.logger.info("createJobDriveFolder done", { jobId, name, folderId, folderName, createdNew });
  return { folderId, folderName, createdNew };
});

// ─────────────────────────────────────────────────────────────
// CALLABLE — getFieldinkOrgKey  (KC1 stage-B fleet provisioning)
// CREW-LINK-CC-SIDE-SPEC item 2 / ORG_MEMBERSHIP_CC_SIDE_HANDOFF-2026-07-29.
// Returns the 32-hex value of fieldink.editorkey.json from the company Drive
// so every logged-in browser self-provisions its field-ink org membership
// (the client caches it in localStorage; _getOrgKey in src/App.js calls this
// only when that cache is empty). The key must NEVER ship in the CRA bundle
// (REACT_APP_* is inlined into publicly downloadable JS) and this app's
// Firestore is world-readable — the Drive file is the one store both apps
// already share, so FieldInk's key-mint/rotation flow stays the single
// source of truth and a rotation propagates here with zero deploys.
//
// ONE-TIME OPS PREREQUISITE: share fieldink.editorkey.json (or its parent
// FieldInk Data folder) with this project's service account
// (homestead-electric@appspot.gserviceaccount.com) as Viewer. Until then
// this returns not-found and devices stay on per-device _hsSetOrgKey.
//
// Mirrors FieldInk's own reader (src/utils/drive.js ensureEditorKey): by-name
// search across ALL drives; if a first-mint race ever left TWO files, pick
// the lexicographically-smallest file id so every reader converges on the
// SAME key; JSON shape is { key: "<32-hex>" }. Uses drive.readonly — the
// drive.file scope of _driveClient() cannot see files this service account
// didn't create. Never logs the key VALUE; logs WHO fetched it.
// ─────────────────────────────────────────────────────────────
// The key file's Drive id. NOT a secret (it's an id, not the key — same posture
// as JOBS_PARENT_FOLDER_ID above); used only as a FALLBACK when the by-name
// search comes up empty. Verified 2026-08-19: the file lives in a SHARED DRIVE
// and this service account is on its ACL as reader.
const FIELDINK_ORG_KEY_FILE_ID = "1UyEgBdNtggtkVCMaHegk3sVz8lUYYhZD";
let _fiOrgKeyCache = { key: "", at: 0 };
exports.getFieldinkOrgKey = functions.https.onCall(async (data) => {
  requireAppKey(data);
  // Identity leg of the gate: _appKey proves "the app", `by` names the
  // logged-in user for the audit log. Client-asserted (this app has no
  // Firebase Auth to verify against — see the requireAppKey note at the top),
  // but it keeps the key off never-logged-in browsers and makes every issue
  // of the secret attributable in the function logs.
  const by   = String((data && data.by)   || "").trim().slice(0, 60);
  const byId = String((data && data.byId) || "").trim().slice(0, 120);
  if (!by) {
    throw new functions.https.HttpsError("permission-denied", "Log in to the app first — the org key is only issued to identified users.");
  }
  const wantFresh = !!(data && data.refresh === true); // key-rotation path: client refresh bypasses this cache too
  if (!wantFresh && _fiOrgKeyCache.key && (Date.now() - _fiOrgKeyCache.at) < 10 * 60 * 1000) {
    functions.logger.info("getFieldinkOrgKey issued (memory cache)", { by, byId });
    return { key: _fiOrgKeyCache.key };
  }
  try {
    const auth = new google.auth.GoogleAuth({
      scopes: ["https://www.googleapis.com/auth/drive.readonly"],
    });
    const drive = google.drive({ version: "v3", auth });
    const listRes = await drive.files.list({
      q: "name='fieldink.editorkey.json' and trashed=false",
      fields: "files(id)",
      pageSize: 10,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      // Observed in prod 2026-08-19: without corpora the by-name search returns
      // EMPTY for this service account (logs showed viaName:false on every
      // call) because the key file lives in a Shared Drive and the default
      // corpus is the SA's own. allDrives is the documented fix.
      corpora: "allDrives",
    });
    const files = (listRes.data && listRes.data.files) || [];
    // Deterministic winner on duplicates — the SAME rule as FieldInk's reader,
    // so both apps converge on one key no matter which file they saw first.
    const named = files.length ? files.reduce((a, b) => (a.id <= b.id ? a : b)).id : "";
    // A global by-name list is the one step here that shared-drive scoping can
    // quietly return empty for, so fall back to the known id. Fallback ONLY on
    // an empty name search: a re-minted key (new id, same name) is still found
    // by name first, so this can never serve a stale key over a live one.
    const fileId = named || FIELDINK_ORG_KEY_FILE_ID;
    const shareHint = "fieldink.editorkey.json is not readable by the app's service account (homestead-electric@appspot.gserviceaccount.com) — share the file, or its FieldInk Data folder, with it as Viewer.";
    // Serving via the PINNED id means the by-name search couldn't see the file.
    // Confirm the pinned file is still the live key file before trusting it:
    // if FieldInk re-mints the key as a NEW file, a blind read of the old id
    // would hand every browser a dead key with no way to notice. Fail loudly
    // instead — clients then keep their cached key and log a warning.
    if (!named) {
      let meta;
      try {
        meta = await drive.files.get({ fileId, fields: "name,trashed", supportsAllDrives: true });
      } catch (e) {
        throw new functions.https.HttpsError("not-found", shareHint);
      }
      const m = (meta && meta.data) || {};
      if (m.trashed || String(m.name || "") !== "fieldink.editorkey.json") {
        throw new functions.https.HttpsError("failed-precondition",
          "The pinned org-key file is trashed or renamed — the key was probably re-minted. Point FIELDINK_ORG_KEY_FILE_ID (functions/index.js) at the new file id.");
      }
    }
    let getRes;
    try {
      getRes = await drive.files.get({ fileId, alt: "media", supportsAllDrives: true });
    } catch (e) {
      if (!named) throw new functions.https.HttpsError("not-found", shareHint);
      throw e; // found by name but unreadable → surfaces as unavailable below
    }
    let body = getRes.data;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = null; } }
    const key = (body && typeof body.key === "string") ? body.key.trim() : "";
    if (key.length < 16) {
      throw new functions.https.HttpsError("failed-precondition", "fieldink.editorkey.json was read but carries no usable key value.");
    }
    _fiOrgKeyCache = { key, at: Date.now() };
    functions.logger.info("getFieldinkOrgKey issued (Drive read)", { by, byId, fileId, viaName: !!named });
    return { key };
  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    functions.logger.error("getFieldinkOrgKey drive error", { by, error: e.message });
    throw new functions.https.HttpsError("unavailable", "Could not read the org key from Drive: " + e.message);
  }
});

// ─────────────────────────────────────────────────────────────
// CALLABLE — sendTestNotification
// Fires a test push to every token registered for the caller's user record.
// Also reports how many tokens are currently registered and how many were
// pruned as dead. Used by the "Send Test Notification" button in Settings
// to verify iOS/Android delivery end-to-end.
// ─────────────────────────────────────────────────────────────
exports.sendTestNotification = functions.https.onCall(async (data, context) => {
    requireAppKey(data);
  const userId = (data && data.userId) || "";
  if (!userId) {
    throw new functions.https.HttpsError("invalid-argument", "userId is required");
  }

  const users = await getUsers();
  const user  = users.find(u => u.id === userId || u.name === userId);
  if (!user) {
    throw new functions.https.HttpsError("not-found", `No user matching ${userId}`);
  }

  const before = getTokens(user);
  if (before.length === 0) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "No FCM tokens registered for this user. Grant notification permission on this device first."
    );
  }

  // Grab the first available job to use as the deep-link target. Falls back
  // to no jobId if the jobs collection is empty.
  let jobId   = "";
  let jobName = "";
  try {
    const jobsSnap = await db.collection("jobs").limit(1).get();
    if (!jobsSnap.empty) {
      const jobDoc = jobsSnap.docs[0];
      jobId   = jobDoc.id;
      jobName = (jobDoc.data()?.data?.name) || "";
    }
  } catch (e) {
    functions.logger.warn("sendTestNotification: failed to fetch sample job", { error: e.message });
  }

  const notif = {
    title:   "🧪 Homestead Test Notification",
    body:    jobName ? `Tap to open ${jobName}` : "Tap to open the app.",
    jobId,
    section: "",
  };

  // Full production path: inbox record first, then push to every device, then
  // the outcome recorded on the record. deliver() prunes dead tokens itself,
  // so we re-fetch tokens after to compute what's left.
  const result = await deliver(user, { ...notif, category: "test", priority: "high" });

  // Re-read the user record to find out what survived.
  const afterUsers = await getUsers();
  const afterUser  = afterUsers.find(u => u.id === userId || u.name === userId);
  const after      = afterUser ? getTokens(afterUser) : [];
  const pruned     = before.filter(t => !after.includes(t)).length;

  return {
    sent:      before.length,
    pruned,
    remaining: after.length,
    jobId,
    jobName,
    status: result && result.status,
    nid: result && result.nid,
  };
});


// ─── Auto-approve COs from Simpro quote stage ─────────────────────────────────
// Watches Simpro project quotes (entered as the Quote # on each CO) and flips
// the CO's status in the APP to approved/denied. Read-only against Simpro —
// never writes a single byte back to Simpro.
//
// Authoritative signal is the quote's **Status.Name** (the colored status label
// in Simpro), NOT its Stage. Stage flips to "Approved" early in the quote
// lifecycle and is NOT customer approval — trusting it mass-approved every CO
// on 2026-06-09. Status.Name is the human-meaningful workflow label and is the
// reliable signal on this tenant (confirmed by Koy 2026-06-09):
//
//   Status.Name "Quote - Convert to Job"        → CO "approved" (customer accepted)
//   Status.Name "Quote - Archive Quote"         → CO "denied"   (customer declined / killed)
//   Status.Name "Quote: Sent, Pending Response" → CO "pending"  (sent, awaiting; auto-marks sent if still needs_sending)
//   anything else / unknown                     → no-op + logged so we can learn new labels
//
// SAFETY — why this can't wrongly kill a live CO:
//   • Only COs currently "needs_sending" or "pending" are eligible. Once a CO
//     is approved/scheduled/completed/converted/denied, the sync ignores it
//     forever.
//   • "approved"/"denied" only fire on the explicit accept/archive label — not
//     on a vague stage — so a sent-but-unanswered quote stays pending.
//   • Writes go through a per-job Firestore transaction that re-reads the live
//     doc and only rewrites data.changeOrders, matching COs by id. Concurrent
//     field edits to other COs (or other job fields) are preserved.
//   • Each flip is stamped (coStatusSource:"simpro" + label + timestamp) so the
//     origin of every auto-change is auditable and reversible.
const SIMPRO_STATUS_TO_CO = (statusName) => {
  const s = String(statusName || "").trim().toLowerCase();
  if (s === "quote - convert to job")        return "approved";
  if (s === "quote - archive quote")         return "denied";
  if (s === "quote: sent, pending response") return "pending";
  return null; // any other label → leave the CO alone
};
const CO_ELIGIBLE_FOR_SIMPRO_FLIP = (coStatus) => {
  const cur = String(coStatus || "needs_sending");
  return cur === "needs_sending" || cur === "pending";
};

exports.scheduledSimproCoStatusSync = functions
  .runWith({ timeoutSeconds: 540, memory: "512MB" })
  .pubsub.schedule("0 * * * *") // top of every hour
  .timeZone("America/Denver")
  .onRun(async () => {
    const db = admin.firestore();
    const nowIso = new Date().toISOString();

    // KILL SWITCH — DISABLED 2026-06-09. Simpro quote "Stage" is NOT a reliable
    // customer-approval signal on this tenant: Stage reads "Approved" early in the
    // quote lifecycle, so this auto-approved nearly every eligible CO. Off by
    // default; the function stays deployed (no-op) so its schedule + history
    // remain. To re-enable once a trustworthy signal exists, set
    // settings/simproCoSyncStatus.enabled = true.
    const cfgSnap = await db.doc("settings/simproCoSyncStatus").get().catch(() => null);
    const enabled = !!(cfgSnap && cfgSnap.exists && cfgSnap.data() && cfgSnap.data().enabled === true);
    if (!enabled) {
      functions.logger.warn("scheduledSimproCoStatusSync: DISABLED (Stage signal unreliable) — no-op until settings/simproCoSyncStatus.enabled=true");
      await db.doc("settings/simproCoSyncStatus").set(
        { lastRunAt: nowIso, disabled: true, flipped: 0 },
        { merge: true }
      ).catch(() => {});
      return null;
    }

    const jobsSnap = await db.collection("jobs").get();

    // 1. Collect every eligible CO that carries a quote #. Shape per item:
    //    { jobId, coId, quoteNo, currentStatus }
    const targets = [];
    const quoteNos = new Set();
    jobsSnap.forEach((docSnap) => {
      const d = docSnap.data() || {};
      const job = d.data || d;
      if (job.archived) return; // skip archived jobs
      const cos = Array.isArray(job.changeOrders) ? job.changeOrders : [];
      cos.forEach((co) => {
        if (!co || typeof co !== "object") return;
        const quoteNo = String(co.quoteNumber || "").trim();
        if (!quoteNo) return;
        if (!CO_ELIGIBLE_FOR_SIMPRO_FLIP(co.coStatus)) return;
        targets.push({
          jobId: docSnap.id,
          coId: co.id,
          quoteNo,
          currentStatus: co.coStatus || "needs_sending",
        });
        quoteNos.add(quoteNo);
      });
    });

    if (targets.length === 0) {
      functions.logger.info("scheduledSimproCoStatusSync: no eligible COs", {
        totalJobs: jobsSnap.size,
      });
      await db.doc("settings/simproCoSyncStatus").set(
        { lastRunAt: nowIso, eligibleCOs: 0, quotesChecked: 0, flipped: 0 },
        { merge: true }
      );
      return null;
    }

    // 2. Fetch each unique quote's Stage once (dedupe → fewer Simpro calls).
    //    Concurrency cap 3 — Simpro rate-limits ~60 req/min per token.
    const uniqueNos = Array.from(quoteNos);
    const stageByQuote = {}; // quoteNo → { stage, statusName, ok }
    const lookups = await _pLimit(
      uniqueNos.map((qn) => async () => {
        const r = await simproReqWithRetry(
          "GET",
          `/quotes/${encodeURIComponent(qn)}`
        );
        if (r.ok && r.data && typeof r.data === "object") {
          return {
            qn,
            stage: r.data.Stage ?? null,
            statusName: (r.data.Status && r.data.Status.Name) || null,
            ok: true,
          };
        }
        return { qn, stage: null, statusName: null, ok: false, status: r.status };
      }),
      3
    );
    lookups.forEach((l) => {
      if (l && l.qn) stageByQuote[l.qn] = l;
    });

    // 3. Decide the flip for each eligible CO. Group changes by job.
    const changesByJob = {}; // jobId → [{ coId, newStatus, stage }]
    const unknownStages = []; // for logging — stages we didn't recognize
    const lookupFailures = [];
    targets.forEach((t) => {
      const info = stageByQuote[t.quoteNo];
      if (!info || !info.ok) {
        lookupFailures.push({ quoteNo: t.quoteNo, jobId: t.jobId });
        return;
      }
      const mapped = SIMPRO_STATUS_TO_CO(info.statusName);
      if (mapped === null) {
        // Unrecognized status label — log so we can learn/extend the mapping.
        unknownStages.push({ quoteNo: t.quoteNo, statusName: info.statusName, stage: info.stage });
        return;
      }
      if (mapped === t.currentStatus) return; // already there — no write
      (changesByJob[t.jobId] = changesByJob[t.jobId] || []).push({
        coId: t.coId,
        newStatus: mapped,
        statusLabel: info.statusName,
      });
    });

    // 4. Apply per job inside a transaction (re-reads live doc, preserves
    //    concurrent edits, rewrites only data.changeOrders).
    const jobIds = Object.keys(changesByJob);
    let flipped = 0;
    const flips = [];
    for (const jobId of jobIds) {
      const wanted = changesByJob[jobId];
      const ref = db.collection("jobs").doc(jobId);
      try {
        const applied = await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (!snap.exists) return [];
          const d = snap.data() || {};
          const job = d.data || {};
          const cos = Array.isArray(job.changeOrders) ? job.changeOrders : [];
          const localFlips = [];
          const nextCOs = cos.map((co) => {
            if (!co || typeof co !== "object") return co;
            const want = wanted.find((w) => w.coId === co.id);
            if (!want) return co;
            // Re-check eligibility on the LIVE doc — a human may have already
            // flipped it since we scanned. Never override a non-eligible CO.
            if (!CO_ELIGIBLE_FOR_SIMPRO_FLIP(co.coStatus)) return co;
            if ((co.coStatus || "needs_sending") === want.newStatus) return co;
            localFlips.push({
              coId: co.id,
              from: co.coStatus || "needs_sending",
              to: want.newStatus,
              statusLabel: want.statusLabel,
            });
            return {
              ...co,
              coStatus: want.newStatus,
              coStatusSource: "simpro",
              coStatusSyncedStatus: want.statusLabel,
              coStatusSyncedAt: nowIso,
            };
          });
          if (localFlips.length === 0) return [];
          tx.update(ref, { "data.changeOrders": nextCOs });
          return localFlips;
        });
        if (applied.length) {
          flipped += applied.length;
          flips.push({ jobId, changes: applied });
        }
      } catch (e) {
        functions.logger.error("scheduledSimproCoStatusSync: job txn failed", {
          jobId,
          error: e.message,
        });
      }
    }

    const summary = {
      lastRunAt: nowIso,
      eligibleCOs: targets.length,
      quotesChecked: uniqueNos.length,
      flipped,
      approvedFlips: flips.reduce(
        (s, f) => s + f.changes.filter((c) => c.to === "approved").length,
        0
      ),
      deniedFlips: flips.reduce(
        (s, f) => s + f.changes.filter((c) => c.to === "denied").length,
        0
      ),
      lookupFailures: lookupFailures.length,
      unknownStages,
    };
    functions.logger.info("scheduledSimproCoStatusSync: complete", {
      ...summary,
      flips,
    });
    await db.doc("settings/simproCoSyncStatus").set(summary, { merge: true });
    return null;
  });

// ─────────────────────────────────────────────────────────────
// SCHEDULED — Notification inbox prune (Sundays 3am MT)
// Deletes inbox items older than 30 days so the notifications
// collection can't grow unbounded. Iterates the team list and
// queries each user's items subcollection directly (collection-
// scope query — no collection-group index needed).
// v514: office messages (broadcastId) are the My Day → Messages
// history, so they're kept a year (ND.isPrunable). The query
// pages past them in createdAt order, so kept items can never
// fill the 400-doc window and stall the cleanup behind them.
// ─────────────────────────────────────────────────────────────
exports.notifInboxPrune = functions.pubsub
  .schedule("0 3 * * 0")
  .timeZone(TZ)
  .onRun(async () => {
    const users = await getUsers();
    const now = Date.now();
    const cutoff = new Date(now - ND.INBOX_KEEP_DAYS * 86400000).toISOString();
    let deleted = 0, kept = 0;
    for (const u of users) {
      const key = inboxKeyOf(u);
      if (!key) continue;
      const col = db.collection("notifications").doc(key).collection("items");
      let last = null;
      for (let page = 0; page < 25; page++) {
        let qy = col.where("createdAt", "<", cutoff).orderBy("createdAt").limit(400);
        if (last) qy = qy.startAfter(last);
        const snap = await qy.get();
        if (snap.empty) break;
        const gone = snap.docs.filter(d => ND.isPrunable(d.data(), now));
        if (gone.length) {
          const batch = db.batch();
          gone.forEach(d => batch.delete(d.ref));
          await batch.commit();
          deleted += gone.length;
        }
        kept += snap.size - gone.length;
        if (snap.size < 400) break;
        last = snap.docs[snap.docs.length - 1];
      }
    }
    functions.logger.info("[notifInboxPrune] ran", { deleted, keptOfficeMessages: kept });
    return null;
  });


// ─────────────────────────────────────────────────────────────
// NIGHTLY FIRESTORE BACKUP — Cougar Moon insurance (2026-07-06)
// The punch-list data loss was unrecoverable because there was no
// server-side history. This snapshots every user-generated collection
// to Cloud Storage every night at 1:00 AM MT, gzipped, keeping 30
// days. READ-ONLY on Firestore data collections — the only Firestore
// write is a small status stamp to settings/backupStatus so the app
// (and Koy) can see the last successful run.
//
// Restore path: download backups/firestore-YYYY-MM-DD.json.gz from the
// Firebase console → Storage, gunzip, then restore jobs via the in-app
// "restore from file" tool or __HE_RESTORE in the DevTools console.
// ─────────────────────────────────────────────────────────────
const BACKUP_COLLECTIONS = ["jobs","settings","manualTasks","needs","quoteWalks","suggestions","homeowner_requests","dash_history"];   // v626 ship 2: + the dashboard's daily history
const BACKUP_KEEP_DAYS = 30;

async function _runFirestoreBackup(trigger) {
  const zlib = require("zlib");
  const bucket = admin.storage().bucket();
  const startedAt = new Date();
  const stamp = startedAt.toLocaleDateString("en-CA", { timeZone: TZ }); // YYYY-MM-DD
  const out = { createdAt: startedAt.toISOString(), trigger: trigger || "scheduled", collections: {} };
  let docCount = 0;
  for (const coll of BACKUP_COLLECTIONS) {
    const snap = await db.collection(coll).get();
    const docsOut = {};
    snap.forEach(d => { docsOut[d.id] = d.data(); docCount++; });
    out.collections[coll] = docsOut;
  }
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(out)));
  const path = `backups/firestore-${stamp}.json.gz`;
  await bucket.file(path).save(gz, { contentType: "application/gzip", resumable: false });
  // Prune anything older than BACKUP_KEEP_DAYS.
  const [files] = await bucket.getFiles({ prefix: "backups/firestore-" });
  const cutoff = Date.now() - BACKUP_KEEP_DAYS * 24 * 60 * 60 * 1000;
  let pruned = 0;
  for (const f of files) {
    const created = new Date(f.metadata.timeCreated).getTime();
    if (created < cutoff) { try { await f.delete(); pruned++; } catch(e) { functions.logger.warn("[backup] prune failed", f.name, e.message); } }
  }
  const status = { lastRunAt: new Date().toISOString(), ok: true, file: path, docCount, bytes: gz.length, pruned, trigger: trigger || "scheduled" };
  await db.doc("settings/backupStatus").set(status);
  functions.logger.info("[nightlyFirestoreBackup] done", status);
  return status;
}

exports.nightlyFirestoreBackup = functions
  .runWith({ memory: "1GB", timeoutSeconds: 540 })
  .pubsub.schedule("0 1 * * *")
  .timeZone(TZ)
  .onRun(async () => {
    try { return await _runFirestoreBackup("scheduled"); }
    catch (e) {
      functions.logger.error("[nightlyFirestoreBackup] FAILED", e.message);
      try { await db.doc("settings/backupStatus").set({ lastRunAt: new Date().toISOString(), ok: false, error: e.message }); } catch(_){}
      // Push Koy — a 1am failure is otherwise silent until someone opens the
      // app and sees the backup banner. Scheduled runs only; runBackupNow is
      // a human-triggered callable whose rejection surfaces in the UI that
      // called it. sendToName/deliver swallow their own errors, so this can
      // neither mask nor amplify the original failure — throw e still runs.
      await sendToName("Koy", {
        title: "⚠️ Nightly Backup Failed",
        body:  `Firestore backup didn't complete: ${String(e.message||e).slice(0, 120)}`,
      });
      throw e;
    }
  });

// Manual trigger so Koy can run + verify a backup immediately after deploy.
exports.runBackupNow = functions
  .runWith({ memory: "1GB", timeoutSeconds: 540 })
  .https.onCall(async (data) => {
    requireAppKey(data);
    return await _runFirestoreBackup("manual");
  });

// ── Recovery-ledger prune — daily 1:15am MT ──────────────────────────────
// Deletes ledger entries past LEDGER_TTL_DAYS so `recovery_ledger` stays
// bounded without needing a Firestore TTL policy configured in the console
// (an `expireAt` field IS written on every entry, so a native TTL policy can
// be layered on later for belt-and-suspenders). Stamps settings/backupStatus
// so the same admin banner that watches the nightly backup can also confirm
// the ledger is being maintained — observability, per the "written != running"
// lesson from the nightly-backup-never-deployed incident.
exports.pruneRecoveryLedger = functions
  .runWith({ memory: "512MB", timeoutSeconds: 300 })
  .pubsub.schedule("15 1 * * *")
  .timeZone(TZ)
  .onRun(async () => {
    const now = admin.firestore.Timestamp.now();
    let removed = 0;
    try {
      // Delete in batches of 400 (Firestore batch limit is 500).
      for (let guard = 0; guard < 100; guard++) {
        const snap = await db.collection("recovery_ledger")
          .where("expireAt", "<", now).limit(400).get();
        if (snap.empty) break;
        const batch = db.batch();
        snap.docs.forEach(d => batch.delete(d.ref));
        await batch.commit();
        removed += snap.size;
        if (snap.size < 400) break;
      }
      await db.doc("settings/backupStatus").set({
        ledgerPrunedAt: new Date().toISOString(),
        ledgerPrunedCount: removed,
        ledgerOk: true,
      }, { merge: true });
      functions.logger.info("[pruneRecoveryLedger] done", { removed });
    } catch (e) {
      functions.logger.error("[pruneRecoveryLedger] FAILED", e.message);
      try {
        await db.doc("settings/backupStatus").set({
          ledgerPrunedAt: new Date().toISOString(), ledgerOk: false, ledgerError: e.message,
        }, { merge: true });
      } catch (_) {}
    }
    return null;
  });

// ─────────────────────────────────────────────────────────────
// TECH LIGHTING WEEKLY DIGEST — Monday 6:45am MT
// One push to Koy summarizing every on-link Lutron job's plan-changes
// state: how many logged room items Tech Lighting hasn't marked
// "incorporated" (homeowner_requests/{jobId}.planChangeAcks[itemId]
// .ackedAt) and how many discussion threads sit on a question from them
// with no crew reply (last message role==="client"). Mirrors the exact
// predicates LutronAdditionsView / LightingHubPage compute client-side in
// src/App.js — a scheduled rollup, nothing new decided here. Read-only:
// two collection reads + one push (deliver() writes only the notification
// inbox doc, like every other Koy-targeted nudge). Clean week = no push;
// note a read failure also produces silence (logged only — accepted).
// ─────────────────────────────────────────────────────────────
exports.techLightingWeeklyDigest = functions.pubsub
  .schedule("45 6 * * 1")
  .timeZone(TZ)
  .onRun(async () => {
    try {
      const [jobsSnap, hrSnap] = await Promise.all([
        db.collection("jobs").get(),
        db.collection("homeowner_requests").get(),
      ]);

      // homeowner_requests docs are NOT wrapped in `.data` — unlike jobs.
      const ackMap = {}, threadMap = {};
      hrSnap.forEach(d => {
        const data = d.data() || {};
        if (data.planChangeAcks)    ackMap[d.id]    = data.planChangeAcks;
        if (data.planChangeThreads) threadMap[d.id] = data.planChangeThreads;
      });

      let unincorporated  = 0; // items logged, not yet ackedAt
      let awaitingReply   = 0; // threads whose last message is from the client
      let jobsOutstanding = 0; // jobs with >=1 of either

      jobsSnap.forEach(d => {
        if (isCommercialJob(d.data()?.data)) return;   // Commercial mode: residential-process chase — skip commercial jobs
        const j = d.data()?.data || {}; // jobs ARE wrapped
        if (j.lightingSystem !== "Lutron") return;
        if (j.panelizedLighting?.excludeFromLutronHub) return;
        // v440: Panelized Lighting turned off in Job Sections (App.js
        // offTechLightingLink) — the job has no lighting package, so it's off
        // Tech Lighting's link and out of this digest too.
        if (j.noPanelizedLighting || (j.hiddenSections && j.hiddenSections.panelized)) return;

        const items   = (j.panelizedLighting?.lutronRooms || []).flatMap(r => r.items || []);
        const acks    = ackMap[d.id] || {};
        const threads = threadMap[d.id] || {};

        const jobUnincorporated = items.filter(it => !acks[it.id]?.ackedAt).length;

        const threadIds = [...items.map(it => it.id), "_general"];
        const jobAwaiting = threadIds.filter(id => {
          const msgs = threads[id];
          return msgs && msgs.length && msgs[msgs.length - 1].role === "client";
        }).length;

        unincorporated += jobUnincorporated;
        awaitingReply  += jobAwaiting;
        if (jobUnincorporated > 0 || jobAwaiting > 0) jobsOutstanding++;
      });

      if (unincorporated === 0 && awaitingReply === 0) {
        functions.logger.info("[techLightingWeeklyDigest] clean — no push");
        return null;
      }

      await sendToName("Koy", {
        title: "Tech Lighting weekly",
        body: `${unincorporated} change${unincorporated===1?"":"s"} not incorporated across ${jobsOutstanding} job${jobsOutstanding===1?"":"s"} · ${awaitingReply} question${awaitingReply===1?"":"s"} awaiting a crew reply`,
      });

      functions.logger.info("[techLightingWeeklyDigest] ran", { unincorporated, awaitingReply, jobsOutstanding });
      return null;
    } catch (e) {
      functions.logger.error("[techLightingWeeklyDigest] FAILED", e.message);
      return null;
    }
  });


// ─── GC PORTAL: link management + backfill (08-Specs/GC Portal Link Spec.md) ──
// gc_links is client-write-DENIED in firestore.rules (the token is the secret;
// an outsider holding one must not be able to alter exposure), so the office
// app manages links through these callables (admin SDK bypasses rules). All
// gated by requireAppKey like the other sensitive callables.

// Commit an array of {ref, op:'set'|'delete', data?} in <=450-op chunks so a GC
// with a large number of jobs can never exceed Firestore's 500-op batch cap.
async function gcPortalCommitChunked(ops) {
  for (let i = 0; i < ops.length; i += 450) {
    const batch = db.batch();
    ops.slice(i, i + 450).forEach((o) => {
      if (o.op === "delete") batch.delete(o.ref);
      else batch.set(o.ref, o.data, o.merge ? { merge: true } : undefined);
    });
    await batch.commit();
  }
}

// GC-LEVEL membership (Piece 3 review fix — HIGH): all active links for a GC
// share ONE mirror (portalId), so include/exclude MUST be GC-level, not
// per-link — otherwise a second link that doesn't repeat an exclude would
// re-expose a job the first link hid. Compute the UNION of every active link's
// include/exclude so membership is identical no matter which link triggers a
// rebuild or the live publisher. Exclude still wins (jobBelongsToLink). Returns
// null if the GC has no active link (→ no mirror).
async function gcPortalGcMembership(gcKey) {
  if (!gcKey) return null;
  // ALL links for this GC (revoked included) — excludes are sticky (below).
  const ls = await db.collection("gc_links").where("gcKey", "==", gcKey).get();
  if (ls.empty) return null;
  const inc = new Set(), exc = new Set(), cust = new Set();
  let portalId = null;
  let audience = "";
  const activeLinks = [];
  ls.docs.forEach((d) => {
    const l = d.data();
    // v407: per-super child links carry no membership of their own — they show
    // a filtered view of the company mirror — so they never shape it.
    if (l.kind === "super") return;
    // Excludes are a STICKY GC-level privacy decision: honor them even from a
    // REVOKED link, so revoking one link can never silently un-hide a job that
    // a sibling link still shows on the shared mirror.
    (Array.isArray(l.jobIdsExclude) ? l.jobIdsExclude : []).forEach((x) => exc.add(x));
    if (l.revoked === true) return;
    // portalId + force-includes come from ACTIVE links only.
    if (!portalId) portalId = l.portalId;
    if (l.audience === "designer") audience = "designer";   // v757: a design team's portal
    activeLinks.push(l);
    (Array.isArray(l.jobIdsInclude) ? l.jobIdsInclude : []).forEach((x) => inc.add(x));
    // v737: Simpro customer ids union across the GC's ACTIVE links (like includes).
    (Array.isArray(l.simproCustomerIds) ? l.simproCustomerIds : []).forEach((x) => { if (x) cust.add(String(x)); });
  });
  if (!portalId) return null; // no active link → no mirror (matches teardown)
  // v757: a design team's mirror is projected for the designer (slim view,
  // questions for the team or its people), and never follows Simpro customers.
  if (audience === "designer" || gcPortal.isDesignKey(gcKey)) {
    return { gcKey, portalId, audience: "designer", designerNames: gcPortal.designerNamesOf(activeLinks), jobIdsInclude: [...inc], jobIdsExclude: [...exc], simproCustomerIds: [] };
  }
  return { gcKey, portalId, jobIdsInclude: [...inc], jobIdsExclude: [...exc], simproCustomerIds: [...cust] };
}

// v827: a quote card was signed and is now the job card (same record). Any link that
// hid the CARD hid the quote, not the job: its id comes off the link's hide list and
// the quote's id (q<N>) takes its place, so the signed job shows on the portal. Only
// jobIdsExclude is written, in one transaction per link. A failure is logged and never
// stops the mirror update.
async function gcReleaseSignedHides(jobId, quoteNo) {
  let n = 0;
  try {
    const ls = await db.collection("gc_links").where("jobIdsExclude", "array-contains", String(jobId)).get();
    for (const d of ls.docs) {
      await db.runTransaction(async (tx) => {   // eslint-disable-line no-await-in-loop
        const s = await tx.get(d.ref);
        const next = s.exists ? gcPortal.hidesAfterSigned((s.data() || {}).jobIdsExclude, jobId, quoteNo) : null;
        if (next) { tx.update(d.ref, { jobIdsExclude: next, updatedAt: new Date().toISOString() }); n++; }
      });
    }
    if (n) functions.logger.info("[gcQuotes] signed: hide on the quote's card let go", { jobId, quoteNo: String(quoteNo || ""), links: n });
  } catch (e) { functions.logger.warn("[gcQuotes] signed: hide not let go (non-fatal)", { jobId, message: e.message }); }
  return n;
}
// v827: the quote-sync view of a builder's membership. Hiding a quote's card hides the
// quote: the ids on the hide list that are cards are looked up (two fields each, the
// list is short) and their quotes join it. → { m, hiddenBy }.
async function gcWithQuoteHides(m) {
  const ids = (Array.isArray(m.jobIdsExclude) ? m.jobIdsExclude : []).map(String).filter((id) => id && id.indexOf("/") === -1 && !gcPortal.isQuoteMirrorId(id));
  if (!ids.length) return { m, hiddenBy: {} };
  const cards = {};
  for (let i = 0; i < ids.length; i += 100) {
    const docs = await db.getAll(...ids.slice(i, i + 100).map((id) => db.collection("jobs").doc(id)), { fieldMask: ["data.type", "data.simproQuoteNo"] });   // eslint-disable-line no-await-in-loop
    docs.forEach((d) => { if (d.exists) cards[d.id] = (d.data() || {}).data || {}; });
  }
  const x = gcPortal.expandQuoteHides(m.jobIdsExclude, cards);
  return { m: { ...m, jobIdsExclude: x.exclude }, hiddenBy: x.hiddenBy };
}

// Which GCs' active portals a job belongs to — the mirror's own membership rule
// (gcPortal.jobBelongsToLink over GC-level union membership): candidates are
// the name-matched GC, links force-including the job, and links listing the
// job's Simpro customer id; each is kept only if its membership really holds
// the job (exclude wins, customer id decides when known). Returns gcKeys.
async function gcPortalGcKeysForJob(jobId, job, custId) {
  if (!job) return [];
  const cand = new Set();
  const byName = gcPortal.gcKeyOf(job.gc);
  if (byName) cand.add(byName);
  const qs = [db.collection("gc_links").where("jobIdsInclude", "array-contains", jobId).get()];
  if (custId) qs.push(db.collection("gc_links").where("simproCustomerIds", "array-contains", String(custId)).get());
  (await Promise.all(qs)).forEach((s) => s.docs.forEach((d) => {
    const l = d.data();
    if (l.revoked !== true && l.kind !== "super" && l.gcKey) cand.add(l.gcKey);
  }));
  const out = [];
  for (const k of cand) {
    const m = await gcPortalGcMembership(k); // eslint-disable-line no-await-in-loop
    if (m && gcPortal.jobBelongsToLink(jobId, job, m, custId)) out.push(k);
  }
  return out;
}

// ─── v737: Simpro customer map (gc_config/customerMap, function-only) ────────
// { at, bySimproNo: { "<simproNo>": { id, name, at } } } — which Simpro customer
// each job number belongs to, so a portal can match jobs by customer instead of
// the free-text `gc` name. Read-only on Simpro and on jobs; NEVER writes jobs.
// Cached in module scope ~10 min (onJobUpdate reads it on every GC-visible save).
// On a READ FAILURE it never caches an empty map (that would silently switch
// every customer-matched portal to name matching for 10 minutes): it returns
// the last good map if this instance has one, otherwise null — callers treat
// null as "membership unknown" and skip, never fall back to name matching.
let _gcCustMap = null, _gcCustMapAt = 0;
async function gcLoadCustomerMap(force) {
  if (!force && _gcCustMap && (Date.now() - _gcCustMapAt) < 600000) return _gcCustMap;
  let by;
  try {
    const d = await db.collection("gc_config").doc("customerMap").get();
    const v = d.exists ? (d.data() || {}) : {};
    by = (v.bySimproNo && typeof v.bySimproNo === "object") ? v.bySimproNo : {};
  } catch (e) {
    functions.logger.warn("[gcCustomers] map read failed", { message: e.message, usingLastGood: !!_gcCustMap });
    return _gcCustMap || null;   // last good cache (not re-stamped), or null = unknown
  }
  _gcCustMap = by; _gcCustMapAt = Date.now();
  return _gcCustMap;
}

// Look up the Simpro customer for every live job number that is missing from
// the map or older than 30 days. 5 at a time with a short pause between groups
// (_simproGetJson already waits + retries on a 429), inside a time budget; a
// failed read is skipped and retried next run. Merges into the map doc (never
// a whole-doc replace). Then rebuilds any customer-matched portal whose
// customer just appeared, so a new job lands on it without waiting for a save.
async function gcRefreshCustomerMap(opts) {
  const budgetMs = Math.max(10000, Number(opts && opts.budgetMs) || 240000);
  const t0 = Date.now();
  const jobsSnap = await db.collection("jobs")
    .select("data.simproNo", "data.archived", "data.deleted", "data.archivedAt", "data.type").get();
  const jobs = jobsSnap.docs.map((d) => (d.data() || {}).data || {});
  const by = await gcLoadCustomerMap(true);
  if (!by) throw new Error("customer map unreadable — refresh skipped");
  const todo = gcPortal.customerMapTodo(jobs, by, Date.now(), 30);
  const found = {};
  let fetched = 0, failed = 0, i = 0;
  for (; i < todo.length; i += 5) {
    if (Date.now() - t0 > budgetMs) break;
    const group = todo.slice(i, i + 5);
    const rows = await Promise.all(group.map(async (sn) => { // eslint-disable-line no-await-in-loop
      try { return [sn, await _simproGetJson(`/jobs/${encodeURIComponent(sn)}?columns=ID,Customer`)]; }
      catch (e) { return [sn, null]; }
    }));
    const at = new Date().toISOString();
    rows.forEach(([sn, rec]) => {
      const c = rec ? gcPortal.customerFromSimproJob(rec) : null;
      if (!c) { failed++; return; }
      found[sn] = { id: c.id, name: c.name, at };
      fetched++;
    });
    await new Promise((r) => setTimeout(r, 250)); // eslint-disable-line no-await-in-loop
  }
  const remaining = Math.max(0, todo.length - Math.min(i, todo.length));
  if (Object.keys(found).length) {
    await db.collection("gc_config").doc("customerMap").set({ at: new Date().toISOString(), bySimproNo: found }, { merge: true });
    _gcCustMap = null; // next read picks up the new entries
  }
  // Customers that are NEW to the map (or changed) → rebuild their portals.
  // When a job's customer CHANGED, the OLD customer's portals rebuild too, so
  // the job leaves them (review fix).
  const newIds = new Set();
  Object.keys(found).forEach((sn) => {
    const prevId = by[sn] && by[sn].id ? String(by[sn].id) : "";
    const nextId = found[sn].id ? String(found[sn].id) : "";
    if (prevId === nextId) return;
    if (nextId) newIds.add(nextId);
    if (prevId) newIds.add(prevId);
  });
  let rebuilt = 0;
  if (newIds.size && Date.now() - t0 < budgetMs) {
    try {
      const ls = await db.collection("gc_links").where("revoked", "==", false).get();
      const keys = new Set();
      ls.docs.forEach((d) => {
        const l = d.data();
        if (l.kind === "super" || !l.gcKey) return;
        if ((Array.isArray(l.simproCustomerIds) ? l.simproCustomerIds : []).some((x) => newIds.has(String(x)))) keys.add(l.gcKey);
      });
      if (keys.size) {
        const allJobs = await gcLightJobsSnap();   // v744
        for (const k of keys) {
          if (Date.now() - t0 > budgetMs) break;
          const m = await gcPortalGcMembership(k); // eslint-disable-line no-await-in-loop
          if (m) { await gcPortalRebuildMirror(m, allJobs); rebuilt++; } // eslint-disable-line no-await-in-loop
        }
      }
    } catch (e) { functions.logger.warn("[gcCustomers] portal rebuild after refresh failed (non-fatal)", e.message); }
  }
  const out = { checked: todo.length, fetched, failed, remaining, rebuilt, ms: Date.now() - t0 };
  functions.logger.info("[gcCustomers] refresh", out);
  return out;
}

// Weekdays 6:40 AM Denver (after dailySimproTotals at 6:15).
exports.gcPortalCustomerMapDaily = functions
  .runWith({ timeoutSeconds: 300, memory: "512MB" })
  .pubsub.schedule("40 6 * * 1-5")
  .timeZone(TZ)
  .onRun(async () => {
    try { await gcRefreshCustomerMap({ budgetMs: 240000 }); }
    catch (e) { functions.logger.error("[gcCustomers] daily refresh failed", e.message); }
    return null;
  });

// Office: refresh the customer map now (Contractors tab). requireAdmin.
exports.gcPortalRefreshCustomers = functions.runWith({ timeoutSeconds: 300, memory: "512MB" }).https.onCall(async (data) => {
  await requireAdmin(data);
  return gcRefreshCustomerMap({ budgetMs: 240000 });
});

// v407: keep every per-super child link's `jobIdsView` in step with the GC's
// assignments. Called after ANY supersByJob change (office picker, GC's own
// picker) and on super-link create. Pure derivation (gcPortal.jobIdsViewFor)
// over all of the GC's links; writes only child links whose list changed.
async function gcPortalSyncSuperViews(gcKey) {
  if (!gcKey) return 0;
  const ls = await db.collection("gc_links").where("gcKey", "==", gcKey).get();
  const all = ls.docs.map((d) => d.data());
  const batch = db.batch();
  let n = 0;
  ls.docs.forEach((d) => {
    const l = d.data();
    if (l.kind !== "super" || l.revoked === true || !l.viewContactId) return;
    const next = gcPortal.jobIdsViewFor(all, l.viewContactId);
    const cur = Array.isArray(l.jobIdsView) ? l.jobIdsView : [];
    if (next.length === cur.length && next.every((x, i) => x === cur[i])) return;
    batch.update(d.ref, { jobIdsView: next, updatedAt: new Date().toISOString() });
    n++;
  });
  if (n) await batch.commit();
  return n;
}

// Rebuild a GC's whole mirror: full jobs scan → project members → write
// subdocs → delete stale ones. Uses GC-LEVEL union membership so the shared
// mirror is consistent regardless of which link triggered the rebuild.
// v744: the fields portal membership reads (gcPortal.jobBelongsToLink + the
// customer lookup) — a small read shared across rebuilds, never whole job docs.
function gcLightJobsSnap() {
  return db.collection("jobs").select("data.gc", "data.simproNo", "data.archived", "data.deleted", "data.archivedAt", "data.type", "data.simproQuoteNo", "data.name").get();   // simproQuoteNo: v827, a hidden quote hides its card
}

async function gcPortalRebuildMirror(link, jobsSnap) {
  // Resolve GC-level membership (union across all active links); fall back to
  // the passed link if the query somehow returns nothing (e.g. mid-create race).
  const m = (await gcPortalGcMembership(link.gcKey)) || link;
  const portalId = m.portalId || link.portalId;
  // v405.1: the healer passes ONE jobs snapshot for every portal it rebuilds —
  // the full-collection read was the slow part (~18s per portal ×7 blew the
  // 60s callable timeout on the first Contractors-tab open after v405).
  // v744 (Koy 2026-12-07: "it takes so long to load and it keeps saying
  // internal"): the jobs collection is ~150 MB in full, which ran Create (60s,
  // 256 MB) out of time and memory. Now: membership from a LIGHT read (the few
  // fields the rule needs; a passed snapshot is used the same way), then the
  // full docs of the member jobs only.
  const all = jobsSnap || await gcLightJobsSnap();
  // v737: customer-id membership. Map unreadable (null) + a customer-matched
  // link → refuse: a name-only rebuild would delete its customer-matched jobs.
  const custMap = await gcLoadCustomerMap();
  if (!custMap && Array.isArray(m.simproCustomerIds) && m.simproCustomerIds.length) {
    throw new Error("customer map unavailable — rebuild skipped for " + portalId);
  }
  const memberRefs = [];
  all.docs.forEach((d) => {
    const job = (d.data() || {}).data;
    if (job && gcPortal.jobBelongsToLink(d.id, job, m, gcPortal.customerIdFor(job, custMap))) memberRefs.push(d.ref);
  });
  const wanted = {};
  const phoneBook = await gcLoadPhoneBook();   // v739: our foreman's phone on each job
  for (let i = 0; i < memberRefs.length; i += 100) {
    const docs = await db.getAll(...memberRefs.slice(i, i + 100)); // eslint-disable-line no-await-in-loop
    docs.forEach((d) => {
      if (!d.exists) return;
      const raw = d.data() || {};
      const job = raw.data;
      // Re-check on the full doc (a save may have landed between the reads).
      if (!job || !gcPortal.jobBelongsToLink(d.id, job, m, gcPortal.customerIdFor(job, custMap))) return;
      // v737: updatedAt = the envelope's real last save (top-level updated_at)
      const view = gcPortal.projectJobForPortal(d.id, job, { updatedAt: raw.updated_at, phoneBook, audience: m.audience, designerNames: m.designerNames });   // v757
      if (view) wanted[d.id] = view;
    });
  }
  const pref = db.collection("gc_portal").doc(portalId);
  const existing = await pref.collection("jobs").get();
  const ops = [];
  existing.docs.forEach((d) => { if (!wanted[d.id]) ops.push({ ref: d.ref, op: "delete" }); });
  Object.keys(wanted).forEach((id) => ops.push({ ref: pref.collection("jobs").doc(id), op: "set", data: wanted[id] }));
  // v827: quotes saved before "name only" also hold their number and site. Cleaned here
  // too, before the version stamp, so a portal isn't left with old ones if Simpro is down.
  const savedQuotes = await pref.collection("quotes").get();
  savedQuotes.docs.forEach((d) => { const q = gcPortal.slimSavedQuote(d.data()); if (q) ops.push({ ref: d.ref, op: "set", data: q }); });
  await gcPortalCommitChunked(ops);
  await pref.set({ gcKey: m.gcKey || link.gcKey, audience: m.audience || "", updatedAt: new Date().toISOString(), projectionVersion: gcPortal.PROJECTION_VERSION }, { merge: true });
  return Object.keys(wanted).length;
}

// ─── v794: pending Simpro quotes on builder portals ─────────────────────────
// Koy, 2026-12-11: "I think we need to add in the builders' quotes on their
// pending jobs so they can see their pending jobs that are coming up and upload
// files to those ... They haven't signed the job quote yet, so it's still a
// quote in Simpro. Is there a way to add those so they could still see those
// and add to those?"
// Each builder portal gets gc_portal/{portalId}/quotes/q<N>: the builder's
// pending quotes (gcPortal.quoteIsPending + quoteBelongsToLink), the job name
// only (v827: no quote number, no site, never a price). Own collection, so a job rebuild, the
// digests and every email leave them alone. Simpro is READ only.
// Files a builder sends to a quote file an "upload" request like any job's
// (jobId "q<N>", quoteNo), land in Drive in the quote's plan-intake folder
// ("Quote #N - name", which becomes the job's folder when the quote is signed)
// or in _GC uploads, and when Simpro makes the quote a job and that job is in
// the app, the requests move onto the job (its GC Requests tab) and files still
// in _GC uploads move into the job's own GC uploads folder.
// Server-only docs: gc_quote_index/{portalId} (every matching quote, hidden
// ones too, for the Contractors tab) and gc_quote_track/{quoteNo} (to carry a
// signed quote's requests over). Both fall under the catch-all deny rule.
async function gcPortalMirrorEntry(portalId, jobId) {
  const pref = db.collection("gc_portal").doc(String(portalId));
  if (gcPortal.isQuoteMirrorId(jobId)) return pref.collection("quotes").doc(String(jobId)).get();
  return pref.collection("jobs").doc(String(jobId)).get();
}
async function gcPortalDropQuotes(portalId) {
  if (!portalId) return;
  try {
    const qs = await db.collection("gc_portal").doc(String(portalId)).collection("quotes").get();
    await gcPortalCommitChunked(qs.docs.map((d) => ({ ref: d.ref, op: "delete" })));
    await db.collection("gc_quote_index").doc(String(portalId)).delete().catch(() => {});
  } catch (e) { functions.logger.warn("[gcQuotes] drop failed", { portalId, message: e.message }); }
}
// The quote's folder: HQ's "Quote #N - name - city" in _Quotes (HQ makes them
// since 2026-12-14; the app only finds it and remembers its Drive id in
// planIntakeState/quote_<N>). "" when it isn't there yet (files go to _GC uploads).
async function gcQuoteDriveFolder(quoteNo) {
  const no = gcPortal.quoteNoKey(quoteNo);
  if (!no) return "";
  try {
    const id = String((await _planIntake.quoteFolderFor(no)) || "").trim();
    return /^[\w-]{10,}$/.test(id) ? id : "";
  } catch (e) { return ""; }
}
// Every open Simpro quote (read-only). null when any page fails: a partial
// list would take quotes off portals that are still pending.
const GC_QUOTE_COLUMNS = "ID,Name,Status,IsClosed,Customer,Site,JobNo";
async function gcReadOpenQuotes() {
  const pages = [];
  for (let page = 1; page <= 8; page++) {
    const rows = await _simproGetJson(`/quotes/?IsClosed=false&pageSize=250&page=${page}&columns=${GC_QUOTE_COLUMNS}`);   // eslint-disable-line no-await-in-loop
    pages.push(rows);
    if (!Array.isArray(rows) || rows.length < 250) break;
  }
  return gcPortal.quotesFromPages(pages);
}
// Sync the quotes on builder portals. gcKeys: only those builders (null = all).
// → { portals, shown, carried }.
async function gcSyncPortalQuotes(gcKeys) {
  const only = Array.isArray(gcKeys) && gcKeys.length ? new Set(gcKeys.filter(Boolean)) : null;
  const quotes = await gcReadOpenQuotes();
  if (!quotes) throw new Error("Simpro open quotes unreadable: quote sync skipped");
  const pending = quotes.filter(gcPortal.quoteIsPending);
  const ls = await db.collection("gc_links").where("revoked", "==", false).get();
  const keys = new Set();
  ls.docs.forEach((d) => {
    const l = d.data() || {};
    if (l.kind === "super" || !l.gcKey || l.audience === "designer" || gcPortal.isDesignKey(l.gcKey)) return;
    if (!only || only.has(l.gcKey)) keys.add(l.gcKey);
  });
  const nowIso = new Date().toISOString();
  const seen = {};   // quoteNo -> { name, portalIds: [] }
  let portals = 0, shown = 0;
  for (const k of keys) {
    const m0 = await gcPortalGcMembership(k);   // eslint-disable-line no-await-in-loop
    if (!m0 || !m0.portalId || m0.audience === "designer") continue;
    const { m, hiddenBy } = await gcWithQuoteHides(m0);   // eslint-disable-line no-await-in-loop -- v827: a hidden card hides its quote
    const want = {}, index = [];
    pending.forEach((q) => {
      if (!gcPortal.quoteMatchesLinkIgnoringHide(q, m)) return;
      const v = gcPortal.projectQuoteForPortal(q), row = gcPortal.quoteOfficeRow(q);   // v827: the builder's copy is the name only; the office's list keeps the number
      if (!v || !row) return;
      const hidden = !gcPortal.quoteBelongsToLink(q, m);
      index.push({ ...row, hidden, ...(hiddenBy[v.id] ? { hiddenBy: hiddenBy[v.id] } : {}) });
      if (hidden) return;
      want[v.id] = v;
      const e = seen[row.quoteNo] || (seen[row.quoteNo] = { name: row.name, portalIds: [] });
      e.portalIds.push(m.portalId);
    });
    const pref = db.collection("gc_portal").doc(m.portalId);
    const existing = await pref.collection("quotes").get();   // eslint-disable-line no-await-in-loop
    const have = {};
    existing.docs.forEach((d) => { have[d.id] = d.data(); });
    const ops = [];
    Object.keys(have).forEach((id) => { if (!want[id]) ops.push({ ref: pref.collection("quotes").doc(id), op: "delete" }); });
    Object.keys(want).forEach((id) => {
      if (!have[id] || JSON.stringify(have[id]) !== JSON.stringify(want[id])) ops.push({ ref: pref.collection("quotes").doc(id), op: "set", data: want[id] });
    });
    if (ops.length) await gcPortalCommitChunked(ops);   // eslint-disable-line no-await-in-loop
    await db.collection("gc_quote_index").doc(m.portalId).set({ gcKey: k, at: nowIso,   // eslint-disable-line no-await-in-loop
      quotes: index.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 150) });
    portals++; shown += Object.keys(want).length;
  }
  // Remember every quote a builder saw, to carry its requests to the job later.
  const nos = Object.keys(seen);
  for (let i = 0; i < nos.length; i += 400) {
    const b = db.batch();
    nos.slice(i, i + 400).forEach((no) => b.set(db.collection("gc_quote_track").doc(no), {
      quoteNo: no, name: seen[no].name, state: "pending", lastPendingAt: nowIso,
      portalIds: admin.firestore.FieldValue.arrayUnion(...seen[no].portalIds),
    }, { merge: true }));
    await b.commit();   // eslint-disable-line no-await-in-loop
  }
  let carried = 0;
  if (!only) {
    try { carried = await gcCarrySignedQuotes(new Set(pending.map((q) => gcPortal.quoteNoKey(q.ID)))); }
    catch (e) { functions.logger.warn("[gcQuotes] carry pass failed (non-fatal)", e.message); }
  }
  const out = { portals, shown, carried, pending: pending.length };
  functions.logger.info("[gcQuotes] sync", out);
  return out;
}
// Never throws: the office's Save, Refresh portal, create and revoke must not
// fail because Simpro was slow. → the sync's result, or null.
async function gcSyncPortalQuotesSafe(gcKeys) {
  try { return await gcSyncPortalQuotes(gcKeys); }
  catch (e) { functions.logger.warn("[gcQuotes] sync skipped", e.message); return null; }
}
// Quotes builders saw that are no longer pending: ask Simpro what became of
// each (a job made from it, or closed). A signed one whose job is in the app
// gets its requests carried over. Up to 25 Simpro reads a run.
async function gcCarrySignedQuotes(pendingNos) {
  const ts = await db.collection("gc_quote_track").where("state", "in", ["pending", "converted"]).limit(300).get();
  const todo = ts.docs.filter((d) => !pendingNos.has(d.id));
  if (!todo.length) return 0;
  let jobsByNo = null;
  let carried = 0, reads = 0;
  const nowIso = new Date().toISOString();
  for (const d of todo) {
    const t = d.data() || {};
    let jobNo = String(t.jobNo || "");
    if (t.state === "pending") {
      if (reads >= 25) break;
      reads++;
      const q = await _simproGetJson(`/quotes/${encodeURIComponent(d.id)}?columns=ID,JobNo,IsClosed,Status`);   // eslint-disable-line no-await-in-loop
      if (!q || !q.ID) continue;
      jobNo = q.JobNo == null ? "" : String(q.JobNo).trim();
      if (jobNo && jobNo !== "0") await d.ref.update({ state: "converted", jobNo, convertedAt: nowIso });   // eslint-disable-line no-await-in-loop
      else if (q.IsClosed === true) { await d.ref.update({ state: "closed", closedAt: nowIso }); continue; }   // eslint-disable-line no-await-in-loop
      else if (!gcPortal.quoteIsPending(q)) { await d.ref.update({ state: "not_pending", at: nowIso }); continue; }   // eslint-disable-line no-await-in-loop
      else continue;
    }
    if (!jobNo) continue;
    if (!jobsByNo) {
      jobsByNo = {};
      const js = await gcLightJobsSnap();   // eslint-disable-line no-await-in-loop
      js.docs.forEach((x) => {
        const j = (x.data() || {}).data || {};
        if (j.archived === true || j.deleted === true || j.archivedAt || j.type === "quote") return;
        const k = gcPortal.simproNoKey(j.simproNo);
        if (k && !jobsByNo[k]) jobsByNo[k] = x.id;
      });
    }
    const jobId = jobsByNo[jobNo];
    if (!jobId) {
      // Not in the app yet: keep trying for 60 days.
      const since = Date.parse(t.convertedAt || nowIso);
      if (isFinite(since) && Date.now() - since > 60 * 86400000) await d.ref.update({ state: "stale", at: nowIso });   // eslint-disable-line no-await-in-loop
      continue;
    }
    const n = await gcCarryQuoteRequests(d.id, jobId);   // eslint-disable-line no-await-in-loop
    await d.ref.update({ state: "carried", carriedTo: jobId, carriedAt: nowIso, requestsCarried: n });   // eslint-disable-line no-await-in-loop
    carried++;
  }
  return carried;
}
// Move a quote's requests onto the job it became: the request and its crew
// copy (so it shows on the job's GC Requests tab), the builder's "Sent" marker,
// and files still sitting in _GC uploads into the job's own GC uploads folder.
// Nothing is deleted. → how many requests moved.
async function gcCarryQuoteRequests(quoteNo, jobId) {
  const qid = gcPortal.quoteMirrorId(quoteNo);
  if (!qid) return 0;
  const rs = await db.collection("gc_requests").where("jobId", "==", qid).get();
  if (rs.empty) return 0;
  const js = await db.collection("jobs").doc(String(jobId)).get();
  const job = js.exists ? ((js.data() || {}).data || {}) : {};
  const jobFolder = String(job.driveFolderId || "").trim();
  const simproNo = gcPortal.simproNoKey(job.simproNo);
  const jobName = gcPortal.stripHtml(String(job.name || "")).slice(0, 80);
  let drive = null;
  const folderFor = {};
  const targetFolder = async (audience) => {
    const nm = gcPortal.uploadsFolderFor(audience);
    if (folderFor[nm]) return folderFor[nm];
    if (!drive) drive = _driveFullClient().drive;
    const hit = (await _driveListChildren(drive, jobFolder)).find((f) => f.mimeType === "application/vnd.google-apps.folder" && f.name === nm);
    folderFor[nm] = hit ? hit.id : (await drive.files.create({ requestBody: { name: nm, mimeType: "application/vnd.google-apps.folder", parents: [jobFolder] }, fields: "id", supportsAllDrives: true })).data.id;
    return folderFor[nm];
  };
  let n = 0;
  for (const d of rs.docs) {
    const r = d.data() || {};
    const patch = { jobId: String(jobId), simproNo, jobName: jobName || String(r.jobName || ""), fromQuote: gcPortal.quoteNoKey(quoteNo), carriedAt: new Date().toISOString() };
    if (r.type === "upload" && jobFolder && Array.isArray(r.driveSync)) {
      const next = [];
      for (const x of r.driveSync) {
        if (x && x.driveId && /_nojob$/.test(String(x.status || ""))) {
          try {
            const to = await targetFolder(r.audience);   // eslint-disable-line no-await-in-loop
            await drive.files.update({ fileId: x.driveId, addParents: to, removeParents: x.folderId || undefined, fields: "id", supportsAllDrives: true });   // eslint-disable-line no-await-in-loop
            next.push({ ...x, status: gcPortal.uploadsStatusFor(r.audience, true), folderId: to });
            continue;
          } catch (e) { functions.logger.warn("[gcQuotes] file move failed (left in _GC uploads)", { req: d.id, message: e.message }); }
        }
        next.push(x);
      }
      patch.driveSync = next;
    }
    // v802: files sent to the quote go on the job's Plans now that there is a job (gcAutoLand below).
    const landAfter = r.type === "upload" && r.auto && r.auto.waitsForJob && !r.auto.undoneAt && r.status === "applied";
    if (landAfter) { patch.status = "new"; patch.auto = admin.firestore.FieldValue.delete(); }
    await d.ref.update(patch);   // eslint-disable-line no-await-in-loop
    try {
      await db.collection("gc_inbox").doc(d.id).set({ jobId: patch.jobId, simproNo: patch.simproNo, jobName: patch.jobName, quoteNo: "",   // v802: on its job now
        ...(patch.driveSync ? { driveSync: patch.driveSync.map((x) => ({ name: String((x && x.name) || "").slice(0, 120), status: x && x.status, why: String((x && x.why) || "").slice(0, 160) })) } : {}) }, { merge: true });   // eslint-disable-line no-await-in-loop
    } catch (e) { functions.logger.warn("[gcQuotes] inbox copy move failed", e.message); }
    if (r.token) await db.collection("gc_links").doc(String(r.token)).update({ ["requestStatuses." + d.id + ".jobId"]: String(jobId) }).catch(() => {});   // eslint-disable-line no-await-in-loop
    if (landAfter) await gcAutoLand(d.id);   // eslint-disable-line no-await-in-loop
    n++;
  }
  functions.logger.info("[gcQuotes] carried", { quoteNo, jobId, requests: n });
  return n;
}
// Every 30 minutes, 6 AM to 9 PM Denver.
exports.gcPortalQuotesSync = functions
  .runWith({ timeoutSeconds: 300, memory: "512MB" })
  .pubsub.schedule("*/30 6-21 * * *")
  .timeZone(TZ)
  .onRun(async () => {
    try { await gcSyncPortalQuotes(null); }
    catch (e) { functions.logger.error("[gcQuotes] scheduled sync failed", e.message); }
    return null;
  });
// Office: sync now (every builder, or one). requireAdmin.
exports.gcPortalQuotesRefresh = functions.runWith({ timeoutSeconds: 300, memory: "512MB" }).https.onCall(async (data) => {
  await requireAdmin(data);
  const k = data && typeof data.gcKey === "string" ? gcPortal.gcKeyOf(data.gcKey) : "";
  return gcSyncPortalQuotes(k ? [k] : null);
});

// Auto-heal stale mirrors (Koy 2026-09-15: "can you make it so they all auto
// rebuild?"). Every projection-shape change used to need a manual Rebuild on
// each link card. The mirror meta now carries `projectionVersion`; any ACTIVE
// portal whose stamp isn't the current gcPortal.PROJECTION_VERSION is rebuilt
// the next time the office opens the Contractors tab (gcPortalListLinks) or the
// nightly digest runs — whichever comes first. One rebuild per portalId (links
// sharing a GC share a mirror), capped, and a failure is logged, never thrown:
// listing links must not break because one rebuild did. Returns the count.
// v405.1 (same-day fix): the first cut ran this INSIDE gcPortalListLinks and
// blew that callable's 60s timeout (7 portals × ~18s) — the Contractors tab
// showed "internal" and an empty link list. Now: (a) the jobs collection is
// read ONCE and shared across every rebuild, (b) a time budget stops the loop
// early and reports what's left (the stamp is written only after a portal's
// commit, so a portal cut off mid-rebuild is simply picked up next time), and
// (c) the caller is the dedicated long-timeout gcPortalHealMirrors callable or
// the nightly digest — never the list call. Returns { healed, remaining }.
async function gcPortalHealStaleMirrors(activeLinks, opts) {
  const budgetMs = Math.max(5000, Number(opts && opts.budgetMs) || 25000);
  const t0 = Date.now();
  const byPortal = new Map();
  (activeLinks || []).forEach((l) => { if (l && l.portalId && l.gcKey && l.revoked !== true && !byPortal.has(l.portalId)) byPortal.set(l.portalId, l); });
  const stale = [];
  const entries = [...byPortal.entries()].slice(0, 50);
  // v781: one batched read of every portal's meta (was one round trip each, in a row).
  let metas = null;
  try { if (entries.length) metas = await db.getAll(...entries.map(([pid]) => db.collection("gc_portal").doc(pid))); }
  catch (e) { console.error("gcPortalHealStaleMirrors metas", e && e.message); }
  for (let i = 0; i < entries.length; i++) {
    const [portalId, link] = entries[i];
    try {
      const meta = metas ? ((metas[i].exists && metas[i].data()) || {}) : ((await db.collection("gc_portal").doc(portalId).get()).data() || {});
      if (meta.projectionVersion !== gcPortal.PROJECTION_VERSION) stale.push({ portalId, link });
    } catch (e) { console.error("gcPortalHealStaleMirrors meta", portalId, e && e.message); }
  }
  let healed = 0, remaining = stale.length;
  if (!stale.length) return { healed, remaining };
  const jobsSnap = await gcLightJobsSnap();   // v744: light read, members fetched per portal
  for (const { portalId, link } of stale) {
    if (Date.now() - t0 > budgetMs) break;
    try { await gcPortalRebuildMirror(link, jobsSnap); healed++; remaining--; }
    catch (e) { console.error("gcPortalHealStaleMirrors rebuild", portalId, e && e.message); }
  }
  console.log("gcPortalHealStaleMirrors", { healed, remaining, ms: Date.now() - t0 });
  return { healed, remaining };
}

// Office-triggered heal: the Contractors tab calls this right after the link
// list loads (not blocking it), then refreshes if anything was rebuilt. Long
// timeout so a big backlog finishes in one go; the budget leaves headroom.
exports.gcPortalHealMirrors = functions.runWith({ timeoutSeconds: 540, memory: "512MB" }).https.onCall(async (data) => {
  await requireAdmin(data);
  const snap = await db.collection("gc_links").where("revoked", "==", false).limit(300).get();
  const out = await gcPortalHealStaleMirrors(snap.docs.map((d) => d.data()), { budgetMs: 480000 });
  // v737: open requests filed before gc_inbox existed get their crew copy.
  out.inboxBackfilled = await gcBackfillInbox();
  return out;
});

// Shared contact normalizer (office create + GC self-service via the portal).
// emailAddr is where the daily digest / instant alerts go; email/text are the
// per-contact channel toggles (Piece 5). Validates the address so a typo can't
// become a bounce loop; keeps only fields we control.
const GC_EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
function normalizeGcContacts(arr) {
  const clip = (s, n) => gcPortal.stripHtml(String(s == null ? "" : s)).slice(0, n);
  return (Array.isArray(arr) ? arr : []).slice(0, 20).map((c) => {
    const addr = clip(c && c.emailAddr, 120).trim();
    // Preserve a contact's existing stable id across edits (the client sends
    // it back on every save); mint a fresh one only for a genuinely new
    // contact. This is what lets supersByJob/email-routing key off id instead
    // of name (Phase 0 — renaming a contact must never orphan them).
    const existingId = clip(c && c.id, 24);
    const id = /^c_[a-f0-9]{6,24}$/.test(existingId) ? existingId : gcPortal.makeContactId();
    return {
      id,
      name: clip(c && c.name, 60),
      role: clip(c && c.role, 40),
      emailAddr: GC_EMAIL_RE.test(addr) ? addr : "",
      phone: clip(c && c.phone, 30),
      email: !(c && c.email === false),
      text: !(c && c.text === false),
      ...(gcPortal.cleanAddedBy(c && c.addedBy) ? { addedBy: gcPortal.cleanAddedBy(c.addedBy) } : {}),   // v771: who added them on the portal
    };
  });
}

// v744 (Koy 2026-12-07: "can you simplify the creating of a contractor portal.
// it takes so long to load and it keeps saying internal"): longer timeout and
// more memory; the rebuild reads only the member jobs (gcPortalRebuildMirror);
// a second tap within 2 minutes returns the link it just made instead of a
// copy; the builder's Simpro customer is attached on its own when that is safe
// (gcPortal.autoCustomerIdsFor); and a rebuild that fails AFTER the link is
// saved no longer reports "internal" (which led to retries and duplicate
// links): the link is returned with pending:true and the next heal fills it.
exports.gcPortalCreateLink = functions.runWith({ timeoutSeconds: 180, memory: "512MB" }).https.onCall(async (data) => {
  await requireAdmin(data);
  const label = String(data.label || "").trim();
  // v757: a design team (CopperHAUS etc.). Its key never matches a job's builder,
  // so its jobs come only from "+ Link a job" (jobIdsInclude) and it follows no
  // Simpro customer.
  const isDesign = data.audience === "designer";
  const gcRaw = isDesign ? label : String(data.gc || "").trim();
  const gcKey = isDesign ? gcPortal.designKeyOf(label) : gcPortal.gcKeyOf(gcRaw);
  if (!label || !gcKey) {
    throw new functions.https.HttpsError("invalid-argument", "label and gc are required");
  }
  let custIds = isDesign || data.simproCustomerIds == null ? [] : gcPortal.cleanCustomerIds(data.simproCustomerIds);
  if (!custIds) throw new functions.https.HttpsError("invalid-argument", "simproCustomerIds: up to 10 Simpro customer numbers (digits only)");
  // one mirror per GC: reuse the portalId of any existing active link
  const prior = await db.collection("gc_links")
    .where("gcKey", "==", gcKey).where("revoked", "==", false).get();
  // v745 (Koy 2026-12-07: "it shouldnt let me create duplicate contractor
  // portals"): one company link per builder. An active one already there is
  // returned (existing:true) instead of a new one. Replaces v744's 2-minute guard.
  const existingReply = async (l) => {
    const meta = (await db.collection("gc_portal").doc(l.portalId).get()).data() || {};
    return { token: l.token, slug: l.slug, portalId: l.portalId, label: l.label, jobCount: null, existing: true,
      pending: meta.projectionVersion !== gcPortal.PROJECTION_VERSION,
      customers: (l.simproCustomerIds || []).map((id) => ({ id: String(id), name: "" })) };
  };
  const sameName = gcPortal.oldestCompanyLink(prior.docs.map((d) => d.data()));
  if (sameName) return existingReply(sameName);
  const portalId = prior.empty ? gcPortal.makeToken() : (prior.docs[0].data().portalId || gcPortal.makeToken());
  // Auto-attach the builder's Simpro customer (only when the office sent none).
  let customerNames = {};
  if (!isDesign && data.simproCustomerIds == null && data.autoCustomers !== false) {
    try {
      const light = await gcLightJobsSnap();
      const matchedJobs = light.docs.map((d) => (d.data() || {}).data || {})
        .filter((j) => j.archived !== true && j.deleted !== true && !j.archivedAt && j.type !== "quote" && gcPortal.gcKeyOf(j.gc) === gcKey);
      let byNo = (await gcLoadCustomerMap(true)) || {};
      // Look up (≤10) of this builder's jobs the map doesn't know yet, straight from Simpro.
      const missing = [...new Set(matchedJobs.map((j) => gcPortal.simproNoKey(j.simproNo)).filter((k) => k && !byNo[k]))].slice(0, 10);
      if (missing.length) {
        const found = {};
        const at = new Date().toISOString();
        await Promise.all(missing.map(async (sn) => {
          try {
            const c = gcPortal.customerFromSimproJob(await _simproGetJson(`/jobs/${encodeURIComponent(sn)}?columns=ID,Customer`));
            if (c) found[sn] = { id: c.id, name: c.name, at };
          } catch (e) { /* unknown stays unknown: that job keeps matching by name */ }
        }));
        if (Object.keys(found).length) {
          await db.collection("gc_config").doc("customerMap").set({ at, bySimproNo: found }, { merge: true });
          _gcCustMap = null;
          byNo = { ...byNo, ...found };
        }
      }
      const auto = gcPortal.autoCustomerIdsFor(matchedJobs, byNo, gcKey);
      custIds = auto.ids; customerNames = auto.names;
    } catch (e) {
      functions.logger.warn("[gcPortal] auto customer match skipped (link matches by name)", e.message);
      custIds = []; customerNames = {};
    }
  }
  // Same builder under another spelling: an active company link that already
  // follows one of these Simpro customers.
  if (custIds.length) {
    const byCust = await db.collection("gc_links").where("simproCustomerIds", "array-contains-any", custIds.slice(0, 10)).get();
    const sameCust = gcPortal.oldestCompanyLink(byCust.docs.map((d) => d.data()));
    if (sameCust) return existingReply(sameCust);
  }
  const token = gcPortal.makeToken();
  const slug = gcPortal.makeSlug(label);
  const cleanIds = (a) => Array.isArray(a) ? a.map(String).filter(Boolean).slice(0, 500) : [];
  const doc = {
    token, slug, label, gc: gcRaw, gcKey, portalId,
    contacts: normalizeGcContacts(data.contacts),
    accentColor: typeof data.accentColor === "string" && /^#[0-9a-fA-F]{6}$/.test(data.accentColor) ? data.accentColor : "",
    logoUrl: gcPortal.cleanLogoUrl(data.logoUrl),
    supersByJob: {},
    jobIdsInclude: cleanIds(data.jobIdsInclude), jobIdsExclude: cleanIds(data.jobIdsExclude),
    simproCustomerIds: custIds,   // v737: match jobs by Simpro customer (≤10, digits)
    revoked: false,
    createdAt: new Date().toISOString(),
    createdBy: String(data.by || ""),
  };
  if (isDesign) doc.audience = "designer";   // v757
  await db.collection("gc_links").doc(token).set(doc);
  const customers = custIds.map((id) => ({ id, name: customerNames[id] || "" }));
  let jobCount = null;
  try {
    jobCount = await gcPortalRebuildMirror(doc);
  } catch (e) {
    functions.logger.error("[gcPortal] link created, mirror build failed (heal will retry)", { gcKey, slug, message: e.message });
    try { await db.collection("gc_portal").doc(portalId).set({ gcKey, projectionVersion: 0 }, { merge: true }); } catch (e2) { /* heal still sees a missing stamp */ }
    return { token, slug, portalId, jobCount: null, pending: true, customers };
  }
  functions.logger.info("[gcPortal] link created", { gcKey, slug, jobCount, customers: custIds.length });
  if (!isDesign) await gcSyncPortalQuotesSafe([gcKey]);   // v794: the builder's pending quotes
  return { token, slug, portalId, jobCount, customers };
});

// v407 — per-super link (Koy: "create a link for each individual super … so
// they only see the jobs they are in charge of"). A CHILD of the company link:
// same gcKey + portalId (same mirror), `kind:"super"`, the contact's stable id
// as `viewContactId`, and a server-maintained `jobIdsView`. Deliberately NO
// contacts (email keeps routing through the company link's per-job
// assignment — no double digests), NO includes/excludes (it never shapes the
// mirror), and NO parent token on the doc (the super can read their own link
// doc; the company URL must never sit there). Filter, not wall (Koy 2026-09-15).
// Idempotent per contact: an existing active super link is returned as-is.
exports.gcPortalCreateSuperLink = functions.https.onCall(async (data) => {
  await requireAdmin(data);
  const parentToken = String(data.token || "");
  const contactId = String(data.contactId || "");
  if (!parentToken || !/^c_[a-f0-9]{6,24}$/.test(contactId)) throw new functions.https.HttpsError("invalid-argument", "token and contactId are required");
  const parentSnap = await db.collection("gc_links").doc(parentToken).get();
  if (!parentSnap.exists) throw new functions.https.HttpsError("not-found", "no such link");
  const parent = parentSnap.data();
  if (parent.revoked === true) throw new functions.https.HttpsError("failed-precondition", "company link is revoked");
  if (parent.kind === "super") throw new functions.https.HttpsError("failed-precondition", "a super link can't have its own super links");
  const contact = (Array.isArray(parent.contacts) ? parent.contacts : []).find((c) => c && c.id === contactId);
  if (!contact) throw new functions.https.HttpsError("not-found", "that contact isn't on this link");
  const existing = await db.collection("gc_links").where("gcKey", "==", parent.gcKey).where("revoked", "==", false).get();
  const dup = existing.docs.map((d) => d.data()).find((l) => l.kind === "super" && l.viewContactId === contactId);
  if (dup) return { token: dup.token, slug: dup.slug, existing: true };
  const viewName = String(contact.name || "").trim().slice(0, 60) || "Super";
  const token = gcPortal.makeToken();
  const label = String(parent.label || "").slice(0, 80) + " — " + viewName;
  const doc = {
    token, slug: gcPortal.makeSlug(label), label, gc: parent.gc, gcKey: parent.gcKey, portalId: parent.portalId,
    kind: "super", viewContactId: contactId, viewName,
    jobIdsView: gcPortal.jobIdsViewFor(existing.docs.map((d) => d.data()), contactId),
    contacts: [], supersByJob: {}, jobIdsInclude: [], jobIdsExclude: [],
    accentColor: parent.accentColor || "", logoUrl: parent.logoUrl || "",
    revoked: false, createdAt: new Date().toISOString(), createdBy: String(data.by || ""),
  };
  await db.collection("gc_links").doc(token).set(doc);
  functions.logger.info("[gcPortal] super link created", { gcKey: parent.gcKey, viewName, jobs: doc.jobIdsView.length });
  return { token, slug: doc.slug, jobCount: doc.jobIdsView.length };
});

// v409 — per-link web-app manifest. GET /gc/manifest/<token> on the app's own
// origin is rewritten by vercel.json to this function (browsers require a
// same-origin, fetchable manifest for Add-to-Home-Screen; data:/blob: manifests
// are not reliable on iOS). Read-only: one gc_links get; revoked/missing → 404.
// Short public cache so a label/accent edit shows up within minutes.
exports.gcPortalManifest = functions.https.onRequest(async (req, res) => {
  try {
    if (req.method !== "GET") { res.status(405).send("GET only"); return; }
    const token = String((req.query && req.query.token) || "").trim();
    res.set("Cache-Control", "public, max-age=300");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(token)) { res.status(404).json({}); return; }
    const snap = await db.collection("gc_links").doc(token).get();
    const manifest = gcPortal.portalManifestFor(snap.exists ? snap.data() : null);
    if (!manifest) { res.status(404).json({}); return; }
    res.set("Content-Type", "application/manifest+json; charset=utf-8");
    res.status(200).send(JSON.stringify(manifest));
  } catch (e) {
    functions.logger.error("[gcPortalManifest]", e && e.message);
    res.status(500).json({});
  }
});

// v410 — the portal page itself. GET /p/<token> is rewritten by vercel.json to
// this function, which fetches the app's built index.html from the site and
// returns it with this link's manifest/title/theme baked into <head>
// (gcPortal.portalHtmlFor). Same bundle, same service worker, same everything —
// only the identity tags differ. Not cached (a deploy must show up at once);
// the SW still keeps its own copy for offline. Unknown/revoked token → the
// untouched shell (the app then shows its own "link isn't active" state).
const GC_APP_ORIGIN = "https://homestead-electric.vercel.app";
exports.gcPortalHtml = functions.https.onRequest(async (req, res) => {
  try {
    if (req.method !== "GET" && req.method !== "HEAD") { res.status(405).send("GET only"); return; }
    const token = String((req.query && req.query.token) || "").trim();
    res.set("Cache-Control", "no-store");
    const shellRes = await fetch(GC_APP_ORIGIN + "/", { headers: { accept: "text/html" } });
    if (!shellRes.ok) { res.status(502).send("The portal is briefly unavailable — try again in a minute."); return; }
    const shell = await shellRes.text();
    let link = null;
    if (/^[A-Za-z0-9_-]{1,64}$/.test(token)) {
      const snap = await db.collection("gc_links").doc(token).get();
      if (snap.exists) link = snap.data();
    }
    res.set("Content-Type", "text/html; charset=utf-8");
    res.status(200).send(gcPortal.portalHtmlFor(shell, link));
  } catch (e) {
    functions.logger.error("[gcPortalHtml]", e && e.message);
    res.status(500).send("The portal is briefly unavailable — try again in a minute.");
  }
});

// v789 — the portal link's preview image with the builder's logo (Koy
// 2026-12-11: "like homestead x Robisons logo"). GET /gc/card/<token> is
// rewritten by vercel.json to here. A live link with a logo → the drawn PNG
// (functions/portalCard.js); anything else (no logo, revoked, logo won't load)
// → a redirect to the plain Homestead card. Read-only: one gc_links read.
const portalCard = require("./portalCard.js");
const PLAIN_CARD = "https://homestead-electric.vercel.app/og-portal.png?v=1";
const PLAIN_ICON = "https://homestead-electric.vercel.app/icon-512.png";
exports.gcPortalCardImage = functions.runWith({ memory: "512MB", timeoutSeconds: 30 }).https.onRequest(async (req, res) => {
  try {
    if (req.method !== "GET" && req.method !== "HEAD") { res.status(405).send("GET only"); return; }
    const token = String((req.query && req.query.token) || "").trim();
    let link = null;
    if (/^[A-Za-z0-9_-]{1,64}$/.test(token)) {
      const snap = await db.collection("gc_links").doc(token).get();
      if (snap.exists) link = snap.data();
    }
    const logo = link && link.revoked !== true ? gcPortal.cardLogoFor(link) : "";   // v791: our copies first
    // v794: kind=icon (the /gc/icon/ rewrite) draws the home screen icon
    // instead (longhorn over their logo); no logo or a failed draw → our
    // longhorn icon, like before.
    const isIcon = String((req.query && req.query.kind) || "") === "icon";
    const png = logo ? (isIcon ? await portalCard.iconFor(logo, Number(req.query.s) || 512) : await portalCard.cardFor(logo)) : null;
    if (!png) { res.set("Cache-Control", "public, max-age=300"); res.redirect(302, isIcon ? PLAIN_ICON : PLAIN_CARD); return; }
    res.set("Content-Type", "image/png");
    // v791: a day's cache only for the versioned address (?v= changes with the
    // logo and the look); a bare /gc/card/<token> is kept 5 minutes, so an old
    // look never sticks (Aspen Lane showed the v789 white box after v790).
    res.set("Cache-Control", (req.query && req.query.v) ? "public, max-age=86400, s-maxage=86400" : "public, max-age=300, s-maxage=300");
    res.status(200).send(png);
  } catch (e) {
    functions.logger.error("[gcPortalCardImage]", e && e.message);
    res.redirect(302, String((req.query && req.query.kind) || "") === "icon" ? PLAIN_ICON : PLAIN_CARD);
  }
});

// v741 — FieldInk contractor link notices (Koy 2026-12-07: "probably both").
// A GC or designer marking up a FieldInk contractor link (field-ink
// shares/<id>, kind:'contractor') gets Koy ONE notice per sitting: a phone
// alert on the sitting's first post and a Needs you / My Day "From Claude"
// flag (claude_flags, the flag.post shape) whose count later posts update
// silently. Public, CORS *, POST only; the FieldInk client may use
// navigator.sendBeacon (text/plain JSON). The share is checked server-side by
// reading it from field-ink over the Firestore REST API (that collection is
// public-read by design; nothing is ever written to field-ink). Pure half:
// functions/fieldinkNotice.js (gate: scripts/fieldink-notice-test.js).
// Writes only claude_flags/<flg_…> and fieldink_ext_notices/<shareId> (the
// per-share rate state: ≤6 pushes an hour, ≤1 per 3 minutes, ≤12 new sittings
// an hour). Both collections are server-only (catch-all deny in the rules).
const _fiNotice = require("./fieldinkNotice.js");
const FIELDINK_REST_KEY = "AIzaSyBOMWFvxcoy-M8Nd14tD-oKeJGFy-7YzNo"; // field-ink's public web apiKey (ships in both apps' bundles)
exports.fieldinkContractorNotice = functions.https.onRequest(async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  res.set("Access-Control-Max-Age", "3600");
  res.set("Cache-Control", "no-store");
  if (req.method === "OPTIONS") { res.status(204).send(""); return; }
  if (req.method !== "POST") { res.status(405).json({ ok: false, error: "POST only" }); return; }
  try {
    const parsed = _fiNotice.parseBody(req.body, req.rawBody);
    if (parsed.error) { res.status(400).json({ ok: false, error: parsed.error }); return; }
    const chk = _fiNotice.checkBody(parsed.body);
    if (chk.error) { res.status(400).json({ ok: false, error: chk.error }); return; }
    const v = chk.v;

    // The share, from field-ink (public read, no auth).
    const url = "https://firestore.googleapis.com/v1/projects/field-ink/databases/(default)/documents/shares/"
      + encodeURIComponent(v.shareId) + "?key=" + FIELDINK_REST_KEY;
    let shareRes;
    try { shareRes = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) }); }
    catch (e) { functions.logger.warn("[fieldinkContractorNotice] share read failed", e && e.message); res.status(200).json({ ok: false, why: "try again later" }); return; }
    if (shareRes.status === 404) { res.status(200).json({ ok: false, why: "not found" }); return; }
    if (!shareRes.ok) { functions.logger.warn("[fieldinkContractorNotice] share read status", shareRes.status); res.status(200).json({ ok: false, why: "try again later" }); return; }
    const sc = _fiNotice.checkShare(_fiNotice.decodeDoc(await shareRes.json()));
    if (!sc.ok) { res.status(200).json({ ok: false, why: sc.why }); return; }
    const share = sc.share;

    const jobSnap = await db.collection("jobs").doc(share.ccJobId).get();
    const raw = jobSnap.exists ? jobSnap.data() : null;
    const job = raw && raw.data && typeof raw.data === "object" ? raw.data : null;
    if (!job) { res.status(200).json({ ok: false, why: "no job" }); return; }

    // v749 (Koy 2026-12-08: "I want it to go to the job under GC request"): a
    // sitting is ONE request in the job's GC requests (gc_requests + its crew
    // copy gc_inbox), not a "From Claude" flag. Later posts in the sitting
    // update its text; a post after it was marked seen opens it again.
    const flagId = _fiNotice.flagIdFor(v.shareId, v.session);
    const reqRef = db.collection("gc_requests").doc("fi_" + flagId.replace(/^flg_/, ""));
    const rateRef = db.collection("fieldink_ext_notices").doc(v.shareId);
    const out = await db.runTransaction(async (tx) => {
      const [reqSnap, rateSnap] = await tx.getAll(reqRef, rateRef);
      const prior = reqSnap.exists ? reqSnap.data() : null;
      const nowMs = Date.now(), nowIso = new Date(nowMs).toISOString();
      const rd = _fiNotice.rateDecision(rateSnap.exists ? rateSnap.data() : null, nowMs, !prior);
      if (!rd.allowSitting) return { why: "busy" };
      const n = _fiNotice.buildNotice(v, share, job, null, nowIso);   // gates + push words
      if (n.why) return { why: n.why };
      const doc = gcPortal.markupRequestFrom(v, share, job, v.shareId, nowIso);
      const next = prior
        ? { ...doc, createdAt: prior.createdAt || nowIso, reply: prior.reply || "",
          ...(prior.status && prior.status !== "new" ? { handledBy: "", handledAt: "" } : { handledBy: prior.handledBy || "", handledAt: prior.handledAt || "" }) }
        : doc;
      tx.set(reqRef, next);
      if (!prior) tx.set(rateRef, { ...rd.next, shareId: v.shareId, updatedAt: nowIso });
      return { push: rd.push && !prior, notice: n, req: next, reopened: !!(prior && prior.status && prior.status !== "new") };
    });
    if (out.why) { res.status(200).json({ ok: false, why: out.why }); return; }
    await gcWriteInboxCopy(reqRef.id, out.req);
    await gcAutoLand(reqRef.id);   // v802: nothing to put on the job; it shows as New on GC Requests without a Mark seen
    await gcRecountInbox();

    let pushed = false;
    if (out.push) {
      try {
        await sendToName("Koy", { title: out.notice.push.title, body: out.notice.push.body, jobId: share.ccJobId, section: "GC Requests" });
        pushed = true;
      } catch (e) { functions.logger.warn("[fieldinkContractorNotice] push failed", e && e.message); }
    }
    functions.logger.info("[fieldinkContractorNotice]", { share: v.shareId.slice(0, 8), result: out.notice.result, marks: v.marks, pushed });
    res.status(200).json({ ok: true, pushed });
  } catch (e) {
    functions.logger.error("[fieldinkContractorNotice]", e && e.message);
    res.status(500).json({ ok: false, error: "try again later" });
  }
});

// v776 ★CREW MARK ALERT★ (Koy 2026-12-09: "an alert would be nice"). A crew
// member marking a plan from their FieldInk /crew link: one My Day "From Claude"
// item per sitting (claude_flags) + one phone alert to Koy on its first post.
// Identity is the phone's own field-ink sign-in: crewdevices/<uid> and its
// crewroster row are read WITH the phone's ID token, so Firestore checks the
// token and FieldInk's rules (self-read only). Nothing is written to field-ink.
// Writes claude_flags/<flg_…> and fieldink_crew_notices/<shareId> (rate state;
// server-only by the catch-all deny). Pure half: functions/fieldinkNotice.js.
exports.fieldinkCrewNotice = functions.https.onRequest(async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  res.set("Access-Control-Max-Age", "3600");
  res.set("Cache-Control", "no-store");
  if (req.method === "OPTIONS") { res.status(204).send(""); return; }
  if (req.method !== "POST") { res.status(405).json({ ok: false, error: "POST only" }); return; }
  try {
    const parsed = _fiNotice.parseBody(req.body, req.rawBody);
    if (parsed.error) { res.status(400).json({ ok: false, error: parsed.error }); return; }
    const chk = _fiNotice.checkCrewBody(parsed.body);
    if (chk.error) { res.status(400).json({ ok: false, error: chk.error }); return; }
    const v = chk.v;
    const uid = _fiNotice.tokenUid(v.idToken);
    if (!uid) { res.status(200).json({ ok: false, why: "not signed in" }); return; }
    const base = "https://firestore.googleapis.com/v1/projects/field-ink/databases/(default)/documents/";
    const getFi = async (path, withToken) => {
      const r = await fetch(base + path + "?key=" + FIELDINK_REST_KEY, { headers: { accept: "application/json", ...(withToken ? { authorization: "Bearer " + v.idToken } : {}) }, signal: AbortSignal.timeout(8000) });
      if (r.status === 404) return null;
      if (!r.ok) { const e = new Error("status " + r.status); e.status = r.status; throw e; }
      return _fiNotice.decodeDoc(await r.json());
    };
    let device, row, shareDoc;
    try {
      device = await getFi("crewdevices/" + encodeURIComponent(uid), true);
      row = device && device.crewId ? await getFi("crewroster/" + encodeURIComponent(String(device.crewId)), true) : null;
      shareDoc = await getFi("shares/" + encodeURIComponent(v.shareId), false);
    } catch (e) {
      const st = e && e.status;
      if (st === 401 || st === 403) { res.status(200).json({ ok: false, why: "not signed in" }); return; }
      functions.logger.warn("[fieldinkCrewNotice] field-ink read failed", e && e.message);
      res.status(200).json({ ok: false, why: "try again later" }); return;
    }
    const who = _fiNotice.checkCrewIdentity(device, row);
    if (!who.ok) { res.status(200).json({ ok: false, why: who.why }); return; }
    const sc = _fiNotice.checkCrewShare(shareDoc);
    if (!sc.ok) { res.status(200).json({ ok: false, why: sc.why }); return; }
    const share = sc.share;
    const jobSnap = await db.collection("jobs").doc(share.ccJobId).get();
    const raw = jobSnap.exists ? jobSnap.data() : null;
    const job = raw && raw.data && typeof raw.data === "object" ? raw.data : null;
    if (!job) { res.status(200).json({ ok: false, why: "no job" }); return; }

    const flagId = require("./duetWrites/claudeWork.js").flagId(_fiNotice.crewSittingKey(v.shareId, v.session));
    const flagRef = db.collection("claude_flags").doc(flagId);
    const rateRef = db.collection("fieldink_crew_notices").doc(v.shareId);
    const out = await db.runTransaction(async (tx) => {
      const [flagSnap, rateSnap] = await tx.getAll(flagRef, rateRef);
      const prior = flagSnap.exists ? flagSnap.data() : null;
      const nowMs = Date.now(), nowIso = new Date(nowMs).toISOString();
      const rd = _fiNotice.rateDecision(rateSnap.exists ? rateSnap.data() : null, nowMs, !prior);
      if (!rd.allowSitting) return { why: "busy" };
      const n = _fiNotice.buildCrewNotice(v, who, share, job, prior, nowIso);
      if (n.why) return { why: n.why };
      if (n.flag.patch) tx.set(flagRef, n.flag.doc, { merge: true }); else tx.set(flagRef, n.flag.doc);
      if (!prior) tx.set(rateRef, { ...rd.next, shareId: v.shareId, updatedAt: nowIso });
      return { push: rd.push && !prior, notice: n };
    });
    if (out.why) { res.status(200).json({ ok: false, why: out.why }); return; }
    let pushed = false;
    if (out.push) {
      try {
        await sendToName("Koy", { title: out.notice.push.title, body: out.notice.push.body, jobId: share.ccJobId });
        pushed = true;
      } catch (e) { functions.logger.warn("[fieldinkCrewNotice] push failed", e && e.message); }
    }
    functions.logger.info("[fieldinkCrewNotice]", { share: v.shareId.slice(0, 8), marks: v.marks, pushed });
    res.status(200).json({ ok: true, pushed });
  } catch (e) {
    functions.logger.error("[fieldinkCrewNotice]", e && e.message);
    res.status(500).json({ ok: false, error: "try again later" });
  }
});

exports.gcPortalSetRevoked = functions.runWith({ timeoutSeconds: 180, memory: "512MB" }).https.onCall(async (data) => {   // v744: rebuilds
  await requireAdmin(data);
  const token = String(data.token || "");
  const ref = db.collection("gc_links").doc(token);
  const snap = await ref.get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "no such link");
  const { gcKey, portalId } = snap.data();
  const revoking = data.revoked === true;
  // v407: a per-super link only makes sense under an ACTIVE company link — never
  // bring one back on its own (it would mint a mirror for a GC whose company
  // access is off). Reactivate the company link first.
  if (!revoking && snap.data().kind === "super") {
    const company = await db.collection("gc_links").where("gcKey", "==", gcKey).where("revoked", "==", false).get();
    if (!company.docs.some((d) => d.data().kind !== "super")) throw new functions.https.HttpsError("failed-precondition", "reactivate the company link first");
  }
  await ref.update({ revoked: revoking, revokedAt: new Date().toISOString() });
  if (revoking) {
    // Revocation MUST cut off mirror access. The mirror is gated only by its
    // portalId, and a revoked holder's browser already saw that portalId (it
    // subscribed to gc_portal/{portalId}/jobs). So on ANY revoke we retire the
    // OLD portalId — either tear the mirror down (last link) or ROTATE it to a
    // fresh id the ex-holder never saw (siblings remain). Never leave the old
    // mirror readable. (Review finding: teardown-only-on-last-revoke leaked.)
    const remainingAll = await db.collection("gc_links")
      .where("gcKey", "==", gcKey).where("revoked", "==", false).get();
    // v407 cascade: revoking the LAST company link takes every per-super child
    // down with it (Koy: "revoke on the company link revokes every child too").
    // Revoking a child touches only that child (it isn't a company link, so
    // this branch never fires for it).
    let remainingDocs = remainingAll.docs;
    if (snap.data().kind !== "super" && !remainingDocs.some((d) => d.data().kind !== "super") && remainingDocs.length) {
      const b = db.batch();
      remainingDocs.forEach((d) => b.update(d.ref, { revoked: true, revokedAt: new Date().toISOString(), revokedBy: "cascade" }));
      await b.commit();
      functions.logger.info("[gcPortal] super links revoked with company link", { gcKey, count: remainingDocs.length });
      remainingDocs = [];
    }
    const remaining = { empty: remainingDocs.length === 0, docs: remainingDocs, size: remainingDocs.length };
    const dropOldMirror = async () => {
      if (!portalId) return;
      const jobs = await db.collection("gc_portal").doc(portalId).collection("jobs").get();
      await gcPortalCommitChunked(jobs.docs.map((d) => ({ ref: d.ref, op: "delete" })));
      await gcPortalDropQuotes(portalId);   // v794
      await db.collection("gc_portal").doc(portalId).delete().catch(() => {});
    };
    if (remaining.empty) {
      await dropOldMirror();
      functions.logger.info("[gcPortal] last link revoked — mirror deleted", { gcKey });
    } else if (portalId) {
      // Rotate: mint a new portalId, move every remaining active link onto it,
      // rebuild the mirror there, then delete the old (now-orphaned) mirror the
      // revoked holder could still read.
      const newPortalId = gcPortal.makeToken();
      const batch = db.batch();
      remaining.docs.forEach((d) => batch.update(d.ref, { portalId: newPortalId }));
      await batch.commit();
      await gcPortalRebuildMirror({ gcKey, portalId: newPortalId });
      await dropOldMirror();
      await gcSyncPortalQuotesSafe([gcKey]);   // v794: the quotes follow onto the new mirror
      functions.logger.info("[gcPortal] link revoked — mirror rotated", { gcKey, links: remaining.size });
    }
  } else {
    // Un-revoke → reconcile onto the GC's CURRENT canonical mirror before
    // rebuilding. If another active link already exists for this GC, adopt its
    // portalId so we don't strand a divergent second mirror. Otherwise mint a
    // FRESH portalId — NEVER reuse this link's stored portalId (review finding:
    // after a prior rotation it points at a RETIRED mirror a revoked holder may
    // have memorized; resurrecting it would re-grant them access).
    let targetPortalId = gcPortal.makeToken();
    // Any other active link works — createLink keeps them on one shared
    // portalId; no orderBy (would force a composite index on two equalities).
    const active = await db.collection("gc_links")
      .where("gcKey", "==", gcKey).where("revoked", "==", false).limit(2).get();
    const other = active.docs.find((d) => d.id !== token);
    if (other && other.data().portalId) {
      targetPortalId = other.data().portalId;
    }
    await ref.update({ portalId: targetPortalId });
    await gcPortalRebuildMirror({ ...snap.data(), portalId: targetPortalId, revoked: false });
    await gcSyncPortalQuotesSafe([gcKey]);   // v794
  }
  return { ok: true };
});

// v744 (Koy 2026-12-07: "should be able to both revoke and delete them as
// well"): delete a link for good. Only a REVOKED link can be deleted, so the
// revoke path above has already cut off (or rotated) the mirror; the office
// button revokes first, then deletes. Deleting the builder's last company link
// also deletes its per-super links (all revoked by the cascade). The GC's
// requests (gc_requests / gc_inbox) stay: they are the job history.
exports.gcPortalDeleteLink = functions.https.onCall(async (data) => {
  await requireAdmin(data);
  const token = String(data.token || "");
  if (!token) throw new functions.https.HttpsError("invalid-argument", "token is required");
  const ref = db.collection("gc_links").doc(token);
  const snap = await ref.get();
  if (!snap.exists) return { ok: true, deleted: 0 };
  const l = snap.data() || {};
  if (l.revoked !== true) throw new functions.https.HttpsError("failed-precondition", "Revoke the link before deleting it.");
  const refs = [ref];
  if (l.kind !== "super" && l.gcKey) {
    const same = await db.collection("gc_links").where("gcKey", "==", l.gcKey).get();
    const otherCompany = same.docs.some((d) => d.id !== token && d.data().kind !== "super");
    if (!otherCompany) same.docs.forEach((d) => { if (d.id !== token && d.data().kind === "super" && d.data().revoked === true) refs.push(d.ref); });
  }
  const b = db.batch();
  refs.forEach((r) => b.delete(r));
  await b.commit();
  functions.logger.info("[gcPortal] link deleted", { gcKey: l.gcKey, kind: l.kind || "company", deleted: refs.length });
  return { ok: true, deleted: refs.length };
});

// Clean the mirror when a job is HARD-deleted (onJobUpdate never fires on
// delete, so without this the subdoc would orphan). Resolves the job's GC →
// active link → portalId and drops the subdoc. Fire-and-forget.
exports.gcPortalOnJobDelete = functions.firestore
  .document("jobs/{jobId}")
  .onDelete(async (snap, ctx) => {
    try {
      const job = (snap.data() || {}).data;
      const pids = new Set();
      const gcKey = gcPortal.gcKeyOf(job && job.gc);
      if (gcKey) {
        const ls = await db.collection("gc_links")
          .where("gcKey", "==", gcKey).where("revoked", "==", false).limit(1).get();
        if (!ls.empty && ls.docs[0].data().portalId) pids.add(ls.docs[0].data().portalId);
      }
      // v737: portals that held it by Simpro customer or force-include too
      const custId = job ? gcPortal.customerIdFor(job, await gcLoadCustomerMap()) : "";
      const qs = [db.collection("gc_links").where("jobIdsInclude", "array-contains", ctx.params.jobId).get()];
      if (custId) qs.push(db.collection("gc_links").where("simproCustomerIds", "array-contains", custId).get());
      (await Promise.all(qs)).forEach((s) => s.docs.forEach((d) => { const l = d.data(); if (l.revoked !== true && l.portalId) pids.add(l.portalId); }));
      for (const pid of pids) {
        await db.collection("gc_portal").doc(pid).collection("jobs").doc(ctx.params.jobId).delete().catch(() => {}); // eslint-disable-line no-await-in-loop
      }
    } catch (e) {
      functions.logger.warn("[gcPortal] job-delete cleanup error (non-fatal)", e.message);
    }
    return null;
  });

// Update office-managed link fields (contacts, accent, label). Explicit field
// allowlist — never a blind merge of caller data onto the link doc.
exports.gcPortalUpdateLink = functions.runWith({ timeoutSeconds: 180, memory: "512MB" }).https.onCall(async (data) => {   // v744: rebuilds
  await requireAdmin(data);
  return gcUpdateLinkCore(data);
});
// v760: the callable's body, factored out (two callers): the Contractors tab's
// Save (above, admin PIN) and duetApi's gcLink.edit (gcDeps.updateLink, after
// Koy's yes on a preview). One function, never a copy.
async function gcUpdateLinkCore(data) {
  const token = String(data.token || "");
  const ref = db.collection("gc_links").doc(token);
  const snap = await ref.get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "no such link");
  const patch = {};
  // Phase 0 fix: this used to slice() the raw caller array straight onto the
  // doc — skipping email validation AND skipping id preservation, which broke
  // the whole point of keying assignments by contact id instead of name.
  // Always route through the same normalizer create/self-service use.
  if (Array.isArray(data.contacts)) patch.contacts = normalizeGcContacts(data.contacts);
  if (typeof data.accentColor === "string" && (data.accentColor === "" || /^#[0-9a-fA-F]{6}$/.test(data.accentColor))) patch.accentColor = data.accentColor;
  if (typeof data.logoUrl === "string") patch.logoUrl = gcPortal.cleanLogoUrl(data.logoUrl);
  if (typeof data.label === "string" && data.label.trim()) patch.label = data.label.trim();
  if (data.supersByJob && typeof data.supersByJob === "object" && !Array.isArray(data.supersByJob)) patch.supersByJob = data.supersByJob;
  // Per-job super assignment from the office (Koy 2026-09-15: "CC is the source
  // of truth always"). Field-path writes per job — never a whole-map replace —
  // so an office click can't clobber a super the GC assigned on ANOTHER job a
  // moment earlier. Same limits as the GC's own `assign` submit (cleanSupersPatch).
  // A patch and a full-map replace can't share one update() (parent + child
  // field conflict), so the targeted patch wins when both arrive.
  const supersPatch = gcPortal.cleanSupersPatch(data.supersByJobPatch);
  if (supersPatch) {
    delete patch.supersByJob;
    Object.keys(supersPatch).forEach((jid) => { patch["supersByJob." + jid] = supersPatch[jid]; });
  }
  const cleanIds = (a) => a.map(String).filter(Boolean).slice(0, 500);
  let membershipChanged = false;
  let jobOpUsed = false;   // v773: lists changed by array ops → rebuild from a fresh read
  if (Array.isArray(data.jobIdsInclude)) { patch.jobIdsInclude = cleanIds(data.jobIdsInclude); membershipChanged = true; }
  if (Array.isArray(data.jobIdsExclude)) { patch.jobIdsExclude = cleanIds(data.jobIdsExclude); membershipChanged = true; }
  // v773: the job card's Design team pick sends one job to add or remove, so
  // it works from the link as stored now (no whole-list resend from the job).
  if ((data.jobIdAdd != null && data.jobIdAdd !== "") || (data.jobIdRemove != null && data.jobIdRemove !== "")) {
    if (snap.data().kind === "super") throw new functions.https.HttpsError("failed-precondition", "per-super links follow their company link");
    const base = snap.data();
    const next = gcPortal.applyJobLinkChange(patch.jobIdsInclude || base.jobIdsInclude, patch.jobIdsExclude || base.jobIdsExclude, data.jobIdAdd, data.jobIdRemove);
    if (!next) throw new functions.https.HttpsError("invalid-argument", "jobIdAdd / jobIdRemove: one job id");
    if (next.changed) {
      membershipChanged = true;
      const fullLists = Array.isArray(data.jobIdsInclude) || Array.isArray(data.jobIdsExclude);
      const oneOp = !(data.jobIdAdd != null && data.jobIdAdd !== "" && data.jobIdRemove != null && data.jobIdRemove !== "");
      if (!fullLists && oneOp) {
        // Array ops, not a whole-list write: two quick taps (or the office's
        // Link a job at the same moment) can't undo each other.
        const FV = admin.firestore.FieldValue;
        if (data.jobIdAdd != null && data.jobIdAdd !== "") {
          patch.jobIdsInclude = FV.arrayUnion(String(data.jobIdAdd));
          patch.jobIdsExclude = FV.arrayRemove(String(data.jobIdAdd));
        } else {
          patch.jobIdsInclude = FV.arrayRemove(String(data.jobIdRemove));
        }
        jobOpUsed = true;
      } else { patch.jobIdsInclude = next.include; patch.jobIdsExclude = next.exclude; }
    }
  }
  // v737: Simpro customer ids — full replace, validated (≤10, digits only).
  const isDesignLink = snap.data().audience === "designer";   // v757: design teams follow no Simpro customer
  if (!isDesignLink && data.simproCustomerIds !== undefined && data.simproCustomerIds !== null) {
    const ids = gcPortal.cleanCustomerIds(data.simproCustomerIds);
    if (!ids) throw new functions.https.HttpsError("invalid-argument", "simproCustomerIds: up to 10 Simpro customer numbers (digits only)");
    if (snap.data().kind === "super") throw new functions.https.HttpsError("failed-precondition", "per-super links follow their company link's customers");
    patch.simproCustomerIds = ids;
    membershipChanged = true;
  }
  if (!Object.keys(patch).length) return { ok: true, noop: true };
  patch.updatedAt = new Date().toISOString();
  await ref.update(patch);
  // v756: a contact just added with email on, or just switched on, gets the
  // one-time welcome email (test mode sends it to the test inbox instead).
  let welcome = null;
  if (patch.contacts && snap.data().kind !== "super" && snap.data().revoked !== true) {
    const targets = gcNotify.welcomeTargets(snap.data().contacts || [], patch.contacts, snap.data().welcomed);
    if (targets.length) welcome = await gcSendWelcomes({ ...snap.data(), ...patch, token }, targets);
  }
  // v407: an assignment change moves jobs on/off every per-super link of this GC
  if (supersPatch) await gcPortalSyncSuperViews(snap.data().gcKey);
  // v757: a design team's questions follow its people's names → a new person
  // or a renamed team rebuilds its mirror too.
  if (isDesignLink && (patch.contacts || patch.label)) membershipChanged = true;
  // membership change (include/exclude) → rebuild so the mirror reflects it now
  if (membershipChanged && snap.data().revoked !== true) {
    if (jobOpUsed) await gcPortalRebuildMirror({ ...((await ref.get()).data() || {}) });
    else await gcPortalRebuildMirror({ ...snap.data(), ...patch });
    await gcSyncPortalQuotesSafe([snap.data().gcKey]);   // v794: a quote hidden or shown again
  }
  return { ok: true, welcome };
}

// v827 (Koy 2026-12-30: "Still shows"): a link changed outside the Contractors tab's own
// Save (Claude's cc_write_doc, or an undo of it) saved the hide but left the builder's
// page as it was, because only Save and Refresh portal rebuilt it. duetApi calls this
// after such a change (gcDeps.refreshPortal): the same rebuild + quote sync as Refresh
// portal. → { jobCount, quoteCount } or { skipped }.
async function gcRefreshPortalFor(token) {
  const snap = await db.collection("gc_links").doc(String(token)).get();
  const l = snap.exists ? (snap.data() || {}) : null;
  if (!l || l.revoked === true || l.kind === "super" || !l.gcKey || !l.portalId) return { skipped: true };
  const jobCount = await gcPortalRebuildMirror(l);
  const quotes = await gcSyncPortalQuotesSafe([l.gcKey]);
  return { jobCount, quoteCount: quotes ? quotes.shown : null };
}

// v756: which portal tip today (one a day, same for every builder that day).
function gcDayIndex() { return Math.floor(Date.now() / 86400000); }
// v756 (Koy 2026-12-08: a one-time welcome email "when you turn a builder
// on"): renders gcNotify.welcomeContent for each contact and sends it through
// sendGcMail (so test mode reroutes it to the test inbox, subject marked).
// Only a real send (test mode off) marks the contact welcomed on the link
// (link.welcomed.<contactId> = ISO), so the builder still gets theirs once
// email goes live. → { sent, failed, to: [addresses], soakedTo }.
async function gcSendWelcomes(link, contacts) {
  const cfg = await gcLoadMailConfig();
  let jobCount = 0;
  try {
    const js = await db.collection("gc_portal").doc(String(link.portalId)).collection("jobs").get();
    jobCount = js.docs.map((d) => d.data()).filter((j) => j && !gcNotify.isComplete(j)).length;
  } catch (e) {}
  const w = link.audience === "designer"   // v757: design team's own welcome
    ? gcEmail.designWelcomeEmail(gcEmail.brandFor(link, cfg.origin), jobCount, gcPortalUrl(cfg.origin, link.token))
    : gcEmail.welcomeEmail(gcEmail.brandFor(link, cfg.origin), jobCount, gcPortalUrl(cfg.origin, link.token));
  const html = w.html;
  const out = { sent: 0, failed: 0, to: [], soakedTo: cfg.soakTo || null };
  const marks = {};
  for (const c of contacts.slice(0, 20)) {
    const addr = String(c.emailAddr || "").trim();
    if (await sendGcMail({ to: addr, subject: w.subject, html, meta: { kind: "invite", label: link.label || link.gc, token: link.token, portalId: link.portalId } })) {   // eslint-disable-line no-await-in-loop
      out.sent++; out.to.push(addr);
      if (!cfg.soakTo) marks["welcomed." + String(c.id)] = new Date().toISOString();
    } else out.failed++;
  }
  if (Object.keys(marks).length) {
    try { await db.collection("gc_links").doc(String(link.token)).update(marks); }
    catch (e) { functions.logger.warn("[gcWelcome] mark failed", e.message); }
  }
  functions.logger.info("[gcWelcome]", { portal: link.portalId, sent: out.sent, failed: out.failed, soak: !!cfg.soakTo });
  return out;
}
// Office: "Send welcome email" on a link card — every contact with email on
// who hasn't had one yet (again:true → all of them). Admin PIN.
exports.gcPortalSendWelcome = functions.https.onCall(async (data) => {
  await requireAdmin(data);
  const token = String(data.token || "");
  const snap = await db.collection("gc_links").doc(token).get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "no such link");
  const link = snap.data();
  if (link.revoked === true) throw new functions.https.HttpsError("failed-precondition", "this link is off");
  if (link.kind === "super") throw new functions.https.HttpsError("failed-precondition", "super links get no email; send it from the company link");
  const cfg = await gcLoadMailConfig();
  if (!cfg.key) throw new functions.https.HttpsError("failed-precondition", "Email isn't set up yet (gc_config/mail has no key).");
  const targets = gcNotify.welcomeTargets(null, link.contacts || [], data.again === true ? {} : link.welcomed);
  if (!targets.length) return { sent: 0, failed: 0, to: [], soakedTo: cfg.soakTo || null, none: true };
  return gcSendWelcomes({ ...link, token }, targets);
});

exports.gcPortalBackfill = functions.runWith({ timeoutSeconds: 180, memory: "512MB" }).https.onCall(async (data) => {   // v744: rebuilds
  await requireAdmin(data);
  const token = String(data.token || "");
  const snap = await db.collection("gc_links").doc(token).get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "no such link");
  const jobCount = await gcPortalRebuildMirror(snap.data());
  const quotes = await gcSyncPortalQuotesSafe([snap.data().gcKey]);   // v794
  return { ok: true, jobCount, quoteCount: quotes ? quotes.shown : null };
});

// Basic per-token throttle on the public, token-authed submit endpoint (Phase 0
// — previously a leaked/forwarded link had no ceiling on how many gc_requests
// it could file or how many times it could rewrite supersByJob). Firestore-
// backed (function instances share no memory) fixed window: resets every 10
// minutes, caps at 40 submissions per token per window — generous for a real
// contractor actively working a job, tight enough to blunt abuse of a leaked
// link. Runs inside a transaction so concurrent submits from the same token
// can't race past the cap.
const GC_SUBMIT_WINDOW_MS = 10 * 60 * 1000;
const GC_SUBMIT_MAX_PER_WINDOW = 40;
async function gcCheckRateLimit(token) {
  const ref = db.collection("gc_rate").doc(token);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const now = Date.now();
    const d = snap.exists ? snap.data() : null;
    if (!d || !d.windowStart || (now - d.windowStart) > GC_SUBMIT_WINDOW_MS) {
      tx.set(ref, { windowStart: now, count: 1 });
      return;
    }
    if (d.count >= GC_SUBMIT_MAX_PER_WINDOW) {
      throw new functions.https.HttpsError("resource-exhausted", "Too many requests — please slow down and try again in a few minutes.");
    }
    tx.update(ref, { count: d.count + 1 });
  });
}

// ─── GC PORTAL: two-way funnel (Piece 4) ────────────────────────────────────
// The GC portal calls gcPortalSubmit with their link TOKEN (the capability —
// NOT requireAppKey; the token is the auth). All GC-side writes route through
// here so no client ever writes gc_links, gc_portal, or gc_requests directly
// (rules deny all three). LINK self-service (assign super) applies immediately
// to the link doc; JOB-scoped actions (date/thread/punch/answer/file) file a
// gc_requests doc for the office to review — NEVER jobs/{id}. Contact/roster
// changes (Phase 0 fix) ALSO now file a gc_requests doc instead of writing
// live — that field drives who receives every future digest/instant email,
// so it shouldn't change without a human looking at it first.
// v749 (Koy 2026-12-07: "them a way to upload plans, photos etc that will sink
// to the app and drive folder. Some of the plans that we get are massive"): a
// builder's big file goes straight from their browser to Storage in pieces (a
// resumable upload session this function opens), never through a function
// body. The path is ours (gc_uploads/{portalId}/...), so gcPortalSubmit's
// bucket + prefix pin still holds, and the download token is set up front so
// the URL works the moment the upload finishes. ≤2 GB a file.
const GC_UPLOAD_BUCKET = "homestead-electric.firebasestorage.app";
exports.gcPortalUploadStart = functions.https.onCall(async (data) => {
  const token = String(data.token || "");
  const linkSnap = await db.collection("gc_links").doc(token).get();
  if (!linkSnap.exists) throw new functions.https.HttpsError("permission-denied", "invalid link");
  const link = linkSnap.data();
  if (link.revoked === true) throw new functions.https.HttpsError("permission-denied", "link revoked");
  await gcCheckRateLimit(token);
  const jobId = String(data.jobId || "");
  if (!jobId || jobId.length > 64) throw new functions.https.HttpsError("invalid-argument", "bad jobId");
  const onPortal = await gcPortalMirrorEntry(link.portalId, jobId);   // v794: a pending quote counts
  if (!onPortal.exists) throw new functions.https.HttpsError("permission-denied", "job not on this portal");
  const name = gcPortal.safeUploadName(data.name);
  const size = Number(data.size) || 0;
  const why = gcPortal.uploadRefusal(name, size);
  if (why) throw new functions.https.HttpsError("invalid-argument", name + ": " + why);
  const contentType = /^[\w.+-]+\/[\w.+-]+$/.test(String(data.contentType || "")) ? String(data.contentType) : "application/octet-stream";
  const origin = /^https:\/\/[^\s/]{3,200}$/.test(String(data.origin || "")) ? String(data.origin) : undefined;
  const crypto = require("crypto");
  const path = "gc_uploads/" + link.portalId + "/" + Date.now().toString(36) + crypto.randomBytes(4).toString("hex") + "_" + name.replace(/[^\w.-]+/g, "_").slice(0, 80);
  const dlToken = crypto.randomUUID();
  const file = admin.storage().bucket(GC_UPLOAD_BUCKET).file(path);
  const [uploadUrl] = await file.createResumableUpload({
    origin,
    metadata: { contentType, metadata: { firebaseStorageDownloadTokens: dlToken, gcPortal: link.portalId, gcJob: jobId, originalName: name } },
  });
  const url = "https://firebasestorage.googleapis.com/v0/b/" + GC_UPLOAD_BUCKET + "/o/" + encodeURIComponent(path) + "?alt=media&token=" + dlToken;
  return { uploadUrl, url, path, name };
});

// v771 (Koy 2026-12-09, voice): shared builder + designer jobs. The portal asks
// with its token; we answer, per job on its mirror, who the OTHER side is
// (builder for a design team, design team for a builder: label + logo only)
// and the files every side sent (gc_requests type "upload", from this company
// or a partner that holds the job right now). The link through the job is the
// mirrors' own membership: unlink a side (design team: take the job off its
// link; builder: hide the job) and the job, and its partner files, drop off.
// Also: the date a plan file went on the job when the job's Plans entry never
// recorded one (Storage's own upload time), so every plan shows "Added <date>".
// Read-only. Never returns a token, contact or anything else off a partner link.
exports.gcPortalShared = functions.runWith({ timeoutSeconds: 60, memory: "512MB" }).https.onCall(async (data) => {
  const token = String(data.token || "");
  if (!token || token.length > 80) throw new functions.https.HttpsError("permission-denied", "invalid link");
  const linkSnap = await db.collection("gc_links").doc(token).get();
  if (!linkSnap.exists) throw new functions.https.HttpsError("permission-denied", "invalid link");
  const link = linkSnap.data() || {};
  if (link.revoked === true || !link.portalId) throw new functions.https.HttpsError("permission-denied", "link revoked");
  const mine = { ...link, token };
  const jobsSnap = await db.collection("gc_portal").doc(String(link.portalId)).collection("jobs").get();
  const mirror = jobsSnap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) })).slice(0, 120);
  // v794: the builder's pending quotes too, so the files they sent to one list back ("From you").
  let quoteIds = [];
  if (gcPortal.sideOf(link) === "builder") {
    try { quoteIds = (await db.collection("gc_portal").doc(String(link.portalId)).collection("quotes").get()).docs.map((d) => d.id).slice(0, 60); }
    catch (e) { quoteIds = []; }
  }
  const jobIds = mirror.map((j) => String(j.id)).concat(quoteIds);
  const out = {};
  jobIds.forEach((id) => { out[id] = { partners: [], files: [] }; });
  const partnersBy = {};   // jobId -> [link]
  const linkForKey = async (k) => {
    const ls = await db.collection("gc_links").where("gcKey", "==", k).get();
    return ls.docs.map((d) => d.data()).filter((l) => l && l.revoked !== true && l.kind !== "super")
      .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")))[0] || null;
  };
  try {
    if (gcPortal.sideOf(link) === "builder") {
      // Design teams hold jobs only through their include lists.
      const ds = await db.collection("gc_links").where("audience", "==", "designer").get();
      const keys = [...new Set(ds.docs.map((d) => (d.data() || {}).gcKey).filter(Boolean))];
      for (const k of keys) {
        const m = await gcPortalGcMembership(k);   // eslint-disable-line no-await-in-loop
        if (!m || !m.portalId) continue;
        const first = await linkForKey(k);   // eslint-disable-line no-await-in-loop
        if (!first) continue;
        jobIds.forEach((id) => {
          if (gcPortal.jobBelongsToLink(id, {}, m, "")) (partnersBy[id] = partnersBy[id] || []).push(first);
        });
      }
    } else {
      // A design team's jobs: the builder portals that hold each one.
      const custMap = await gcLoadCustomerMap();
      const refs = jobIds.slice(0, 60).map((id) => db.collection("jobs").doc(id));
      const docs = refs.length ? await db.getAll(...refs) : [];
      const firstByKey = {};
      for (const d of docs) {
        if (!d.exists) continue;
        const job = (d.data() || {}).data || {};
        const custId = custMap ? gcPortal.customerIdFor(job, custMap) : "";
        const keys = (await gcPortalGcKeysForJob(d.id, job, custId)).filter((k) => k !== link.gcKey && !gcPortal.isDesignKey(k));   // eslint-disable-line no-await-in-loop
        for (const k of keys) {
          if (!(k in firstByKey)) firstByKey[k] = await linkForKey(k);   // eslint-disable-line no-await-in-loop
          if (firstByKey[k]) (partnersBy[d.id] = partnersBy[d.id] || []).push(firstByKey[k]);
        }
      }
    }
  } catch (e) { functions.logger.warn("[gcShared] partners", e.message); }
  // Files from every side on these jobs.
  const reqsByJob = {};
  try {
    for (let i = 0; i < jobIds.length; i += 30) {
      const chunk = jobIds.slice(i, i + 30);
      const qs = await db.collection("gc_requests").where("jobId", "in", chunk).get();   // eslint-disable-line no-await-in-loop
      qs.docs.forEach((d) => { const r = d.data() || {}; if (r.type === "upload") (reqsByJob[String(r.jobId)] = reqsByJob[String(r.jobId)] || []).push({ id: d.id, ...r }); });
    }
  } catch (e) { functions.logger.warn("[gcShared] files", e.message); }
  jobIds.forEach((id) => {
    const ps = partnersBy[id] || [];
    out[id] = { partners: ps.map(gcPortal.partnerView), files: gcPortal.sharedFilesView(reqsByJob[id] || [], mine, ps) };
  });
  // Plan files with no recorded date: Storage's own upload time.
  const planDates = {};
  try {
    const undated = [];
    mirror.forEach((j) => (Array.isArray(j.plans) ? j.plans : []).forEach((p) => { if (p && p.kind === "file" && !p.at && p.url) undated.push(String(p.url)); }));
    for (const url of [...new Set(undated)].slice(0, 40)) {
      const m = /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/([^/]+)\/o\/([^?]+)/.exec(url);
      if (!m || m[1] !== GC_UPLOAD_BUCKET) continue;
      let path = ""; try { path = decodeURIComponent(m[2]); } catch (e) { continue; }
      if (!/^jobs\//.test(path)) continue;
      try { const [meta] = await admin.storage().bucket(GC_UPLOAD_BUCKET).file(path).getMetadata(); if (meta && meta.timeCreated) planDates[url] = String(meta.timeCreated); } catch (e) { /* missing file: no date */ }   // eslint-disable-line no-await-in-loop
    }
  } catch (e) { functions.logger.warn("[gcShared] plan dates", e.message); }
  return { jobs: out, planDates, at: new Date().toISOString() };
});

// v750 (Koy 2026-12-08: "i just want plans uploaded by GC in a folder called
// 'GC uploads' or something, and then they can be sorted from there"): every
// file a builder sends, PDFs included, goes into the job's Drive folder under
// "GC uploads". Nothing goes through plan intake or MOST UPDATED; the office
// sorts from that folder. A job with no Drive folder yet: the files wait in a
// top-level "_GC uploads" folder, named with the job number and name.
// Results land on the request (driveSync) for the crew card. Never throws.
// v768 (Koy 2026-12-09: "as big a file as possible"): the copy runs in as many
// 9-minute runs as it takes (functions/gcDriveCopy.js). This trigger claims the
// request (gc_drive_copy/{id}, server-only) and does the first run; when time
// runs low the run saves where it is and bumps "round", which wakes
// gcDriveCopyContinue for the next run. Results land on the request (driveSync)
// for the crew card when the last file is done. Never throws.
const GC_DRIVE_COPY_MAX_ROUNDS = 60;   // 60 runs of ~7.5 min each = about 7 hours of copying per send
async function _gcDriveCopyRun(reqId, t0) {
  const stRef = db.collection("gc_drive_copy").doc(reqId);
  const reqRef = db.collection("gc_requests").doc(reqId);
  let st = {}, req = {};
  try {
    const [ss, rs] = await Promise.all([stRef.get(), reqRef.get()]);
    st = ss.exists ? (ss.data() || {}) : {};
    req = rs.exists ? (rs.data() || {}) : {};
  } catch (e) { functions.logger.error("[gcDriveCopy] read", e.message); return; }
  const atts = Array.isArray(req.attachments) ? req.attachments.slice(0, 10) : [];
  let more = false;
  try {
    const { drive, auth } = _driveFullClient();
    const bucket = admin.storage().bucket(GC_UPLOAD_BUCKET);
    let job = {};
    try { const js = await db.collection("jobs").doc(String(req.jobId)).get(); job = js.exists ? ((js.data() || {}).data || {}) : {}; } catch (e) {}
    let jobFolder = String(job.driveFolderId || "").trim();
    // v794: a pending quote's files go to its plan-intake quote folder ("Quote #N - name",
    // the folder that becomes the job's folder when the quote is signed), else _GC uploads.
    const quoteNo = gcPortal.isQuoteMirrorId(req.jobId) ? gcPortal.quoteNoKey(req.jobId) : "";
    if (!jobFolder && quoteNo) jobFolder = await gcQuoteDriveFolder(quoteNo);
    const label = (quoteNo ? "Quote #" + quoteNo + " " + (req.jobName || "") : ((req.simproNo ? "#" + req.simproNo + " " : "") + (req.jobName || job.name || ""))).trim();
    const FOLDER = "application/vnd.google-apps.folder";
    const childFolder = async (parent, nm) => {
      const hit = (await _driveListChildren(drive, parent)).find((f) => f.mimeType === FOLDER && f.name === nm);
      return hit ? hit.id : (await drive.files.create({ requestBody: { name: nm, mimeType: FOLDER, parents: [parent] }, fields: "id", supportsAllDrives: true })).data.id;
    };
    const r = await gcDriveCopy.copyStep(st, {
      atts,
      prepare: async (a, s) => {
        const m = String(a.url || "").match(/\/o\/([^?]+)/);
        let path = "";
        try { path = m ? decodeURIComponent(m[1]) : ""; } catch (e) { path = ""; }
        if (!/^gc_uploads\/[^/]+\/[^/]+$/.test(path) || path.split("/").some((seg) => seg === ".." || seg === ".")) return { skip: "not a portal upload" };
        const file = bucket.file(path);
        const [meta] = await file.getMetadata();
        const size = Number(meta.size) || 0;
        const mime0 = meta.contentType || "application/octet-stream";
        const name = gcPortal.gcUploadDriveName(a.name, mime0, jobFolder ? "" : label);
        const folderName = gcPortal.uploadsFolderFor(req.audience);   // v770: design team files → "Design uploads"
        if (!s.target) s.target = jobFolder ? await childFolder(jobFolder, folderName) : await childFolder(JOBS_PARENT_FOLDER_ID, "_" + folderName);
        return { name, mime: gcPortal.isPdfName(name, mime0) ? "application/pdf" : mime0, size, parentId: s.target, status: gcPortal.uploadsStatusFor(req.audience, !!jobFolder), file };
      },
      initSession: (p) => _driveResumableSession(auth, { name: p.name, mime: p.mime, parentId: p.parentId, size: p.size }),
      read: async (file, start, end) => (await file.download({ start, end }))[0],
      fetch,
      timeLeft: () => 540000 - (Date.now() - t0),
    });
    more = !!r.more;
  } catch (e) {
    functions.logger.error("[gcDriveCopy]", e.message);
    st.out = (st.out || []).concat([{ name: "", status: "failed", why: String(e.message || "").slice(0, 160) }]);
    more = false;
  }
  const round = Number(st.round) || 0;
  if (more && round < GC_DRIVE_COPY_MAX_ROUNDS) {
    try {
      await stRef.set({ i: st.i, session: st.session || "", offset: st.offset || 0, restarts: st.restarts || 0, target: st.target || "", out: st.out || [],
        state: "running", round: round + 1, at: new Date().toISOString() }, { merge: true });
      return;
    } catch (e) { functions.logger.error("[gcDriveCopy] handoff", e.message); }
  }
  const out = (st.out || []).slice();
  if (more) for (let k = Number(st.i) || 0; k < atts.length; k++) out.push({ name: atts[k].name || "", status: "failed", why: "ran out of time copying to Drive" });
  try {
    await reqRef.update({ driveSync: out, driveSyncAt: new Date().toISOString() });
    await db.collection("gc_inbox").doc(reqId).set({ driveSync: out.map((x) => ({ name: String(x.name || "").slice(0, 120), status: x.status, why: String(x.why || "").slice(0, 160) })) }, { merge: true });
  } catch (e) { functions.logger.warn("[gcDriveCopy] result write failed", e.message); }
  try { await stRef.set({ state: "done", session: "", out, round, doneAt: new Date().toISOString() }, { merge: true }); } catch (e) {}
}
exports.gcUploadToDrive = functions.runWith({ timeoutSeconds: 540, memory: "1GB" })
  .firestore.document("gc_requests/{id}").onCreate(async (snap) => {
    const t0 = Date.now();
    const req = snap.data() || {};
    if (req.type !== "upload" || !Array.isArray(req.attachments) || !req.attachments.length) return null;
    const stRef = db.collection("gc_drive_copy").doc(snap.id);
    let mine = false;
    try {
      mine = await db.runTransaction(async (t) => {
        const s = await t.get(stRef);
        if (s.exists) return false;   // a repeat delivery of this event: the first one owns the copy
        t.set(stRef, { reqId: snap.id, state: "running", round: 0, claimed: 0, i: 0, out: [], at: new Date().toISOString() });
        return true;
      });
    } catch (e) { functions.logger.error("[gcUploadToDrive] claim", e.message); return null; }
    if (mine) await _gcDriveCopyRun(snap.id, t0);
    return null;
  });
// v768: the next run of a copy that ran out of time (see _gcDriveCopyRun).
exports.gcDriveCopyContinue = functions.runWith({ timeoutSeconds: 540, memory: "1GB" })
  .firestore.document("gc_drive_copy/{id}").onUpdate(async (change, ctx) => {
    const t0 = Date.now();
    const before = change.before.data() || {}, after = change.after.data() || {};
    const round = Number(after.round) || 0;
    if (after.state !== "running" || !(round > (Number(before.round) || 0))) return null;
    const ref = change.after.ref;
    let mine = false;
    try {
      mine = await db.runTransaction(async (t) => {
        const s = (await t.get(ref)).data() || {};
        if (s.state !== "running" || Number(s.round) !== round || (Number(s.claimed) || 0) >= round) return false;
        t.update(ref, { claimed: round });
        return true;
      });
    } catch (e) { functions.logger.error("[gcDriveCopyContinue] claim", e.message); return null; }
    if (mine) await _gcDriveCopyRun(ctx.params.id, t0);
    return null;
  });

exports.gcPortalSubmit = functions.https.onCall(async (data) => {
  const token = String(data.token || "");
  const linkSnap = await db.collection("gc_links").doc(token).get();
  if (!linkSnap.exists) throw new functions.https.HttpsError("permission-denied", "invalid link");
  const link = linkSnap.data();
  if (link.revoked === true) throw new functions.https.HttpsError("permission-denied", "link revoked");
  // v798 (Koy 2026-12-13: "Can you check and see if anybody has used the
  // portals yet?" ... "I would like to know, yes."): the portal page counts
  // one open per phone per 30 minutes. Before the rate limit, so opening the
  // page never uses up a builder's sends. Writes ONLY gc_link_opens/{token}
  // (function-only; the office reads it through gcPortalListLinks).
  if (String(data.type || "") === "open") {
    const ref = db.collection("gc_link_opens").doc(token);
    const counted = await db.runTransaction(async (t) => {
      const cur = await t.get(ref);
      const next = gcPortal.nextPortalOpens(cur.exists ? cur.data() : null,
        { deviceId: data.device, label: data.label, nowIso: new Date().toISOString() });
      if (!next) return false;
      t.set(ref, { ...next, token, portalId: String(link.portalId || ""), updatedAt: next.lastAt });
      return true;
    });
    return { ok: true, counted };
  }
  // v816 (Koy: "what logo is broken"): the portal page says whether the link's own
  // logo loaded or failed on this phone. Writes ONLY logoOkAt / logoBrokenAt / logoUrl
  // on gc_link_opens/{token} (function-only), at most once per state per 6 hours, and
  // only for the link's own logo address. Before the rate limit, like "open".
  if (String(data.type || "") === "logo") {
    const url = String(data.url || "").slice(0, 700);
    if (!url || url !== String(link.logoUrl || "")) return { ok: true, counted: false };
    const ref = db.collection("gc_link_opens").doc(token);
    const counted = await db.runTransaction(async (t) => {
      const cur = await t.get(ref);
      const next = portalHub.nextLogoReport(cur.exists ? cur.data() : null, data.ok === true, url, new Date().toISOString());
      if (!next) return false;
      t.set(ref, { ...next, token, portalId: String(link.portalId || "") }, { merge: true });
      return true;
    });
    return { ok: true, counted };
  }
  await gcCheckRateLimit(token);
  const type = String(data.type || "");
  const jobId = String(data.jobId || "");
  const clip = (s, n) => gcPortal.stripHtml(String(s == null ? "" : s)).slice(0, n || 2000);
  const isDesignLink = link.audience === "designer";

  // v757 (Koy 2026-12-08: "the designers, when they open their link, they'll put
  // their email in too and their name, so we know who it is"): the design portal
  // asks for name + email once per phone and sends this "hello"; we keep a
  // who-opened log (gc_opens), shown on the link card in the Contractors tab.
  if (type === "hello") {
    const name = clip(data.by, 60).trim();
    const email = clip(data.email, 120).trim().toLowerCase();
    if (!name) throw new functions.https.HttpsError("invalid-argument", "name required");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new functions.https.HttpsError("invalid-argument", "email required");
    await db.collection("gc_opens").add({
      token, portalId: link.portalId, gcKey: link.gcKey, gcLabel: clip(link.label, 80),
      audience: isDesignLink ? "designer" : "builder",
      name, email, first: data.first === true, at: new Date().toISOString(),
    });
    return { ok: true };
  }

  // LINK self-service — applied immediately (the GC owns which of their own
  // team runs a given job). `supers` is a list of CONTACT IDS, not names
  // (Phase 0 fix) — the client resolves id↔name for display.
  if (type === "assign") {
    // v407: a per-super link shows one person's slice — it must not be able to
    // rewrite who runs a job (that's the company link's or the office's call).
    if (link.kind === "super") throw new functions.https.HttpsError("permission-denied", "super links can't change assignments");
    if (isDesignLink) throw new functions.https.HttpsError("permission-denied", "design team links can't change assignments");   // v757
    const supers =Array.isArray(data.supers) ? data.supers.map((s) => clip(s, 40)).filter(Boolean).slice(0, 6) : [];
    // jobId becomes a Firestore FIELD PATH key (supersByJob.<jobId>), so verify
    // it's a real job on THIS portal before writing — prevents arbitrary/oversized
    // keys bloating the link doc (review finding). Doc ids are short numeric strings.
    if (!jobId || jobId.length > 64) throw new functions.https.HttpsError("invalid-argument", "bad jobId");
    const onPortal = await db.collection("gc_portal").doc(link.portalId).collection("jobs").doc(jobId).get();
    if (!onPortal.exists) throw new functions.https.HttpsError("permission-denied", "job not on this portal");
    await linkSnap.ref.update({ ["supersByJob." + jobId]: supers, updatedAt: new Date().toISOString() });
    await gcPortalSyncSuperViews(link.gcKey); // v407: per-super links follow
    return { ok: true, applied: "assign" };
  }
  // v771 (Koy 2026-12-09, voice): "Your team" on the portal. Each side adds its
  // own people (name, email, cell, role), who get the portal emails and alerts
  // right away: no office approval. The office sees who added whom on the link
  // card and can Remove anyone. A portal can take off only people added on the
  // portal (open question 7, default picked: the office's own adds stay put).
  if (type === "team") {
    if (link.kind === "super") throw new functions.https.HttpsError("permission-denied", "a super link can't change the team");
    const op = String(data.op || "");
    const nowIso = new Date().toISOString();
    if (op === "add") {
      const made = gcPortal.teamAddContact(data.person, clip(data.by, 60), nowIso, gcPortal.makeContactId());
      if (made.error) throw new functions.https.HttpsError("invalid-argument", made.error);
      const c = made.contact;
      const res = await db.runTransaction(async (t) => {
        const fresh = await t.get(linkSnap.ref);
        const cur = Array.isArray((fresh.data() || {}).contacts) ? fresh.data().contacts : [];
        if (cur.some((x) => x && String(x.emailAddr || "").trim().toLowerCase() === c.emailAddr)) return { dup: true };
        if (cur.length >= 20) return { full: true };
        t.update(linkSnap.ref, { contacts: cur.concat([c]), updatedAt: nowIso });
        return { ok: true };
      });
      if (res.dup) throw new functions.https.HttpsError("already-exists", c.emailAddr + " is already on your team.");
      if (res.full) throw new functions.https.HttpsError("resource-exhausted", "Your team list is full (20 people). Call us to make room.");
      let welcome = null;
      try { welcome = await gcSendWelcomes({ ...link, token }, [c]); } catch (e) { functions.logger.warn("[gcTeam] welcome failed (non-fatal)", e.message); }
      functions.logger.info("[gcTeam] added", { portal: link.portalId, by: c.addedBy.name, welcome: welcome && welcome.sent });
      return { ok: true, added: { id: c.id, name: c.name }, welcomed: !!(welcome && welcome.sent) };
    }
    if (op === "remove") {
      const cid = clip(data.contactId, 40);
      const res = await db.runTransaction(async (t) => {
        const fresh = await t.get(linkSnap.ref);
        const cur = Array.isArray((fresh.data() || {}).contacts) ? fresh.data().contacts : [];
        const hit = cur.find((x) => x && String(x.id) === cid);
        if (!hit) return { gone: true };
        if (!gcPortal.portalCanRemoveContact(hit)) return { office: true };
        t.update(linkSnap.ref, { contacts: cur.filter((x) => !(x && String(x.id) === cid)), updatedAt: nowIso });
        return { ok: true };
      });
      if (res.office) throw new functions.https.HttpsError("permission-denied", "Homestead added this person. Call us to take them off.");
      return { ok: true, removed: !res.gone };
    }
    throw new functions.https.HttpsError("invalid-argument", "bad team op");
  }
  // v795 (Koy 2026-12-11, voice: "if we added like a report a bug or send a
  // request for a new feature ... I want that feature added"): "Something's not
  // working" / "An idea" from a builder or design team portal. Kept in
  // gc_feedback (server-only) and put on Koy's Needs you / My Day as a "From
  // Claude" item (claude_flags), plus one phone alert to Koy. Never an email,
  // never anything sent back to the portal.
  if (type === "feedback") {
    const fb = gcPortal.feedbackFrom(data);
    if (!fb.ok) throw new functions.https.HttpsError("invalid-argument", fb.reason);
    let jobIdOk = "", jobName = "", onQuote = false;
    if (fb.jobId) {
      try {
        const m = await gcPortalMirrorEntry(link.portalId, fb.jobId);
        if (m.exists) { jobIdOk = fb.jobId; jobName = clip((m.data() || {}).name, 80); onQuote = gcPortal.isQuoteMirrorId(fb.jobId); }
      } catch (e) { /* the job is optional: file it without one */ }
    }
    const nowIso = new Date().toISOString();
    const rec = {
      token, portalId: link.portalId, gcKey: link.gcKey, gcLabel: clip(link.label, 80),
      audience: isDesignLink ? "designer" : "builder",
      kind: fb.kind, text: fb.text, by: fb.by, jobId: jobIdOk, jobName, onQuote,
      photos: fb.photos, status: "new", at: nowIso,
    };
    const ref = await db.collection("gc_feedback").add(rec);
    const CW = require("./duetWrites/claudeWork.js");
    const spec = gcPortal.feedbackFlagSpec({ ...rec, id: ref.id });
    // A real job (not a quote) carries its number + name onto the item.
    let jobs = {};
    if (jobIdOk && !onQuote) {
      try {
        const js = await db.collection("jobs").doc(jobIdOk).get();
        const raw = js.exists ? js.data() : null;
        const job = raw && raw.data && typeof raw.data === "object" ? raw.data : null;
        if (job) { spec.jobId = jobIdOk; jobs = { [jobIdOk]: job }; }
      } catch (e) { /* file it without the job link */ }
    }
    try {
      let plan = CW.planFlags({ flags: [spec] }, jobs, {}, nowIso);
      // A builder may type a dollar amount; then the item is for owners only rather than lost.
      if (plan.skipped && plan.skipped.length && /dollar/i.test(plan.skipped[0].why || "")) plan = CW.planFlags({ flags: [{ ...spec, ownersOnly: true }] }, jobs, {}, nowIso);
      const d = plan.docs && plan.docs[0];
      if (d) await db.collection("claude_flags").doc(d.id).set(d.doc);
      else functions.logger.warn("[gcPortal feedback] no flag", plan.refused || (plan.skipped && plan.skipped[0] && plan.skipped[0].why));
    } catch (e) { functions.logger.error("[gcPortal feedback] flag failed", e && e.message); }
    try {
      await sendToName("Koy", { title: spec.title, body: fb.text.slice(0, 140), ...(spec.jobId ? { jobId: spec.jobId } : {}) });
    } catch (e) { functions.logger.warn("[gcPortal feedback] push failed (non-fatal)", e && e.message); }
    return { ok: true, filed: "feedback" };
  }
  if (type === "contact") {
    // Phase 0 fix: this used to write link.contacts live, self-service, with
    // no office review — a single call could silently hijack who gets every
    // future email for this GC. Now it files a request like everything else
    // job-scoped; the office applies it via gcPortalUpdateLink after looking.
    const proposed = normalizeGcContacts(data.contacts);
    const req = {
      token, portalId: link.portalId, gcKey: link.gcKey, gcLabel: clip(link.label, 80),
      type: "contact", jobId: "", jobName: "",
      by: clip(data.by, 60),
      text: "Proposed a change to who's on the team roster.",
      contactsProposed: proposed,
      status: "new",
      createdAt: new Date().toISOString(),
    };
    const ref = await db.collection("gc_requests").add(req);
    try {
      // v397: whole office, not one person — a request sat unseen whenever Koy
      // wasn't the one working the inbox. Honors each user's gc_request pref.
      // v737: admins only (not every manager) — a roster change stays office-only
      // (no gc_inbox copy) and is applied by an admin via gcPortalHandleRequest.
      await sendToRoles(["admin"], {
        title: "📥 " + (req.gcLabel || "Contractor") + " — portal request",
        body: "proposed a team roster change" + (req.by ? " (" + req.by + ")" : ""),
      }, [], "gc_request");
    } catch (e) { functions.logger.warn("[gcPortal] office alert failed (non-fatal)", e.message); }
    await gcRecountInbox();
    return { ok: true, requestId: ref.id, filed: "contact", pendingReview: true };
  }

  // JOB-scoped → gc_requests office queue. Verify the job is actually on THIS
  // portal (can't file requests against jobs they can't see).
  const ALLOWED = ["date", "thread", "punch", "answer", "file", "rsvp", "inspection", "upload"];   // v746: inspection · v749: upload
  if (ALLOWED.indexOf(type) === -1) throw new functions.https.HttpsError("invalid-argument", "bad type");
  // v757: a design team answers questions, sends notes and plans; it can't move dates or inspections.
  // v777: design teams can add an item for us too (lands as a request, like the builder's). Dates,
  // inspections and per-job super picks stay with the builder, who runs the site.
  if (isDesignLink && ["thread", "answer", "file", "upload", "punch"].indexOf(type) === -1) throw new functions.https.HttpsError("permission-denied", "not on a design team link");
  let insp = null;
  if (type === "inspection") {
    insp = gcPortal.inspectionRequestFrom(data);
    if (!insp.ok) throw new functions.https.HttpsError("invalid-argument", insp.reason);
  }
  const mirrorJob = await gcPortalMirrorEntry(link.portalId, jobId);   // v794: a pending quote counts
  if (!mirrorJob.exists) throw new functions.https.HttpsError("permission-denied", "job not on this portal");
  // v794: on a quote that isn't signed yet the builder can send files and a note, nothing else.
  const onQuote = gcPortal.isQuoteMirrorId(jobId);
  if (onQuote && ["upload", "thread"].indexOf(type) === -1) throw new functions.https.HttpsError("permission-denied", "not on a quote that isn't signed yet");
  const fileUrl = (typeof data.fileUrl === "string" && /^https:\/\//.test(data.fileUrl)) ? data.fileUrl.slice(0, 500) : "";
  // Contractor-uploaded attachments (v356): the portal uploads to Storage under
  // gc_uploads/{portalId}/ and sends {name,url}. Validate HARD — ≤6, https, our
  // bucket's download-URL host, and the encoded path pinned to the gc_uploads
  // area — so a request can never launder an arbitrary URL (or another part of
  // the bucket) into the office inbox as a trusted-looking attachment.
  // Pin the FULL prefix incl. OUR bucket — host+path alone would validate a
  // look-alike URL served from an attacker's own Firebase project's bucket.
  const GC_UPLOAD_PREFIX = "https://firebasestorage.googleapis.com/v0/b/homestead-electric.firebasestorage.app/o/gc_uploads%2F";
  // v749: an "upload" carries up to 10 files and each one's size (plan sets run big).
  const attachments = (Array.isArray(data.attachments) ? data.attachments : []).slice(0, type === "upload" ? 10 : 6).map((a) => ({
    name: clip(a && a.name, 120) || "file",
    url: (typeof (a && a.url) === "string" && a.url.startsWith(GC_UPLOAD_PREFIX)) ? a.url.slice(0, 700) : "",
    ...(type === "upload" ? { size: Math.max(0, Math.min(Number(a && a.size) || 0, gcPortal.UPLOAD_MAX_BYTES)) } : {}),
  })).filter((a) => a.url);
  const mirror = mirrorJob.data() || {};
  let uploadAskId = "";
  if (type === "upload") {
    if (!attachments.length) throw new functions.https.HttpsError("invalid-argument", "no files");
    // An answer to something we asked for must name an ask still open on this job.
    const askId = clip(data.itemId, 60);
    if (askId && (Array.isArray(mirror.asks) ? mirror.asks : []).some((a) => a && String(a.id) === askId)) uploadAskId = askId;
  }
  const rawDateKind = clip(data.dateKind, 20);
  const dateKind = ["suggest", "confirm", "needs-by"].indexOf(rawDateKind) !== -1 ? rawDateKind : (rawDateKind ? "suggest" : "");
  const req = {
    token, portalId: link.portalId, gcKey: link.gcKey, gcLabel: clip(link.label, 80),
    type, jobId, jobName: clip(mirror.name, 80),
    simproNo: clip(mirror.simproNo, 20),   // v737: crew copy shows the job by number AND name
    ...(onQuote ? { quoteNo: gcPortal.quoteNoKey(jobId) } : {}),   // v794: a quote that isn't signed yet
    by: clip(data.by, 60),
    byEmail: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(data.email || "")) ? clip(data.email, 120).toLowerCase() : "",   // v757: who sent it (design portal)
    audience: isDesignLink ? "designer" : "",   // v757
    text: clip(data.text, 4000),
    date: clip(data.date, 40),
    // v397: machine-readable date + time preference from the portal's picker,
    // so the office can ACCEPT a date straight into the job. Validated shape;
    // the human `date` string above stays for display.
    dateIso: /^\d{4}-\d{2}-\d{2}$/.test(String(data.dateIso || "")) ? String(data.dateIso) : "",
    timeNote: clip(data.timeNote, 40),
    dateKind,                             // suggest | needs-by | confirm
    itemId: clip(data.itemId, 60),        // question id / rt id / finish_start / matterport
    fileName: clip(data.fileName, 200),
    fileUrl,
    attachments,                          // contractor uploads [{name,url}], ≤6, bucket-pinned
    status: "new",
    createdAt: new Date().toISOString(),
  };
  if (insp) Object.assign(req, insp.fields);   // v746: inspWhich, inspResult, inspItems, itemId, dateIso
  if (type === "upload") req.itemId = uploadAskId;   // v749: the ask it answers, or ""
  // Date requests: require a date, validate the anchor against the live mirror,
  // and dedupe open (status:"new") same (jobId, itemId, type) so cancel/reopen
  // on the portal can't pile the office inbox (v343 audit).
  if (type === "date") {
    if (!req.date) throw new functions.https.HttpsError("invalid-argument", "date required");
    const itemId = req.itemId;
    if (itemId === "finish_start") {
      const roughOk = mirror.rough && mirror.rough.status === "complete";
      const finishOk = mirror.finish && (!mirror.finish.status || mirror.finish.status === "waiting_date");
      if (!roughOk || !finishOk) {
        throw new functions.https.HttpsError("failed-precondition", "finish start not open for planning");
      }
    } else if (itemId === "matterport") {
      const mp = mirror.matterport || {};
      const links = Array.isArray(mp.links) ? mp.links : [];
      if (!mp.status || mp.status === "complete" || links.length > 0) {
        throw new functions.https.HttpsError("failed-precondition", "matterport date not needed");
      }
    } else if (itemId) {
      const rts = Array.isArray(mirror.returnTrips) ? mirror.returnTrips : [];
      if (!rts.some((rt) => rt && String(rt.id) === itemId)) {
        throw new functions.https.HttpsError("invalid-argument", "unknown date anchor");
      }
    }
    const openSnap = await db.collection("gc_requests")
      .where("jobId", "==", jobId)
      .where("status", "==", "new")
      .limit(50)
      .get();
    const dup = openSnap.docs.find((d) => {
      const x = d.data() || {};
      return x.type === "date" && x.itemId === itemId && x.portalId === link.portalId;
    });
    if (dup) {
      // v397: the contractor changed their mind while the first suggestion was
      // still open. Dedupe used to DROP the new date on the floor while the
      // portal said "✓ Sent". Now the open request is updated in place — same
      // id (so their receipt/readback still matches), newest date wins, and
      // the office sees one request with the latest ask.
      const dupPatch = {
        date: req.date, dateIso: req.dateIso, timeNote: req.timeNote, dateKind: req.dateKind || (dup.data() || {}).dateKind || "",
        by: req.by || (dup.data() || {}).by || "", text: req.text || "",
        attachments: req.attachments, updatedAt: new Date().toISOString(),
        revisions: ((dup.data() || {}).revisions || 0) + 1,
        ...gcPortal.NO_MARKS,   // v818: a new date hasn't been seen or cleared yet
      };
      await dup.ref.update(dupPatch);
      // v737: the crew copy + the portal's "Sent, we'll confirm" marker follow.
      await gcWriteInboxCopy(dup.id, { ...(dup.data() || {}), ...dupPatch, simproNo: (dup.data() || {}).simproNo || req.simproNo });
      await gcSetRequestStatus(token, dup.id, { status: "new", type, jobId, itemId, at: dupPatch.updatedAt, seenAt: "", said: gcPortal.requestEcho({ ...(dup.data() || {}), ...dupPatch }) });
      functions.logger.info("[gcPortal] date request superseded", { type, jobId, itemId, requestId: dup.id });
      const landedDup = await gcAutoLand(dup.id);   // v802: their newer date may land now
      return { ok: true, requestId: dup.id, filed: type, superseded: true, landed: !!(landedDup && landedDup.landed) };
    }
  }
  const ref = await db.collection("gc_requests").add(req);
  functions.logger.info("[gcPortal] request filed", { type, jobId, gcKey: link.gcKey });
  // v737: the crew-readable copy (gc_inbox, no token/portalId) + the pending
  // marker on the link the portal reads ("Sent, we'll confirm").
  await gcWriteInboxCopy(ref.id, req);
  await gcSetRequestStatus(token, ref.id, { status: "new", type, jobId, itemId: req.itemId, at: req.createdAt, said: gcPortal.requestEcho(req) });   // v749: "You said"
  const landed = await gcAutoLand(ref.id);   // v802: straight onto the job
  await gcRecountInbox();
  // Alert so a contractor request never sits unseen. v737: the JOB's foreman,
  // lead (and junior foreman when the job has one) + admins — not every
  // manager any more. Each honors their gc_request toggle; someone who is both
  // on the job and an admin gets one push. Fire-and-forget, non-fatal.
  try {
    const verb = { date: "suggested a date", thread: "sent a message", punch: "added an item",
      answer: "answered a question", file: "shared a file", rsvp: "replied",
      upload: "sent " + attachments.length + " file" + (attachments.length === 1 ? "" : "s"),
      inspection: req.inspWhich ? ("reported the " + (req.inspWhich === "final" ? "final" : "rough (4-way)") + " inspection " +
        (req.inspResult === "scheduled" ? "set for " + (req.date || req.dateIso) : req.inspResult === "pass" ? "passed" : "failed")) : "sent an inspection" }[type] || "sent a request";
    const notif = {
      title: "📥 " + (req.gcLabel || "Contractor") + " — " + (req.quoteNo ? "Quote #" + req.quoteNo + " " : req.simproNo ? "#" + req.simproNo + " " : "") + (req.jobName || "a job"),
      body: (req.by || "The contractor") + " " + verb + (req.text ? ": " + String(req.text).slice(0, 120) : "") + (landed && landed.landed ? " (it's on the job)" : ""),
      jobId: String(jobId), section: "GC Requests",   // v749: a tap opens the job's GC Requests tab
    };
    await gcNotifyRequest(jobId, notif);
  } catch (e) { functions.logger.warn("[gcPortal] request alert failed (non-fatal)", e.message); }
  return { ok: true, requestId: ref.id, filed: type, landed: !!(landed && landed.landed) };
});

// ─── v737: GC requests reach the crew ────────────────────────────────────────
// gc_inbox/{requestId}: crew-readable copy of a job-scoped gc_requests doc
// (rules: read open, write functions only). Built by gcPortal.gcInboxDocFrom —
// an explicit allowlist with NO token / portalId. Non-fatal.
async function gcWriteInboxCopy(id, req) {
  if (!id || !req || req.type === "contact") return;
  try { await db.collection("gc_inbox").doc(id).set(gcPortal.gcInboxDocFrom(id, req)); }
  catch (e) { functions.logger.warn("[gcPortal] gc_inbox write failed (non-fatal)", e.message); }
}
// ─── v802: portal requests land on their job by themselves ───────────────────
// Koy, 2026-12-14: "any info or anything submitted by the GC or designers should
// just go straight to the job, and we can move it from there if we want to. But
// I don't want to be having to go through and do this all and approve it all
// manually." gcAutoLand puts a request on its job the moment it's filed, the same
// way the Apply / Accept button did (functions/gcAutoApply.js, pure), in ONE
// transaction with the request: status "applied", handledBy "" (nobody), auto =
// { landedAt, summary, undo, fields }. Never a stage or status; never Simpro. The
// job write carries gc_auto (its own tab id) so the GC gets no email echoing
// their own update (gcNotify.quietAuto). A request that can't land (unreadable
// date, deleted question, the job already has another date) stays "new" with
// autoWhy, and Accept / Dismiss work as before. A request someone took back
// (gcInboxUndo) never lands by itself again.
const GA = require("./gcAutoApply.js");
const GC_AUTO_BUILD = 802;   // version-lock stamp on the job write (app_build int + a fresh w)
const _gcDropUndef = (o) => (Array.isArray(o) ? o.map(_gcDropUndef)
  : (o && typeof o === "object" && Object.getPrototypeOf(o) === Object.prototype) ? Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, _gcDropUndef(v)])) : o);
function _gcJobEnvelope(raw, id, who) {
  let t = Date.now(); const prev = Date.parse((raw && raw.updated_at) || ""); if (!isNaN(prev) && t <= prev) t = prev + 1;
  const tab = "gcauto-" + String(id).slice(0, 12);
  return { updated_at: new Date(t).toISOString(), lastActivityAt: admin.firestore.FieldValue.serverTimestamp(),
    saved_by: ("GC portal (" + String(who || "contractor") + ")").slice(0, 100), device: "server", tab,
    app_build: GC_AUTO_BUILD, w: `${GC_AUTO_BUILD}.gc${Math.random().toString(36).slice(2, 10)}`, merged: false, gc_auto: tab };
}
async function gcAutoLand(id) {
  if (!id) return null;
  const reqRef = db.collection("gc_requests").doc(String(id));
  let out = null;
  try {
    await db.runTransaction(async (tx) => {
      out = null;
      const rs = await tx.get(reqRef);
      if (!rs.exists) return;
      const r = rs.data() || {};
      if (r.type === "contact" || (r.status && r.status !== "new") || (r.auto && r.auto.undoneAt)) return;
      const nowIso = new Date().toISOString();
      const ctx = { nowIso, todayYmd: new Date().toLocaleDateString("en-CA", { timeZone: TZ }) };
      let jobRef = null, raw = null, job = null;
      if (!GA.NO_WRITE[r.type] && !GA.isQuoteReq(r) && r.jobId && !/[/]/.test(String(r.jobId))) {
        jobRef = db.collection("jobs").doc(String(r.jobId));
        const js = await tx.get(jobRef);
        raw = js.exists ? js.data() : null;
        job = raw && raw.data && typeof raw.data === "object" ? raw.data : null;
      }
      const p = GA.planLand(job, r, ctx);
      if (!p.land) {
        const why = String(p.reason || "").slice(0, 300);
        tx.update(reqRef, { autoWhy: why });
        out = { land: false, req: { ...r, autoWhy: why } };
        return;
      }
      const keys = Object.keys(p.fields || {});
      if (keys.length) {
        if (!jobRef || !raw) throw new Error("no job to write");
        const upd = _gcJobEnvelope(raw, id, r.by || r.gcLabel);
        keys.forEach((k) => { upd["data." + k] = _gcDropUndef(p.fields[k]); });
        tx.update(jobRef, upd);
      }
      const auto = _gcDropUndef({ landedAt: nowIso, summary: String(p.summary || "").slice(0, 300), undo: p.undo || [], fields: keys, ...(p.waitsForJob ? { waitsForJob: true } : {}) });
      tx.update(reqRef, { status: "applied", handledBy: "", handledAt: nowIso, updatedAt: nowIso, auto, autoWhy: "" });
      out = { land: true, req: { ...r, status: "applied", handledBy: "", handledAt: nowIso, updatedAt: nowIso, auto, autoWhy: "" } };
    });
  } catch (e) {
    functions.logger.warn("[gcAuto] land failed (left waiting)", { id, error: e && e.message });
    return null;
  }
  if (!out) return null;
  await gcWriteInboxCopy(String(id), out.req);
  if (out.land) {
    const r = out.req;
    if (r.token) await gcSetRequestStatus(r.token, String(id), { status: "applied", auto: true, respondedAt: r.auto.landedAt, type: r.type || "", jobId: r.jobId || "", itemId: r.itemId || "", said: gcPortal.requestEcho(r) });
    await gcRecountInbox();
    functions.logger.info("[gcAuto] landed", { id, type: r.type, jobId: r.jobId, fields: r.auto.fields });
  }
  return { landed: out.land, summary: out.land ? out.req.auto.summary : "", why: out.land ? "" : out.req.autoWhy };
}

// Take a landed request back off its job (the card's Undo). Same people as
// Accept (gcPortal.canRespondToGcRequest, live PIN). Item by item: anything
// changed on the job since is left alone and the Undo says so. The request goes
// back to waiting ("new") with Accept / Dismiss, and never lands by itself again.
// → { ok, id, summary }
exports.gcInboxUndo = functions.https.onCall(async (data) => {
  const user = await requireMember(data);
  const id = String((data && data.id) || "").trim();
  if (!id || id.length > 64 || /[/]/.test(id)) throw new functions.https.HttpsError("invalid-argument", "bad request id");
  const reqRef = db.collection("gc_requests").doc(id);
  const first = await reqRef.get();
  if (!first.exists) throw new functions.https.HttpsError("not-found", "no such request");
  const r0 = first.data() || {};
  let job0 = null;
  try { const js = await db.collection("jobs").doc(String(r0.jobId || "-")).get(); job0 = js.exists ? ((js.data() || {}).data || null) : null; } catch (e) {}
  let rosterNames = null;
  try { rosterNames = (await getUsers()).map((u) => (u && u.name) || ""); } catch (e) { rosterNames = null; }
  if (!gcPortal.canRespondToGcRequest(user, gcAdminAccessOf(user), job0, rosterNames)) {
    throw new functions.https.HttpsError("permission-denied", "Only this job's foreman, lead or the office can take this back.");
  }
  const who = String(user.name || "").slice(0, 60);
  let out = null;
  await db.runTransaction(async (tx) => {
    const rs = await tx.get(reqRef);
    const r = rs.exists ? (rs.data() || {}) : null;
    if (!r || !r.auto || r.status !== "applied") throw new functions.https.HttpsError("failed-precondition", "This one isn't on the job by itself.");
    if (r.auto.undoneAt) throw new functions.https.HttpsError("failed-precondition", "Already taken back.");
    const undo = Array.isArray(r.auto.undo) ? r.auto.undo : [];
    if (!undo.length) throw new functions.https.HttpsError("failed-precondition", "Nothing was put on the job for this.");
    const jobRef = db.collection("jobs").doc(String(r.jobId));
    const js = await tx.get(jobRef);
    const raw = js.exists ? js.data() : null;
    const job = raw && raw.data && typeof raw.data === "object" ? raw.data : null;
    const p = GA.planUndo(job, undo);
    if (p.refused) throw new functions.https.HttpsError("failed-precondition", p.refused);
    const keys = Object.keys(p.fields || {});
    if (keys.length) {
      const upd = _gcJobEnvelope(raw, id, who);
      upd.saved_by = String(who || "office").slice(0, 60);
      delete upd.gc_auto;
      keys.forEach((k) => { upd["data." + k] = _gcDropUndef(p.fields[k]); });
      tx.update(jobRef, upd);
    }
    const nowIso = new Date().toISOString();
    const auto = { ...r.auto, undoneAt: nowIso, undoneBy: who };
    // v818: taken back = waiting on us again, so it comes back onto the Coming in list too.
    const back = { status: "new", handledBy: "", handledAt: "", updatedAt: nowIso, auto, clearedAt: "", clearedBy: "" };
    tx.update(reqRef, back);
    out = { ...r, ...back };
  });
  await gcWriteInboxCopy(id, out);
  if (out.token) await gcSetRequestStatus(out.token, id, { status: "new", auto: false, respondedAt: "", type: out.type || "", jobId: out.jobId || "", itemId: out.itemId || "", said: gcPortal.requestEcho(out) });
  await gcRecountInbox();
  functions.logger.info("[gcAuto] undone", { id, by: who, type: out.type, jobId: out.jobId });
  return { ok: true, id, summary: "Taken off the job. It's waiting for Accept or Dismiss." };
});

// link.requestStatuses[id] — merged into any existing entry, trimmed to the
// newest 60 without ever dropping a "new" one. Transaction so two quick submits
// on one link can't lose each other's marker. Non-fatal.
async function gcSetRequestStatus(token, id, entry) {
  if (!token || !id) return;
  try {
    const linkRef = db.collection("gc_links").doc(token);
    await db.runTransaction(async (tx) => {
      const s = await tx.get(linkRef);
      if (!s.exists) return;
      const cur = ((s.data() || {}).requestStatuses && typeof s.data().requestStatuses === "object") ? s.data().requestStatuses : {};
      const clean = {};
      Object.keys(entry || {}).forEach((k) => { if (entry[k] !== undefined) clean[k] = entry[k]; });
      const next = gcPortal.trimRequestStatuses({ ...cur, [id]: { ...(cur[id] || {}), ...clean } }, 60);
      tx.update(linkRef, { requestStatuses: next });
    });
  } catch (e) { functions.logger.warn("[gcPortal] requestStatuses write failed (non-fatal)", e.message); }
}
// Push a GC request to the job's foreman / lead / junior foreman + admins.
async function gcNotifyRequest(jobId, notif) {
  let job = {};
  try { const js = await db.collection("jobs").doc(String(jobId)).get(); job = js.exists ? ((js.data() || {}).data || {}) : {}; } catch (e) {}
  const names = gcPortal.gcRequestCrewNames(job);
  const users = await getUsers();
  const skip = [];
  for (const n of names) {
    await sendToNameIfWanted(n, "gc_request", notif).catch((e) => functions.logger.warn("[gcPortal] crew alert failed", { name: n, error: e.message })); // eslint-disable-line no-await-in-loop
    const u = userByName(users, n);
    if (u) getTokens(u).forEach((t) => skip.push(t));
  }
  await sendToRoles(["admin"], notif, skip, "gc_request");
}
// Open requests filed before gc_inbox existed → their crew copy. Runs from
// gcPortalListRequests / gcPortalHealMirrors. Never touches a request that
// already has a copy. Returns how many it wrote.
async function gcBackfillInbox() {
  try {
    const open = await db.collection("gc_requests").where("status", "==", "new").get();
    const docs = open.docs.filter((d) => (d.data() || {}).type !== "contact" && (d.data() || {}).jobId);
    if (!docs.length) return 0;
    const have = await db.getAll(...docs.map((d) => db.collection("gc_inbox").doc(d.id)));
    const missing = docs.filter((d, i) => !have[i].exists);
    if (!missing.length) return 0;
    const jobIds = [...new Set(missing.map((d) => String(d.data().jobId)))];
    const jobSnaps = await db.getAll(...jobIds.map((id) => db.collection("jobs").doc(id)));
    const simproByJob = {};
    jobSnaps.forEach((s) => { if (s.exists) simproByJob[s.id] = String(((s.data() || {}).data || {}).simproNo || "").slice(0, 20); });
    await gcPortalCommitChunked(missing.map((d) => {
      const r = d.data() || {};
      return { ref: db.collection("gc_inbox").doc(d.id), op: "set", data: gcPortal.gcInboxDocFrom(d.id, { ...r, simproNo: r.simproNo || simproByJob[String(r.jobId)] || "" }) };
    }));
    functions.logger.info("[gcPortal] gc_inbox backfilled", { count: missing.length });
    return missing.length;
  } catch (e) { functions.logger.warn("[gcPortal] gc_inbox backfill failed (non-fatal)", e.message); return 0; }
}

// Crew / office answer a GC request (Accept/Apply, Reply, Dismiss on the job
// page and My Day). requireMember (their own live PIN, memberCallable). Allowed
// for admins/managers or the job's own foreman / lead / junior foreman
// (gcPortal.canRespondToGcRequest). Writes the request + its crew copy +
// the link marker the portal shows ("Confirmed" / "Homestead: <reply>").
// Never writes the job — the client applies the date/punch/answer itself
// (dates only, never a status). Contact (roster) requests stay office-only.
// → { ok, id, status, reply, handledBy, handledAt }
exports.gcInboxRespond = functions.https.onCall(async (data) => {
  const user = await requireMember(data);
  const id = String((data && data.id) || "").trim();
  if (!id || id.length > 64 || /[/]/.test(id)) throw new functions.https.HttpsError("invalid-argument", "bad request id");
  const status = String((data && data.status) || "");
  if (status !== "applied" && status !== "dismissed") throw new functions.https.HttpsError("invalid-argument", "status must be applied or dismissed");
  const reply = gcPortal.stripHtml(String((data && data.reply) == null ? "" : data.reply)).slice(0, 1000);
  const ref = db.collection("gc_requests").doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "no such request");
  const req = snap.data() || {};
  if (req.type === "contact" || !req.jobId) throw new functions.https.HttpsError("failed-precondition", "roster changes are handled in the office");
  // v802: a request that landed on the job by itself still takes a reply (nothing else changes).
  const replyOnly = !!(data && data.replyOnly) && req.status === "applied" && !!req.auto && !req.auto.undoneAt;
  if (!replyOnly && req.status && req.status !== "new") throw new functions.https.HttpsError("failed-precondition", "already handled");
  if (replyOnly && !reply.trim()) throw new functions.https.HttpsError("invalid-argument", "type a reply");
  let job = null;
  try { const js = await db.collection("jobs").doc(String(req.jobId)).get(); job = js.exists ? ((js.data() || {}).data || null) : null; } catch (e) {}
  // Roster names let a one-word job field ("Gage") match its only owner.
  let rosterNames = null;
  try { rosterNames = (await getUsers()).map((u) => (u && u.name) || ""); } catch (e) { rosterNames = null; }
  if (!gcPortal.canRespondToGcRequest(user, gcAdminAccessOf(user), job, rosterNames)) {
    throw new functions.https.HttpsError("permission-denied", "Only this job's foreman, lead or the office can answer this.");
  }
  const handledAt = new Date().toISOString();
  const handledBy = String(user.name || "").slice(0, 60);
  if (replyOnly) {
    await ref.update({ reply, repliedBy: handledBy, repliedAt: handledAt, updatedAt: handledAt });
    await db.collection("gc_inbox").doc(id).set({ reply, updatedAt: handledAt }, { merge: true });
    if (req.token) await gcSetRequestStatus(req.token, id, { reply, respondedAt: handledAt });
    functions.logger.info("[gcPortal] reply on a landed request", { id, by: handledBy, jobId: req.jobId });
    return { ok: true, id, status: req.status, reply, handledBy: req.handledBy || "", handledAt: req.handledAt || "" };
  }
  // Review fix: claim the request in a transaction — only a request still
  // "new" can be answered, so two people (or a retry) can never both apply it.
  // The client patches the job only AFTER this succeeds.
  await db.runTransaction(async (tx) => {
    const cur = await tx.get(ref);
    if (!cur.exists) throw new functions.https.HttpsError("not-found", "no such request");
    const st = (cur.data() || {}).status;
    if (st && st !== "new") throw new functions.https.HttpsError("failed-precondition", "already handled");
    tx.update(ref, { status, handledBy, handledAt, reply, updatedAt: handledAt });
  });
  const inboxRef = db.collection("gc_inbox").doc(id);
  const inSnap = await inboxRef.get();
  if (inSnap.exists) await inboxRef.update({ status, handledBy, handledAt, reply, updatedAt: handledAt });
  else await gcWriteInboxCopy(id, { ...req, status, handledBy, handledAt, reply, updatedAt: handledAt });
  if (req.token) await gcSetRequestStatus(req.token, id, { status, respondedAt: handledAt, reply, type: req.type || "", jobId: req.jobId || "", itemId: req.itemId || "", said: gcPortal.requestEcho(req) });
  await gcRecountInbox();
  functions.logger.info("[gcPortal] request answered", { id, status, by: handledBy, type: req.type, jobId: req.jobId });
  return { ok: true, id, status, reply, handledBy, handledAt };
});

// v818: Seen and Clear on the dashboard's Portals › Coming in (admin PIN).
// data = { id, action: "seen" | "unseen" | "clear" | "unclear" }; id is a gc_requests id, or
// "fb_<id>" for portal feedback (gc_feedback). One transaction writes the mark on the request,
// its crew copy (gc_inbox) and, for seen / unseen only, the sender's own link entry the portal
// reads live. NEVER writes a job, a status, handledBy, respondedAt or an email.
// → { ok, id, seenAt, seenBy, clearedAt, clearedBy, shown }  shown = it's on their portal
exports.gcPortalMark = functions.https.onCall(async (data) => {
  const user = await requireAdmin(data);
  const id = String((data && data.id) || "").trim();
  const action = String((data && data.action) || "");
  const isFb = id.startsWith("fb_"), docId = isFb ? id.slice(3) : id;
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(docId)) throw new functions.https.HttpsError("invalid-argument", "bad request id");
  if (!gcPortal.requestMarkPatch(action, {}, "", "")) throw new functions.https.HttpsError("invalid-argument", "bad action");
  const who = String(user.name || "").slice(0, 60);
  const ref = db.collection(isFb ? "gc_feedback" : "gc_requests").doc(docId);
  const inboxRef = isFb ? null : db.collection("gc_inbox").doc(docId);
  let out = null;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new functions.https.HttpsError("not-found", "no such request");
    const r = isFb ? { ...(snap.data() || {}), type: "feedback", status: "applied" } : (snap.data() || {});
    const inSnap = inboxRef ? await tx.get(inboxRef) : null;
    const onSeen = action === "seen" || action === "unseen";
    const linkRef = onSeen && r.token ? db.collection("gc_links").doc(String(r.token)) : null;
    const link = linkRef ? await tx.get(linkRef) : null;
    const patch = gcPortal.requestMarkPatch(action, r, who, new Date().toISOString());
    let shown = false;
    if (link && link.exists) {
      const l = link.data() || {};
      const cur = l.requestStatuses && typeof l.requestStatuses === "object" ? l.requestStatuses : {};
      const entry = gcPortal.seenStatusEntry(cur[id], r, patch.seenAt);
      if (entry) {
        const next = gcPortal.trimRequestStatuses({ ...cur, [id]: entry }, 60);
        tx.update(linkRef, { requestStatuses: next });
        shown = !!patch.seenAt && !!next[id] && l.revoked !== true;
      }
    }
    tx.update(ref, patch);
    if (inSnap && inSnap.exists) tx.update(inboxRef, patch);
    out = { ...gcPortal.requestMarksOf({ ...r, ...patch }), shown };
  });
  functions.logger.info("[gcPortal] marked", { id, action, by: who, shown: out.shown });
  return { ok: true, id, ...out };
});

// Live count of open requests for the Contractors tab badge (v397). gc_requests
// is function-only, so the office can't count it directly; keep a tiny mirror
// in settings/gcInbox (client-readable). Recounted from the source of truth on
// every file/handle — never incremented — so it can't drift. Non-fatal.
async function gcRecountInbox() {
  try {
    const agg = await db.collection("gc_requests").where("status", "==", "new").count().get();
    const open = (agg.data() || {}).count || 0;
    await db.collection("settings").doc("gcInbox").set({ open, updatedAt: new Date().toISOString() }, { merge: true });
  } catch (e) { functions.logger.warn("[gcPortal] inbox recount failed (non-fatal)", e.message); }
}

// Office: list open GC requests (admin SDK — client list denied).
exports.gcPortalListRequests = functions.https.onCall(async (data) => {
  await requireAdmin(data);
  await gcBackfillInbox();   // v737: open requests from before gc_inbox get their crew copy
  const includeHandled = data.includeHandled === true;
  // Phase 0 fix: always fetch EVERY still-open request via an equality-only
  // query (no composite index needed — a lone equality clause never requires
  // one) so a still-open request can never silently age out of a capped
  // recent-activity window, however many total requests pile up. Previously
  // this was orderBy(createdAt desc).limit(300) filtered in-memory, so an old
  // "new" request could drop out of the 300-doc window entirely.
  const openSnap = await db.collection("gc_requests").where("status", "==", "new").get();
  const byId = new Map();
  openSnap.docs.forEach((d) => byId.set(d.id, { id: d.id, ...d.data() }));
  if (includeHandled) {
    const recentSnap = await db.collection("gc_requests").orderBy("createdAt", "desc").limit(300).get();
    recentSnap.docs.forEach((d) => { if (!byId.has(d.id)) byId.set(d.id, { id: d.id, ...d.data() }); });
  }
  const reqs = Array.from(byId.values()).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  return { requests: reqs };
});

// Office: mark a request handled/dismissed. "contact" requests are simple
// link-doc field updates (no job/three-way-merge involved), so applied HERE
// rather than depending on the client to remember to; everything else
// (date/thread/punch/answer/file/rsvp) still applies client-side via the crew
// app's transactional merge, tagged fromGC.
exports.gcPortalHandleRequest = functions.https.onCall(async (data) => {
  await requireAdmin(data);
  const id = String(data.id || "");
  const status = ["applied", "dismissed", "new"].indexOf(String(data.status)) !== -1 ? data.status : "applied";
  const ref = db.collection("gc_requests").doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "no such request");
  const req = snap.data() || {};
  if (status === "applied" && req.type === "contact" && Array.isArray(req.contactsProposed) && req.token) {
    await db.collection("gc_links").doc(req.token).update({
      contacts: normalizeGcContacts(req.contactsProposed),
      updatedAt: new Date().toISOString(),
    });
  }
  const handledAt = new Date().toISOString();
  const handledBy = String(data.by || "").slice(0, 60);
  await ref.update({ status, handledBy, handledAt });
  // v737: kept for older office builds; the crew copy (gc_inbox) follows so the
  // job page / My Day show it handled too.
  if (req.type !== "contact" && req.jobId) {
    try {
      const inboxRef = db.collection("gc_inbox").doc(id);
      const inSnap = await inboxRef.get();
      const reopened = status === "new";   // reopened → handled fields cleared on the crew copy
      const p = { status, handledBy: reopened ? "" : handledBy, handledAt: reopened ? "" : handledAt, updatedAt: handledAt };
      if (inSnap.exists) await inboxRef.update(p);
      else await gcWriteInboxCopy(id, { ...req, ...p });
    } catch (e) { functions.logger.warn("[gcPortal] gc_inbox mirror failed (non-fatal)", e.message); }
  }
  await gcRecountInbox();
  // Contractor-visible confirmation (Phase 0 fix) — a compact status marker on
  // the LINK doc, which the portal already subscribes to live (GCPortalPage's
  // onSnapshot), so "did they see my request" is never unknowable from the
  // contractor's side. v737: merged into the existing entry (keeps type/jobId/
  // itemId) and trimmed to 60 without ever dropping a "new" one.
  if (req.token && id) {
    await gcSetRequestStatus(req.token, id, status === "new"
      ? { status, at: handledAt, type: req.type || "", jobId: req.jobId || "", itemId: req.itemId || "", said: gcPortal.requestEcho(req) }
      : { status, respondedAt: handledAt, type: req.type || "", jobId: req.jobId || "", itemId: req.itemId || "", said: gcPortal.requestEcho(req) });
  }
  return { ok: true };
});

// Office link list. gc_links client-list is DENIED (token secrecy), so the
// office reads via this admin-SDK callable. Returns tokens — that's fine, the
// office app is trusted (requireAdmin); the secrecy invariant is about OUTSIDE
// clients, not Homestead's own management UI.
exports.gcPortalListLinks = functions.runWith({ timeoutSeconds: 120 }).https.onCall(async (data) => {
  await requireAdmin(data);
  const snap = await db.collection("gc_links").orderBy("createdAt", "desc").limit(300).get();
  // v773: the job card's Design team pick asks for design teams only (name,
  // color and their job list), so it skips the digest, customer and opener
  // reads below and answers fast. Never returns contacts.
  if (data && data.designTeamsOnly === true) {
    return { designTeams: snap.docs.map((d) => d.data())
      .filter((l) => l.audience === "designer" && l.revoked !== true && l.kind !== "super")
      .map((l) => ({ token: l.token, label: String(l.label || l.gc || ""), accentColor: l.accentColor || "",
        jobIdsInclude: Array.isArray(l.jobIdsInclude) ? l.jobIdsInclude.map(String) : [] })) };
  }
  // v781 (Koy 2026-12-10: "its very slow"): the Contractors tab asks for
  // { lite: true } first, which skips the whole-jobs read behind the Simpro
  // customer picker, and then asks for { customersOnly: true } in the
  // background (the picker, the suggested customers and which jobs already sit
  // on a company link, so the tab never offers a second link for them).
  const lite = !!(data && data.lite === true);
  const customersOnly = !!(data && data.customersOnly === true);
  // v405.1: the mirror auto-heal does NOT run here (it blew this call's 60s
  // timeout on 2026-09-15) — the office calls gcPortalHealMirrors separately.
  // Digest observability (review finding): the office had no way to see when a
  // portal's digest last went out or that a run failed. Batch-read each unique
  // portal's meta + the run-health doc and return them alongside the links.
  const portalIds = customersOnly ? [] : [...new Set(snap.docs.map((d) => d.data().portalId).filter(Boolean))].slice(0, 100);
  const lastDigestByPortal = {};
  if (portalIds.length) {
    try {   // v781: one batched read instead of one round trip per portal
      const metas = await db.getAll(...portalIds.map((pid) => db.collection("gc_portal").doc(pid)));
      metas.forEach((p, i) => { lastDigestByPortal[portalIds[i]] = ((p.exists && p.data()) || {}).lastDigestAt || ""; });
    } catch (e) { portalIds.forEach((pid) => { if (!(pid in lastDigestByPortal)) lastDigestByPortal[pid] = ""; }); }
  }
  // v794: each portal's pending Simpro quotes (shown and hidden), for the link's edit form.
  const quotesByPortal = {};
  if (portalIds.length) {
    try {
      const qx = await db.getAll(...portalIds.map((pid) => db.collection("gc_quote_index").doc(pid)));
      qx.forEach((d, i) => { const v = (d.exists && d.data()) || {}; quotesByPortal[portalIds[i]] = Array.isArray(v.quotes) ? v.quotes : []; });
    } catch (e) { functions.logger.warn("[gcQuotes] index read failed (non-fatal)", e.message); }
  }
  let mailHealth = null;
  try { const h = await db.collection("gc_config").doc("mail_health").get(); if (h.exists) mailHealth = h.data(); } catch (e) {}
  // LIVE soak state (review finding: keying the card badge off mail_health — a
  // last-run snapshot — lies for up to 24h right when Koy flips soak off).
  // Return ONLY the soak fields; never the mail doc itself (it holds the API key).
  let soakLive = null;
  try { const m = (await db.collection("gc_config").doc("mail").get()).data() || {}; soakLive = { soak: !!m.soakTo, soakTo: String(m.soakTo || "") }; } catch (e) {}
  // v737: Simpro customers for the office's per-link customer picker, from the
  // customer map + a light jobs read (select: a few fields, not whole docs).
  // customers: [{ id, name, jobs: [{ id, simproNo, name }] }] (live jobs only).
  // suggestedCustomerIds per link: customers of the jobs that match the link by
  // name or force-include today (minus its excludes). Non-fatal: on a failure
  // the office still gets its links, with empty customer lists.
  let customers = [];
  const suggestedByToken = {};
  const jobLinkToken = {};   // v781: live job id -> the active builder company link it shows on (oldest first)
  if (!lite) try {
    const byNo = await gcLoadCustomerMap(true);
    const js = await db.collection("jobs")
      .select("data.name", "data.simproNo", "data.gc", "data.archived", "data.deleted", "data.archivedAt", "data.type").get();
    const live = js.docs.map((d) => ({ id: d.id, ...(((d.data() || {}).data) || {}) }))
      .filter((j) => j.archived !== true && j.deleted !== true && !j.archivedAt && j.type !== "quote");
    const byCust = new Map();
    live.forEach((j) => {
      const k = gcPortal.simproNoKey(j.simproNo);
      const e = k ? byNo[k] : null;
      if (!e || !e.id) return;
      const c = byCust.get(String(e.id)) || { id: String(e.id), name: String(e.name || ""), jobs: [] };
      if (!c.name && e.name) c.name = String(e.name);
      c.jobs.push({ id: j.id, simproNo: k, name: gcPortal.stripHtml(String(j.name || "")).slice(0, 80) });
      byCust.set(c.id, c);
    });
    // Customers a link already lists keep a chip name even with no live job.
    snap.docs.forEach((d) => (Array.isArray(d.data().simproCustomerIds) ? d.data().simproCustomerIds : []).forEach((cid) => {
      const id = String(cid);
      if (byCust.has(id)) return;
      const hit = Object.keys(byNo).find((sn) => byNo[sn] && String(byNo[sn].id) === id);
      byCust.set(id, { id, name: hit ? String(byNo[hit].name || "") : "", jobs: [] });
    }));
    customers = [...byCust.values()]
      .map((c) => ({ ...c, jobs: c.jobs.sort((a, b) => (parseInt(b.simproNo, 10) || 0) - (parseInt(a.simproNo, 10) || 0)).slice(0, 100) }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)).slice(0, 500);
    snap.docs.forEach((d) => {
      const l = d.data();
      if (l.kind === "super") { suggestedByToken[l.token] = []; return; }
      const inc = Array.isArray(l.jobIdsInclude) ? l.jobIdsInclude : [];
      const exc = Array.isArray(l.jobIdsExclude) ? l.jobIdsExclude : [];
      const ids = new Set();
      live.forEach((j) => {
        if (exc.indexOf(j.id) !== -1) return;
        if (inc.indexOf(j.id) === -1 && gcPortal.gcKeyOf(j.gc) !== l.gcKey) return;
        const cid = gcPortal.customerIdFor(j, byNo);
        if (cid) ids.add(cid);
      });
      suggestedByToken[l.token] = [...ids].slice(0, 20);
    });
    // v781: which jobs already sit on an active company link (same rule as the
    // portal's own membership), so the office isn't offered a second link.
    const companyLinks = snap.docs.map((d) => d.data())
      .filter((l) => l && l.token && l.revoked !== true && l.kind !== "super" && l.audience !== "designer")   // builders only: a design team holding a job is not the builder's link
      .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
    live.forEach((j) => {
      const cid = gcPortal.customerIdFor(j, byNo);
      const hit = companyLinks.find((l) => gcPortal.jobBelongsToLink(j.id, j, l, cid));
      if (hit) jobLinkToken[j.id] = hit.token;
    });
  } catch (e) { functions.logger.warn("[gcPortal] customer list failed (non-fatal)", e.message); }
  if (customersOnly) return { customers, suggestedByToken, jobLinkToken };
  // v757: who opened each design team link (name + email, newest first). One
  // equality query per active design link (no composite index), sorted here.
  const openersByToken = {};
  await Promise.all(snap.docs.map((d) => d.data()).filter((l) => l.audience === "designer" && l.revoked !== true).slice(0, 40).map(async (l) => {
    try {
      const os = await db.collection("gc_opens").where("token", "==", l.token).limit(300).get();
      const seen = new Map();
      os.docs.map((x) => x.data()).sort((a, b) => String(b.at).localeCompare(String(a.at))).forEach((o) => {
        const k = String(o.email || o.name || "").toLowerCase();
        if (!k) return;
        const cur = seen.get(k);
        if (cur) { cur.count++; return; }
        seen.set(k, { name: String(o.name || ""), email: String(o.email || ""), lastAt: String(o.at || ""), count: 1 });
      });
      openersByToken[l.token] = [...seen.values()].slice(0, 25);
    } catch (e) { openersByToken[l.token] = []; }
  }));
  // v798: how often each link was opened (gc_link_opens, one batch read).
  const opensByToken = {};
  try {
    const toks = snap.docs.map((d) => d.data()).filter((l) => l && l.token).map((l) => String(l.token));
    if (toks.length) {
      const os = await db.getAll(...toks.map((tk) => db.collection("gc_link_opens").doc(tk)));
      os.forEach((o) => { if (o.exists) opensByToken[o.id] = gcPortal.portalOpensView(o.data()); });
    }
  } catch (e) { functions.logger.warn("[gcPortal] opens read failed (non-fatal)", e.message); }
  return { lastDigestByPortal, mailHealth, soakLive, customers: lite ? null : customers, customersDeferred: lite, jobLinkToken, opensTracked: true, links: snap.docs.map((d) => {
    const l = d.data();
    return {
      opens: opensByToken[l.token] || null,                           // v798: how often the link was opened
      audience: l.audience === "designer" ? "designer" : "builder",   // v757
      openers: openersByToken[l.token] || [],                         // v757: who opened a design link
      welcomed: (l.welcomed && typeof l.welcomed === "object") ? l.welcomed : {},
      // v737: Simpro customer matching
      simproCustomerIds: Array.isArray(l.simproCustomerIds) ? l.simproCustomerIds.map(String) : [],
      suggestedCustomerIds: suggestedByToken[l.token] || [],
      token: l.token, slug: l.slug, label: l.label, gc: l.gc, gcKey: l.gcKey, portalId: l.portalId,
      accentColor: l.accentColor || "", logoUrl: l.logoUrl || "", contacts: Array.isArray(l.contacts) ? l.contacts : [],
      // Phase 0 fix: jobIdsInclude/Exclude were computed server-side but never
      // returned to the office UI at all — GCPortalManager had no way to show
      // or edit an existing link's hidden/force-included jobs.
      jobIdsInclude: Array.isArray(l.jobIdsInclude) ? l.jobIdsInclude : [],
      jobIdsExclude: Array.isArray(l.jobIdsExclude) ? l.jobIdsExclude : [],
      quotes: l.audience === "designer" || l.kind === "super" ? [] : (quotesByPortal[l.portalId] || []),   // v794
      supersByJob: (l.supersByJob && typeof l.supersByJob === "object") ? l.supersByJob : {},
      revoked: !!l.revoked, createdAt: l.createdAt || "", createdBy: l.createdBy || "",
      // v407 per-super child links
      kind: l.kind === "super" ? "super" : "company",
      viewContactId: l.viewContactId || "", viewName: l.viewName || "",
      jobIdsView: Array.isArray(l.jobIdsView) ? l.jobIdsView : [],
    };
  }) };
});

// ─── v816: the dashboard's Portals hub ───────────────────────────────────────
// Koy 2026-12-18: "this is like a main hub for the portal ... Email, what emails went
// out, what didn't, what didn't work, what worked, what's coming in, who broke an
// email, everything about portal, everything about the link, what link is broken,
// what logo is broken. Everything in its own tab on the dashboard", then "Build it".
// Admin PIN. Read-only except the logo check's cache (gc_config/logo_checks,
// function-only). Returns every active link (opens, jobs on its page, contact count,
// issues, logo state), the contractor mail log, Resend's recent emails with their
// last delivery event (when the key may list them), and gc_bounces.
// Never returns the mail config, API keys or link tokens beyond what the Contractors
// tab already shows an admin.
async function gcHubLogoChecks(links) {
  const ref = db.collection("gc_config").doc("logo_checks");
  let cache = {};
  try { const c = await ref.get(); cache = (c.exists && c.data() && c.data().byUrl) || {}; } catch (e) {}
  const urls = [...new Set(links.map((l) => String(l.logoUrl || "")).filter((u) => /^https:\/\//.test(u)))].slice(0, 60);
  const now = Date.now();
  const stale = urls.filter((u) => !(cache[u] && now - Date.parse(cache[u].at || "") < 6 * 3600000));
  if (stale.length) {
    await Promise.all(stale.slice(0, 25).map(async (u) => {
      let check = "broken";
      try {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 5000);
        const r = await fetch(u, { method: "GET", redirect: "follow", signal: ac.signal });
        clearTimeout(timer);
        check = portalHub.logoCheckOf(r.status, r.headers.get("content-type"));
        try { if (r.body && r.body.cancel) await r.body.cancel(); } catch (e) {}
      } catch (e) { check = "broken"; }
      cache[u] = { check, at: new Date().toISOString() };
    }));
    try {
      const keep = {}; urls.forEach((u) => { if (cache[u]) keep[u] = cache[u]; });
      await ref.set({ byUrl: keep, at: new Date().toISOString() });
    } catch (e) {}
  }
  return cache;
}
async function gcHubResendEmails(cfg) {
  // GET /emails lists the account's sent emails with last_event (Resend API). A key made
  // for sending only can't list: the hub then says so and leans on gc_mail_log alone.
  const out = [];
  let after = "", err = "";
  for (let page = 0; page < 3; page++) {
    try {
      const q = "https://api.resend.com/emails?limit=100" + (after ? "&after=" + encodeURIComponent(after) : "");
      const r = await fetch(q, { headers: { Authorization: "Bearer " + cfg.key } });
      if (!r.ok) { err = r.status === 401 || r.status === 403 ? "key" : "status " + r.status; break; }
      const j = await r.json();
      const data = Array.isArray(j && j.data) ? j.data : [];
      data.forEach((e) => out.push(e));
      if (!j.has_more || !data.length) break;
      after = String(data[data.length - 1].id || "");
      if (!after) break;
      if (portalHub.timeMs(data[data.length - 1].created_at) < Date.now() - 30 * 86400000) break;
    } catch (e) { err = "unreachable"; break; }
  }
  return { emails: out, err };
}
async function gcHubDomainTracking(cfg) {
  try {
    const r = await fetch("https://api.resend.com/domains", { headers: { Authorization: "Bearer " + cfg.key } });
    if (!r.ok) return null;
    const j = await r.json();
    const fromDomain = String(cfg.from || "").split("@")[1] || "";
    const d = (Array.isArray(j && j.data) ? j.data : []).find((x) => String(x.name || "").toLowerCase() === fromDomain.toLowerCase());
    if (!d) return null;
    const pick = (a, b) => (typeof a === "boolean" ? a : typeof b === "boolean" ? b : null);
    return { domain: fromDomain, opens: pick(d.open_tracking, d.tracking && d.tracking.open), clicks: pick(d.click_tracking, d.tracking && d.tracking.click) };
  } catch (e) { return null; }
}
// v817: everything sent from a portal, handled or not: the newest 400 requests plus every one
// still waiting however old, and portal feedback. null = the read failed (the page says so).
async function gcHubIncoming() {
  try {
    const [recent, open, fb] = await Promise.all([
      db.collection("gc_requests").orderBy("createdAt", "desc").limit(400).get(),
      db.collection("gc_requests").where("status", "==", "new").get(),
      db.collection("gc_feedback").orderBy("at", "desc").limit(100).get().catch((e) => { functions.logger.warn("[gcPortalHub] feedback read failed (non-fatal)", e.message); return { docs: [] }; }),
    ]);
    const reqs = recent.docs.concat(open.docs).map((d) => ({ ...(d.data() || {}), id: d.id }));
    const need = [...new Set(reqs.filter((r) => r.jobId && (!r.simproNo || !r.jobName)).map((r) => String(r.jobId)).filter((id) => /^\d{10,15}$/.test(id)))].slice(0, 200);
    const jobsById = {};
    if (need.length) {
      const js = await db.getAll(...need.map((id) => db.collection("jobs").doc(id)), { fieldMask: ["data.simproNo", "data.name"] });
      js.forEach((d) => { if (d.exists) { const j = (d.data() || {}).data || {}; jobsById[d.id] = { simproNo: String(j.simproNo || ""), name: String(j.name || "") }; } });
    }
    return portalHub.incomingRows(reqs, fb.docs.map((d) => ({ ...(d.data() || {}), id: d.id })), jobsById);
  } catch (e) { functions.logger.warn("[gcPortalHub] requests read failed (non-fatal)", e.message); return null; }
}
exports.gcPortalHub = functions.runWith({ timeoutSeconds: 120 }).https.onCall(async (data) => {
  await requireAdmin(data);
  const snap = await db.collection("gc_links").where("revoked", "==", false).get();
  const links = snap.docs.map((d) => d.data()).filter((l) => l && l.token);
  const portalIds = [...new Set(links.map((l) => l.portalId).filter(Boolean))].slice(0, 100);
  // Each portal page's jobs (the mirror is what the GC really sees).
  const mirror = {};
  await Promise.all(portalIds.map(async (pid) => {
    try {
      const [meta, js] = await Promise.all([db.collection("gc_portal").doc(pid).get(), db.collection("gc_portal").doc(pid).collection("jobs").get()]);
      mirror[pid] = {
        exists: meta.exists, lastDigestAt: (meta.exists && (meta.data() || {}).lastDigestAt) || "",
        jobs: js.docs.map((d) => d.data()).filter((j) => j && j.id && !/^q\d+$/.test(String(j.id)))
          .map((j) => ({ id: String(j.id), simproNo: String(j.simproNo || "").replace(/^#/, ""), name: String(j.name || "").slice(0, 80) })),
      };
    } catch (e) { mirror[pid] = { exists: null, jobs: [] }; }
  }));
  const opensByToken = {}, reportByToken = {};
  try {
    const os = links.length ? await db.getAll(...links.map((l) => db.collection("gc_link_opens").doc(String(l.token)))) : [];
    os.forEach((o) => { if (!o.exists) return; const x = o.data() || {}; opensByToken[o.id] = gcPortal.portalOpensView(x); reportByToken[o.id] = { reportedOkAt: x.logoOkAt || "", reportedBrokenAt: x.logoBrokenAt || "", url: x.logoUrl || "" }; });
  } catch (e) { functions.logger.warn("[gcPortalHub] opens read failed (non-fatal)", e.message); }
  const openersByToken = {};
  await Promise.all(links.filter((l) => l.audience === "designer").slice(0, 40).map(async (l) => {
    try {
      const os = await db.collection("gc_opens").where("token", "==", l.token).limit(200).get();
      const seen = new Map();
      os.docs.map((x) => x.data()).sort((a, b) => String(b.at).localeCompare(String(a.at))).forEach((o) => {
        const k = String(o.name || "").trim().toLowerCase();
        if (!k || /^(test|preview tester|sample designer)$/.test(k) || seen.has(k)) return;
        seen.set(k, { name: String(o.name || "").slice(0, 60), lastAt: String(o.at || "") });
      });
      openersByToken[l.token] = [...seen.values()].slice(0, 12);
    } catch (e) { openersByToken[l.token] = []; }
  }));
  const logoCache = await gcHubLogoChecks(links);
  const outLinks = links.map((l) => {
    const m = mirror[l.portalId] || { exists: false, jobs: [] };
    const view = l.kind === "super" ? new Set((Array.isArray(l.jobIdsView) ? l.jobIdsView : []).map(String)) : null;
    const jobs = view ? m.jobs.filter((j) => view.has(j.id)) : m.jobs;
    const rep = reportByToken[l.token] || {};
    const lu = String(l.logoUrl || "");
    const logo = { url: lu, check: lu && logoCache[lu] ? logoCache[lu].check : "",
      reportedOkAt: rep.url === lu ? rep.reportedOkAt : "", reportedBrokenAt: rep.url === lu ? rep.reportedBrokenAt : "" };
    const contacts = portalHub.emailableContacts(l);
    return {
      token: l.token, label: String(l.label || l.gc || "").slice(0, 80), kind: l.kind === "super" ? "super" : "company",
      audience: l.audience === "designer" ? "designer" : "builder", viewName: String(l.viewName || "").slice(0, 60),
      createdAt: String(l.createdAt || ""), portalId: String(l.portalId || ""),
      contactNames: contacts.map((c) => String(c.name || "").split(" ")[0]).filter(Boolean).slice(0, 8),
      contactCount: contacts.length,
      opens: opensByToken[l.token] || null, openers: openersByToken[l.token] || [],
      jobs, lastDigestAt: m.lastDigestAt || "",
      logo: { url: lu, state: portalHub.logoState(logo) },
      issues: portalHub.linkIssues(l, { exists: m.exists !== false, jobCount: m.jobs.length }, logo),
    };
  });
  // The mail log (last 30 days, newest first) and gc_bounces.
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  let log = [];
  try {
    const ls = await db.collection("gc_mail_log").where("at", ">=", since).orderBy("at", "desc").limit(500).get();
    log = ls.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
  } catch (e) { functions.logger.warn("[gcPortalHub] mail log read failed (non-fatal)", e.message); }
  let bounces = [];
  try {
    const bs = await db.collection("gc_bounces").where("createdAt", ">=", since).limit(100).get();
    bounces = bs.docs.map((d) => d.data() || {}).map((b) => ({ email: String(b.email || "").slice(0, 120), event: String(b.event || ""), reason: String(b.reason || "").slice(0, 200), at: String(b.createdAt || "") }));
  } catch (e) {}
  const cfg = await gcLoadMailConfig();
  let resend = { emails: [], err: cfg.key ? "" : "nokey" }, tracking = null;
  if (cfg.key) [resend, tracking] = await Promise.all([gcHubResendEmails(cfg), gcHubDomainTracking(cfg)]);
  const idx = portalHub.contactIndex(links);
  let emails = resend.emails.map((e) => portalHub.emailRow(e, idx));
  if (!emails.length) {
    // No list from Resend: what our own log says went out.
    emails = log.filter((x) => x.status === "sent").map((x) => portalHub.emailRow({ id: x.resendId || x.id, to: x.to, subject: x.subject, at: x.at, last_event: "sent" }, idx));
  }
  const dups = portalHub.duplicateIds(emails);
  emails = emails.map((e) => ({ ...e, dup: dups.has(e.id) }));
  const notSent = log.filter((x) => x.status !== "sent").slice(0, 100).map((x) => ({
    at: portalHub.timeMs(x.at), status: x.status, kind: x.kind, label: x.label, subject: x.subject, reason: x.reason,
    names: (x.to || []).map((a) => (idx.get(String(a).toLowerCase()) || {}).name || "").filter(Boolean),
  }));
  const incoming = await gcHubIncoming();   // v817
  return { at: new Date().toISOString(), incoming, links: outLinks, emails: emails.slice(0, 300), notSent, bounces,
    resendErr: resend.err, tracking, soak: !!cfg.soakTo, logSince: log.length ? log[log.length - 1].at : "" };
});

// ─── GC PORTAL NOTIFICATION ENGINE (Piece 5, email v1) ───────────────────────
// Contractor-facing email: the 8 PM daily digest + INSTANT trigger alerts.
// DESIGN NOTES:
//  • Email send is fetch-based (Resend HTTP API — swapped from SendGrid
//    2026-07-21: new SendGrid signups are Twilio One accounts whose email
//    product is a different API entirely) — no new npm dependency, mirrors
//    the existing Anthropic fetch integration.
//  • The provider key lives in a FUNCTION-ONLY Firestore doc gc_config/mail
//    (rules deny all client access), NOT runWith({secrets}) — so binding never
//    blocks the core onJobUpdate deploy, and the whole portal ships BEFORE email
//    is configured. sendGcMail FAILS SAFE (logs + returns false) when unset.
//  • The hot path (onJobUpdate) only ENQUEUES to gc_notify_queue; scheduled
//    drains do the actual sending, so a job save never waits on the email
//    provider and never depends on email being configured.
//  • Texts are v1.5 (Twilio + A2P 10DLC lead time). v1 = email only; the 3
//    text-eligible triggers are already tagged in gcNotify.TEXT_ALLOWED.
let _gcMailCfg = null, _gcMailCfgAt = 0;
async function gcLoadMailConfig() {
  if (_gcMailCfg && (Date.now() - _gcMailCfgAt) < 300000) return _gcMailCfg;
  let cfg = {};
  try { const d = await db.collection("gc_config").doc("mail").get(); cfg = d.exists ? (d.data() || {}) : {}; } catch (e) {}
  // TRIM every value (2026-07-28): these are hand-typed into the Firestore
  // console, and a stray leading/trailing space is invisible there but fatal —
  // " koy@..." failed GC_EMAIL_RE and silently dropped Reply-To. A pasted API
  // key with a trailing newline would break auth the same silent way.
  const T = (v) => String(v == null ? "" : v).trim();
  _gcMailCfg = {
    key: T(cfg.key),
    from: T(cfg.from) || "updates@homesteadelectric.net",
    origin: (T(cfg.origin) || "https://app.homesteadelectric.net").replace(/\/+$/, ""),
    // Lesson from the Phase 0 pass: every doc field a consumer reads MUST be
    // spread into this cached object, or the consumer silently reads
    // undefined (bounce tracking was dead for exactly that reason once).
    // webhookSecret = Resend webhook signing secret (Svix "whsec_..." format).
    webhookSecret: T(cfg.webhookSecret),
    // Optional Reply-To for outbound digests/instants — set this to a REAL
    // mailbox (e.g. koy@) so a contractor who just hits Reply doesn't bounce
    // off the unmonitored from address.
    replyTo: T(cfg.replyTo),
    // SOAK TEST (temporary): when set to a mailbox, EVERY outbound GC email is
    // rerouted here instead of the real contractor (sendGcMail), and the nightly
    // digest sends one per active portal regardless of contact config / change-
    // gate. No contractor receives anything while this is set. Clear the field
    // to end the soak and return to normal behavior. Empty = off.
    // Koy, 2026-12-11: "I want everything to go to my work email. I don't really look at the other one."
    // soakTo in the doc stays the on/off switch; whatever address it holds, the test copies land in his work
    // inbox (the same address as GC_KOY_WORK_INBOX below).
    soakTo: T(cfg.soakTo) ? "koy@homesteadelectric.net" : "",
  };
  _gcMailCfgAt = Date.now();
  return _gcMailCfg;
}
function gcPortalUrl(origin, token) {
  // v410: /p/<token> (server-rendered HTML with the link's own manifest); the
  // old ?gcportal= form still works and redirects here.
  return (origin || "https://homestead-electric.vercel.app") + "/p/" + encodeURIComponent(token || "");
}
// Resend free tier allows 2 requests/second — pace consecutive sends inside
// this one funnel (digest + drain + test all flow through here) so a burst of
// recipients can't trip 429s. 600ms floor ≈ 1.6 req/s.
let _gcLastSendAt = 0;
// The one address a test may reach past the soak reroute (Koy 2026-12-09: "My work email is fine"): his own work
// inbox, fixed here and in duetWrites/gcLinks.js KOY_WORK_INBOX. Only with direct:true AND exactly this address.
const GC_KOY_WORK_INBOX = "koy@homesteadelectric.net";
// v816: every contractor send, failure and skip lands in gc_mail_log (function-only; the
// dashboard's Portals hub reads it through gcPortalHub). meta = { kind, label, token, portalId }.
// Never throws and never holds up a send.
async function gcMailLog(entry) {
  try { await db.collection("gc_mail_log").add(portalHub.mailLogEntry({ at: new Date().toISOString(), ...entry })); }
  catch (e) { functions.logger.warn("[gcMailLog] write failed (non-fatal)", e.message); }
}
async function sendGcMail({ to, subject, html, direct, meta }) {
  const cfg = await gcLoadMailConfig();
  const m = meta && typeof meta === "object" ? meta : {};
  if (!cfg.key) { functions.logger.info("[gcMail] gc_config/mail not set — email skipped", { to }); await gcMailLog({ ...m, status: "not_sent", to, subject, reason: "Email isn't set up" }); return false; }
  // SOAK: reroute every send to soakTo; prefix the subject with the intended
  // recipient so you can see who it WOULD have gone to. Belt-and-suspenders —
  // even a send path we didn't touch can't reach a real contractor while set.
  const toKoyWork = direct === true && String(to || "").trim().toLowerCase() === GC_KOY_WORK_INBOX;
  if (cfg.soakTo && GC_EMAIL_RE.test(cfg.soakTo) && !toKoyWork) {
    subject = "[SOAK → " + String(to || "?").slice(0, 60) + "] " + String(subject || "");
    to = cfg.soakTo;
  }
  if (!to || !GC_EMAIL_RE.test(String(to))) { await gcMailLog({ ...m, status: "not_sent", to, subject, reason: "Not a real email address" }); return false; }
  try {
    const wait = _gcLastSendAt + 600 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    _gcLastSendAt = Date.now();
    const payload = {
      from: "Homestead Electric <" + cfg.from + ">",
      to: [String(to)],
      subject: String(subject || "Homestead Electric").slice(0, 200),
      html: String(html || ""),
    };
    if (cfg.replyTo && GC_EMAIL_RE.test(cfg.replyTo)) payload.reply_to = cfg.replyTo;
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + cfg.key, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) { let body = ""; try { body = (await resp.text()).slice(0, 400); } catch (e) {} functions.logger.warn("[gcMail] send failed", { status: resp.status, body }); await gcMailLog({ ...m, status: "failed", to, subject: payload.subject, reason: "Email service said " + resp.status }); return false; }
    let resendId = "";
    try { resendId = String(((await resp.json()) || {}).id || ""); } catch (e) {}
    await gcMailLog({ ...m, status: "sent", to, subject: payload.subject, resendId });
    return true;
  } catch (e) { functions.logger.warn("[gcMail] send error", e.message); await gcMailLog({ ...m, status: "failed", to, subject, reason: String(e.message || "send error") }); return false; }
}
// Phase 0 fix: send a REAL digest render to a one-off address (Koy's own
// inbox, or anyone else he wants to check with) so he can verify provider
// setup, DNS/SPF/DKIM, HTML rendering, and subject lines BEFORE any real
// contractor ever receives one. Never touches gc_notify_queue or any real
// contact — this is a preview send, full stop, capped hard at one address.
exports.gcPortalSendTestMail = functions.https.onCall(async (data) => {
  await requireAdmin(data);
  return gcSendTestMailCore(data);
});
// v760: the callable's body, factored out (two callers): the Contractors tab's
// Send test digest (admin PIN) and duetApi's gcLink.edit op testDigest
// (gcDeps.sendTestMail, after Koy's yes; there only to the test inbox).
async function gcSendTestMailCore(data) {
  const token = String(data.token || "");
  const to = String(data.to || "").trim();
  if (!GC_EMAIL_RE.test(to)) throw new functions.https.HttpsError("invalid-argument", "a valid 'to' address is required");
  const linkSnap = await db.collection("gc_links").doc(token).get();
  if (!linkSnap.exists) throw new functions.https.HttpsError("not-found", "no such link");
  const link = linkSnap.data();
  const cfg = await gcLoadMailConfig();
  if (!cfg.key) throw new functions.https.HttpsError("failed-precondition", "gc_config/mail isn't set yet — nothing to test. Add a Resend key first.");
  const jobsSnap = await db.collection("gc_portal").doc(link.portalId).collection("jobs").get();
  const jobs = jobsSnap.docs.map((d) => d.data()).filter(Boolean);
  const pmeta = (await db.collection("gc_portal").doc(link.portalId).get()).data() || {};
  const isDesign = link.audience === "designer";   // v757
  const direct = data.direct === true && to.toLowerCase() === GC_KOY_WORK_INBOX;   // Koy's work inbox only
  if (data.welcome === true) {
    // Koy 2026-12-09: a test of the welcome email (builder or design team), once, to this one address.
    const jobCount = jobs.filter((j) => j && !gcNotify.isComplete(j)).length;
    const w = isDesign
      ? gcEmail.designWelcomeEmail(gcEmail.brandFor(link, cfg.origin), jobCount, gcPortalUrl(cfg.origin, link.token))
      : gcEmail.welcomeEmail(gcEmail.brandFor(link, cfg.origin), jobCount, gcPortalUrl(cfg.origin, link.token));
    const okW = await sendGcMail({ to, subject: "[TEST] " + w.subject, html: w.html, direct });
    if (!okW) throw new functions.https.HttpsError("internal", "Send failed — check gc_config/mail (key/from/domain auth) and the function logs.");
    return { ok: true, sentTo: to, soakedTo: direct ? null : (cfg.soakTo || null), jobCount, welcome: true };
  }
  const dg = isDesign
    ? gcNotify.designDigestSections(jobs, { link, since: pmeta.lastDigestAt || "" })
    : gcNotify.digestSections(jobs, { link, since: pmeta.lastDigestAt || "" });   // v755: same as the real digest
  // v756: the real weekday email, designed, to this one address.
  const em = isDesign
    ? gcEmail.designDailyEmail(gcEmail.brandFor(link, cfg.origin), jobs, dg, gcPortalUrl(cfg.origin, link.token), gcDayIndex())
    : gcEmail.dailyEmail(gcEmail.brandFor(link, cfg.origin), jobs, dg, gcPortalUrl(cfg.origin, link.token), gcDayIndex());
  const ok = await sendGcMail({ to, subject: "[TEST] " + em.subject, html: em.html, direct });
  if (!ok) throw new functions.https.HttpsError("internal", "Send failed — check gc_config/mail (key/from/domain auth) and the function logs.");
  // soakedTo tells the office where the mail ACTUALLY went (sendGcMail reroutes
  // every send while gc_config/mail.soakTo is set) — without it the UI says
  // "check <typed address>" and the office hunts the wrong inbox.
  return { ok: true, sentTo: to, soakedTo: direct ? null : (cfg.soakTo || null), jobCount: jobs.length };
}

// ─── Bounce/complaint webhook (Resend, Svix-signed) ──────────────────────────
// Records every bounce / complaint / hard-failure Resend reports so a bad
// contractor address gets a human look instead of silently dropping (the
// rollout checklist's "check gc_bounces next morning" step). Verified via
// Resend's Svix webhook signature — HMAC-SHA256 over "id.timestamp.body" with
// the base64 signing secret ("whsec_..."), checked in constant time with a
// ±5-min timestamp window (pure verifier + tests live in gcNotify.js). NOT
// requireAppKey/requireAdmin, since Resend is the caller, not the app. No new
// npm dependency (no svix package — Node's crypto covers it). Fails safe both
// ways: if no signing secret is configured yet, this logs and no-ops rather
// than trusting an unverifiable POST; if the signature doesn't check out, the
// event is dropped. NOTE the export keeps its historical name so the deployed
// endpoint URL (…cloudfunctions.net/gcSendGridWebhook) stays stable — it now
// serves Resend events.
exports.gcSendGridWebhook = functions.https.onRequest(async (req, res) => {
  try {
    const cfg = await gcLoadMailConfig();
    if (!cfg.webhookSecret) {
      // Not configured yet — safe no-op (matches sendGcMail's fail-safe
      // posture). Return 200 so the provider doesn't retry-storm an
      // unconfigured endpoint.
      functions.logger.info("[gcBounce] webhookSecret not set — event ignored");
      res.status(200).send("ok");
      return;
    }
    const svixId = req.get("svix-id") || "";
    const svixTs = req.get("svix-timestamp") || "";
    const svixSig = req.get("svix-signature") || "";
    const rawBody = req.rawBody ? req.rawBody.toString("utf8") : JSON.stringify(req.body || {});
    if (!gcNotify.verifySvixSignature(cfg.webhookSecret, svixId, svixTs, rawBody, svixSig)) {
      functions.logger.warn("[gcBounce] signature check failed — dropping event");
      res.status(400).send("bad signature");
      return;
    }
    // Resend delivers ONE event per POST: { type: "email.bounced", data: {...} }
    const evt = (req.body && typeof req.body === "object") ? req.body : {};
    const MAP = { "email.bounced": "bounce", "email.complained": "spamreport", "email.failed": "dropped", "email.suppressed": "suppressed" };
    const kind = MAP[String(evt.type || "")];
    if (kind) {
      const d = evt.data || {};
      const reason = String((d.bounce && d.bounce.message) || (d.failed && d.failed.reason) || evt.type || "").slice(0, 300);
      const addrs = [].concat(d.to || []).map((a) => String(a || "").slice(0, 200)).filter(Boolean);
      await Promise.all(addrs.map((email) => db.collection("gc_bounces").add({
        email,
        event: kind,
        reason,
        eventId: String(svixId).slice(0, 200),
        createdAt: new Date().toISOString(),
      })));
      if (addrs.length) functions.logger.info("[gcBounce] recorded", { count: addrs.length, kind });
    }
    res.status(200).send("ok");
  } catch (e) {
    functions.logger.warn("[gcBounce] handler error (non-fatal)", e.message);
    res.status(200).send("ok"); // never make the provider retry-storm on our bug
  }
});

function gcLocalHour() {
  try { return (parseInt(new Date().toLocaleString("en-US", { timeZone: TZ, hour: "numeric", hour12: false }), 10) || 0) % 24; }
  catch (e) { return 12; }
}
// Quiet hours 9 PM–7 AM: instants queued now get a sendAt of ~next 7 AM local.
function gcQuietSendAtIso() {
  const hour = gcLocalHour();
  let until = 0;
  if (hour >= 21) until = (24 - hour) + 7; else if (hour < 7) until = 7 - hour;
  return new Date(Date.now() + until * 3600000).toISOString();
}

// Per-recipient digest scoping across a portal's active links: map email → the
// job-id set they should see (null = all jobs). Assigned supers see only their
// jobs; unassigned/office contacts see everything.
function gcDigestRecipients(linksForPortal) {
  const map = new Map();
  (linksForPortal || []).forEach((l) => {
    const contacts = Array.isArray(l.contacts) ? l.contacts : [];
    const sbj = (l.supersByJob && typeof l.supersByJob === "object") ? l.supersByJob : {};
    // Keyed by contact ID, not name (Phase 0 fix) — renaming a contact must
    // never silently drop them from digest scoping.
    const assigned = {}; // contact id → Set(jobIds) assigned on this link
    Object.keys(sbj).forEach((jid) => (Array.isArray(sbj[jid]) ? sbj[jid] : []).forEach((s) => {
      const k = String(s || "").trim(); if (k) (assigned[k] = assigned[k] || new Set()).add(jid);
    }));
    contacts.forEach((c) => {
      if (!c || c.email === false) return;
      const addr = String(c.emailAddr || "").trim().toLowerCase();
      if (!GC_EMAIL_RE.test(addr)) return;
      const id = String(c.id || "").trim();
      const theirJobs = id && assigned[id] ? assigned[id] : null; // null = all
      const prev = map.get(addr);
      if (!prev) map.set(addr, { jobIds: theirJobs ? new Set(theirJobs) : null });
      else if (prev.jobIds === null || theirJobs === null) prev.jobIds = null;
      else theirJobs.forEach((j) => prev.jobIds.add(j));
    });
  });
  return map;
}

// Enqueue INSTANT trigger emails for a GC (deduped by recipient across links,
// per-job routing). Enqueued (not sent) so the hot path never calls SendGrid.
async function gcEnqueueInstants(gcKey, jobId, triggers) {
  if (!triggers || !triggers.length || !gcKey) return;
  const ls = await db.collection("gc_links").where("gcKey", "==", gcKey).where("revoked", "==", false).get();
  if (ls.empty) return;
  const recipMap = new Map(); // email → representative link (branding)
  ls.docs.forEach((d) => {
    const link = d.data();
    gcNotify.emailRecipients(link, jobId).forEach((c) => {
      const addr = String(c.emailAddr || "").trim();
      if (GC_EMAIL_RE.test(addr) && !recipMap.has(addr)) recipMap.set(addr, link);
    });
  });
  if (!recipMap.size) return;
  const cfg = await gcLoadMailConfig();
  const sendAt = gcNotify.inQuietHours(gcLocalHour()) ? gcQuietSendAtIso() : new Date().toISOString();
  const ops = [];
  triggers.forEach((trig) => {
    const { subject } = gcNotify.instantContent(trig.type, trig.payload);
    const words = gcEmail.alertWords(trig.type, trig.payload);   // v756: designed alert
    recipMap.forEach((link, addr) => {
      // Deep link straight to the job this alert is about (v357) — digests stay
      // on the board root (they span jobs), instants point at their one job.
      const html = gcEmail.alertEmail(gcEmail.brandFor(link, cfg.origin), subject, words.headline, words.detail, gcPortalUrl(cfg.origin, link.token) + (jobId ? "?job=" + encodeURIComponent(jobId) : "")).html; // v410: /p/<token>?job=
      ops.push(db.collection("gc_notify_queue").add({ to: addr, subject, html, sendAt, tries: 0, createdAt: new Date().toISOString(),
        label: String(link.label || link.gc || "").slice(0, 80), token: String(link.token || ""), portalId: String(link.portalId || "") }));   // v816: for the mail log
    });
  });
  await Promise.all(ops);
}

// v756 (Koy 2026-12-08: "we want them to see the link every day, so they click
// on it and they use the portal"): every WEEKDAY at 6:30 AM, ONE email per
// contractor with per-recipient job scoping, sent even when nothing changed
// (it leads with what's new when something did). Was 8 PM, change-gated.
// No-content portals (every job complete) still get nothing.
exports.gcPortalDailyDigest = functions.runWith({ timeoutSeconds: 300 }).pubsub   // v756: every portal sends now, at ~0.6 s a mail
  .schedule("30 6 * * 1-5").timeZone(TZ).onRun(async () => {
    // v737: settings/gcMailHealth (client-readable, function-written) — the
    // dashboard warns "Contractor emails stopped" when lastRunAt goes stale or
    // failed > 0. lastStartAt now; the rest at the end (a crash mid-run leaves
    // lastRunAt old, which is exactly the warning).
    const healthRef = db.collection("settings").doc("gcMailHealth");
    try { await healthRef.set({ lastStartAt: new Date().toISOString() }, { merge: true }); }
    catch (e) { functions.logger.warn("[gcPortalDailyDigest] gcMailHealth start write failed", { message: e.message }); }
    const cfg = await gcLoadMailConfig();
    const links = await db.collection("gc_links").where("revoked", "==", false).get();
    // v405: heal any mirror still on an older projection shape before building
    // digests from it (a digest read off a stale mirror would omit new fields).
    // Budgeted (this scheduled fn has the default 60s timeout); whatever is
    // left heals on the next office tab open or tomorrow's run.
    try { await gcPortalHealStaleMirrors(links.docs.map((d) => d.data()), { budgetMs: 20000 }); } catch (e) {}
    const byPortal = {};
    links.docs.forEach((d) => { const l = d.data(); if (l.portalId) (byPortal[l.portalId] = byPortal[l.portalId] || []).push(l); });
    let sent = 0, portals = 0, failed = 0, portalsChecked = 0;
    for (const portalId of Object.keys(byPortal)) {
      portalsChecked++;
      const group = byPortal[portalId];
      const rep = group.find((l) => l.kind !== "super") || group[0];   // v756: the company link names and links the email
      const pdoc = await db.collection("gc_portal").doc(portalId).get();
      const meta = pdoc.data() || {};
      // v756: no change-gate any more — a quiet day still gets the email (the
      // link in their inbox every weekday is the point).
      const jobsSnap = await db.collection("gc_portal").doc(portalId).collection("jobs").get();
      const allJobs = jobsSnap.docs.map((d) => d.data()).filter(Boolean);
      if (!allJobs.length) continue;
      let any = false;
      // SOAK: one digest per portal (all jobs) straight to you, bypassing the
      // per-contact loop — so you see every portal even before contractor emails
      // are configured. sendGcMail reroutes the address regardless.
      const recipients = cfg.soakTo ? [[cfg.soakTo, { jobIds: null }]] : gcDigestRecipients(group);
      // v755: one view of the builder across its links (company + super links):
      // every contact name and every request status, for "Needs you" and our replies.
      const asLink = { ...rep, contacts: group.flatMap((l) => (Array.isArray(l.contacts) ? l.contacts : [])),
        requestStatuses: Object.assign({}, ...group.map((l) => (l.requestStatuses && typeof l.requestStatuses === "object" ? l.requestStatuses : {}))) };
      // v816: a portal with news but nobody on its links to email. Logged as "didn't go
      // out" for the dashboard's Portals hub (Koy: "what emails went out, what didn't").
      if (!cfg.soakTo && !recipients.size) {
        try {
          const isDesign0 = rep.audience === "designer";
          const dg0 = isDesign0 ? gcNotify.designDigestSections(allJobs, { link: asLink, since: meta.lastDigestAt || "" })
            : gcNotify.digestSections(allJobs, { link: asLink, since: meta.lastDigestAt || "" });
          if (dg0.hasContent) {
            const em0 = isDesign0
              ? gcEmail.designDailyEmail(gcEmail.brandFor(rep, cfg.origin), allJobs, dg0, gcPortalUrl(cfg.origin, rep.token), gcDayIndex())
              : gcEmail.dailyEmail(gcEmail.brandFor(rep, cfg.origin), allJobs, dg0, gcPortalUrl(cfg.origin, rep.token), gcDayIndex());
            await gcMailLog({ status: "not_sent", kind: "daily", subject: em0.subject, label: rep.label || rep.gc, token: rep.token, portalId, reason: "Nobody on the link to email" });
          }
        } catch (e) { functions.logger.warn("[gcPortalDailyDigest] not-sent log failed (non-fatal)", e.message); }
      }
      for (const [addr, r] of recipients) {
        const jobs = r.jobIds === null ? allJobs : allJobs.filter((j) => r.jobIds.has(j.id));
        const isDesign = rep.audience === "designer";   // v757: a design team gets its own email
        const dg = isDesign
          ? gcNotify.designDigestSections(jobs, { link: asLink, since: meta.lastDigestAt || "" })
          : gcNotify.digestSections(jobs, { link: asLink, since: meta.lastDigestAt || "" });
        if (!dg.hasContent) continue;
        // v756: the designed email (logos, big number, job cards, tip of the day)
        const em = isDesign
          ? gcEmail.designDailyEmail(gcEmail.brandFor(rep, cfg.origin), jobs, dg, gcPortalUrl(cfg.origin, rep.token), gcDayIndex())
          : gcEmail.dailyEmail(gcEmail.brandFor(rep, cfg.origin), jobs, dg, gcPortalUrl(cfg.origin, rep.token), gcDayIndex());
        const html = em.html;
        const subject = em.subject;
        if (await sendGcMail({ to: addr, subject, html, meta: { kind: "daily", label: rep.label || rep.gc, token: rep.token, portalId } })) { sent++; any = true; }
        else {
          // Review finding: a failed recipient was silently skipped — and once
          // lastDigestAt advanced, the change-gate meant they never got that
          // night's digest at all. Hand the item to gc_notify_queue (the 5-min
          // drain retries it up to 5 times) and count it toward `any`, since
          // the queue now owns delivery for this recipient.
          failed++;
          try {
            await db.collection("gc_notify_queue").add({ to: addr, subject, html, sendAt: new Date().toISOString(), tries: 0, createdAt: new Date().toISOString(),
              label: String(rep.label || rep.gc || "").slice(0, 80), token: String(rep.token || ""), portalId, kind: "daily" });
            any = true;
          } catch (e) { functions.logger.warn("[gcPortalDailyDigest] failed send could not be queued", { message: e.message }); }
        }
      }
      if (any) portals++;
      // Soak sends must NOT advance lastDigestAt (review finding) — otherwise
      // the change-gate would suppress each portal's first REAL digest the
      // night the soak ends (soak already bypasses the gate on the way in).
      if (any && !cfg.soakTo) { await db.collection("gc_portal").doc(portalId).set({ lastDigestAt: new Date().toISOString() }, { merge: true }); }
    }
    // Run-health doc (review finding: a failing run was invisible — 403s never
    // reach gc_bounces, only function logs nobody reads). Function-only via the
    // existing gc_config/{docId} deny-all rule; surfaced to the office through
    // gcPortalListLinks → the Contractors-tab banner.
    try {
      await db.collection("gc_config").doc("mail_health").set({
        lastRunAt: new Date().toISOString(), sent, failed, portalsWithContent: portals,
        soak: !!cfg.soakTo, soakTo: cfg.soakTo || "",
      });
    } catch (e) { functions.logger.warn("[gcPortalDailyDigest] health write failed", { message: e.message }); }
    try {
      const endAt = new Date().toISOString();
      await healthRef.set({
        lastRunAt: endAt, soak: !!cfg.soakTo, sent, failed, portalsChecked,
        ...(sent > 0 ? { lastSentAt: endAt } : {}),   // only when something really went out
      }, { merge: true });
    } catch (e) { functions.logger.warn("[gcPortalDailyDigest] gcMailHealth end write failed", { message: e.message }); }
    functions.logger.info("[gcPortalDailyDigest] ran", { portals, sent, failed, portalsChecked });
    return null;
  });

// Drain the instant queue every 5 min (sends due items; quiet-hours items wait
// for their ~7 AM sendAt). Drops an item after 5 failed tries so an unconfigured
// provider can't build an infinite backlog.
exports.gcPortalDrainQueue = functions.pubsub
  .schedule("every 5 minutes").timeZone(TZ).onRun(async () => {
    const nowIso = new Date().toISOString();
    const due = await db.collection("gc_notify_queue").where("sendAt", "<=", nowIso).limit(100).get();
    let sent = 0;
    for (const d of due.docs) {
      const q = d.data();
      // Idempotency (review finding): if a prior drain sent this but its delete
      // failed, the doc is marked sent — retry ONLY the delete, never the send.
      if (q.sent) { await d.ref.delete().catch(() => {}); continue; }
      // v816: the same alert went to Rakk twice, 0.3 s apart (Dec 16 and Dec 18): two
      // drains ran at once and both sent the same queue item, or the item was queued
      // twice. Claim the item first (a drain that loses the claim skips it), then send
      // the same address + subject only once in 10 minutes (gc_notify_sent, function-only).
      let claimed = false;
      try {
        claimed = await db.runTransaction(async (t) => {
          const cur = await t.get(d.ref);
          if (!cur.exists) return false;
          const c = cur.data() || {};
          if (c.sent || (c.claimedAt && Date.now() - Date.parse(c.claimedAt) < 10 * 60000)) return false;
          t.update(d.ref, { claimedAt: new Date().toISOString() });
          return true;
        });
      } catch (e) { claimed = false; }
      if (!claimed) continue;
      const dupKey = require("crypto").createHash("sha1").update(String(q.to || "").toLowerCase() + "|" + String(q.subject || "")).digest("hex");
      const dupRef = db.collection("gc_notify_sent").doc(dupKey);
      let dup = false;
      try {
        dup = await db.runTransaction(async (t) => {
          const cur = await t.get(dupRef);
          const at = cur.exists ? Date.parse((cur.data() || {}).at || "") : 0;
          if (at && Date.now() - at < 10 * 60000) return true;
          t.set(dupRef, { at: new Date().toISOString() });
          return false;
        });
      } catch (e) { dup = false; }
      if (dup) { await d.ref.delete().catch(() => {}); functions.logger.info("[gcPortalDrainQueue] same email sent in the last 10 min — skipped"); continue; }
      const ok = await sendGcMail({ to: q.to, subject: q.subject, html: q.html,
        meta: { kind: q.kind || "alert", label: q.label || "", token: q.token || "", portalId: q.portalId || "" } });
      if (ok) {
        sent++;
        try { await d.ref.delete(); }
        catch (e) { await d.ref.update({ sent: true }).catch(() => {}); }
      } else {
        const tries = (q.tries || 0) + 1;
        await dupRef.delete().catch(() => {});   // v816: a failed send may go again
        if (tries >= 5) await d.ref.delete().catch(() => {});
        else await d.ref.update({ tries, claimedAt: admin.firestore.FieldValue.delete() }).catch(() => {});
      }
    }
    if (due.docs.length) functions.logger.info("[gcPortalDrainQueue] ran", { due: due.docs.length, sent });
    return null;
  });

// ─── Plan intake (PLAN_INTAKE_SPEC.md Phase 1, 2026-10-03) ───────────────────
// Calendar walk → Simpro quote → Drive folder "_Quotes/Quote #N" → renamed to
// "#<job> - <name>" and moved up on conversion → new Simpro attachments filed.
// All logic lives in functions/planIntake/ (pure rules prebuild-tested by
// scripts/planintake-test.js). This block only hands it existing helpers — no
// function above is changed. Mode lives on planIntakeState/config (dry → test →
// live; missing = dry). Calendar is read as Koy via the PLAN_INTAKE_GOOGLE_OAUTH
// secret (scripts/plan-intake-google-auth.js) — set it BEFORE the first deploy.
// Deploy ONLY these two:
//   firebase deploy --only functions:planIntakeWatcher,functions:linkQuoteFolder
const _planIntake = require("./planIntake/watcher.js")({
  functions, db, google, TZ, FieldValue: admin.firestore.FieldValue,
  simproReqWithRetry,
  driveFullClient: _driveFullClient,
  driveUploadResumable: _driveUploadResumable,
  planDocPull,
  jobFolderName: _jobFolderName,
  JOBS_PARENT_FOLDER_ID,
  requireAppKey,
  sendToName,   // ops alert to Koy if the calendar sign-in dies (once a day)
  sendGcMail,   // Phase 4: the 5 pm plan summary email (Resend)
  requireAdmin, // Phase 4: "file it from the Plans card" (name + PIN, admin/manager)
  gcAccessOf: gcAdminAccessOf,
  commercialGroups: _commercialGroups,   // residential only: same Commercial / Multi Family setting as commercial mode
});
exports.planIntakeWatcher = _planIntake.planIntakeWatcher;
exports.linkQuoteFolder   = _planIntake.linkQuoteFolder;
// Phase 2: the Claude Code Routine's only door in (bearer token PLAN_ROUTINE_TOKEN).
exports.planRoutineApi    = _planIntake.planRoutineApi;
// Phase 4: 5 pm summary email, 6:30 am walk push, file-from-the-card.
exports.planIntakeDigest   = _planIntake.planIntakeDigest;
exports.planIntakeWalkPush = _planIntake.planIntakeWalkPush;
exports.planFileByHand     = _planIntake.planFileByHand;
// v542: "Not ours" from the office dashboard (same gate as planFileByHand).
exports.planDismissByHand  = _planIntake.planDismissByHand;

// ─── Duet write access (connector decision D9, 2026-11-03) ──────────────────
// Claude Duet's only door into Command Center for writes: the Homestead
// connector calls duetApi with the bearer secret DUET_WRITE_TOKEN
// (scripts/duet-write-token.js). Ship 1: tasks (needs create + update) through
// the app's own task shape (functions/needShape.js = src/needShape.js). Every
// call is one item, one transaction, audited in duet_writes/<requestId>.
// Ship 8 (2026-11-03): material.sendPo runs the SAME sendMaterialPO factory
// below in-process (functions/materialPO/send.js) with these real deps and
// requireMember replaced by Koy's settings/users record — so the Gmail sender is
// built first, above this export (it only needs functions + db).
// Ship 10 (2026-11-03, office): broadcast.send runs the SAME sendBroadcastAs
// body the sendBroadcast callable runs (factored out of its onCall above, two
// callers) as Koy's record after ND.isBroadcaster; planIntake.decide runs the
// watcher's own decide() through _planIntake.decideById (the /decide route's
// body, one function, two callers). Neither is a copy.
// Deploy ONLY this one:
//   FUNCTIONS_DISCOVERY_TIMEOUT=120 firebase deploy --only functions:duetApi --project homestead-electric
const _poGmail = require("./materialPO/gmail.js")({ functions, db });
const _duet = require("./duetWrites/api.js")({ functions, db, FieldValue: admin.firestore.FieldValue, FieldPath: admin.firestore.FieldPath, getUsers, TZ, storage: admin.storage(),
  materialDeps: { simproReqWithRetry, accessOf: gcAdminAccessOf, loadMailConfig: gcLoadMailConfig, gmailSend: _poGmail.send },
  officeDeps: { sendBroadcastAs, isBroadcaster: ND.isBroadcaster, planDecide: _planIntake.decideById },
  calendarDeps: { staff: () => sbActiveStaff(), tripWrite: (...x) => sbTripWrite(...x),
    clearField: () => admin.firestore.FieldValue.delete() },   // clears ONE key in the calendar's plans map (a proposal Duet takes back); never a document
  // v760: the Contractors tab's own Save and Send test digest bodies (gcUpdateLinkCore /
  // gcSendTestMailCore, one function each, two callers), the test-mode state ONLY from
  // gc_config/mail (never the key: hasKey is a yes/no), and customer names from the
  // customer map (no Simpro call).
  gcDeps: { updateLink: (d) => gcUpdateLinkCore(d), sendTestMail: (d) => gcSendTestMailCore(d), refreshPortal: (token) => gcRefreshPortalFor(token),   // refreshPortal: v827
    mailState: async () => { const c = await gcLoadMailConfig(); return { soakTo: String(c.soakTo || ""), hasKey: !!c.key }; },
    customerNames: async () => { const by = (await gcLoadCustomerMap(true)) || {}; const out = {}; Object.values(by).forEach((v) => { if (v && v.id && !out[String(v.id)]) out[String(v.id)] = String(v.name || ""); }); return out; } } });
exports.duetApi = _duet.duetApi;
exports.duetRead = _duet.duetRead;   // v668: the crew calendar as data for Duet (read only)
exports.duetBook = _duet.duetBook;   // after v668: Duet books through the calendar's Book rules (preview, then confirm)
exports.duetSplit = _duet.duetSplit;   // 2026-12-17: split a big Design uploads PDF into parts beside it (Duet, preview then run)
exports.duetPlanPage = _duet.duetPlanPage;   // Dec 22 2026: swap a FieldInk plan's PDF for a clean page, old one saved first (Duet, preview then swap)

// ─── Claude tab on /dashboard (2026-11-04) ───────────────────────────────────
// Koy: one page for him, one Josh and Brady can view, and no more separate
// tracking sheets. Reads duet_writes (every Command Center change Duet made) and
// claude_activity (Simpro schedule writes + the messages Duet read), both
// server-only under the rules' catch-all, so this callable is the only way in.
// Gate: a live ADMIN PIN (requireAdmin, then admin only — not manager). The
// message words go only to Koy's own record; every other admin gets counts
// (functions/claudeActivity.js builds both cuts). Read-only: no write anywhere.
// Deploy ONLY this one:
//   FUNCTIONS_DISCOVERY_TIMEOUT=120 firebase deploy --only functions:claudeActivity --project homestead-electric
const _claudeActivity = require("./claudeActivity.js");
exports.claudeActivity = functions.https.onCall(async (data) => {
  const user = await requireAdmin(data);
  if (gcAdminAccessOf(user) !== "admin") throw new functions.https.HttpsError("permission-denied", "The Claude tab is for admins.");
  const days = Math.min(60, Math.max(1, parseInt(data && data.days, 10) || 14));
  const since = new Date(Date.now() - days * 86400 * 1000).toISOString();
  const [dw, ca, pq, pw] = await Promise.all([
    db.collection("duet_writes").where("at", ">", since).orderBy("at", "desc").limit(1000).get(),
    db.collection("claude_activity").where("at", ">", since).orderBy("at", "desc").limit(2000).get(),
    // Plan Intake (2026-11-04): decisions made in the window, and what still waits on Koy.
    db.collection("agentQueue").where("decidedAt", ">", since).orderBy("decidedAt", "desc").limit(500).get(),
    db.collection("agentQueue").where("status", "==", "unmatched").select().get(),
  ]);
  return _claudeActivity.buildActivity({
    duet: dw.docs.map(d => [d.id, d.data()]), activity: ca.docs.map(d => [d.id, d.data()]),
    plans: pq.docs.map(d => [d.id, d.data()]), plansWaiting: pw.docs.filter(d => !/^(dry|test)_/.test(d.id)).length,
    viewer: user, wantOwners: !!(data && data.owners), nowIso: new Date().toISOString(),
  });
});

// ─── Team phone list (SW v655) ───────────────────────────────────────────────
// Koy, 2026-11-16: "can we add all of our crews emails and phone numbers to the app? and in the
// option to CC somebody on a purchase order etc a drop down with all emails there to choose
// from?"; 2026-11-19: "everyone needs to be able to have everybody's number". Simpro's employee
// Primary Contact stays the one place to type them; nothing is saved in Firestore (open reads).
// Gate: any live team PIN except contractors. Read-only. Merge in functions/teamContacts.js,
// tested by scripts/team-contacts-test.js. Deploy ONLY this one:
//   FUNCTIONS_DISCOVERY_TIMEOUT=120 firebase deploy --only functions:teamContacts --project homestead-electric
const _teamContacts = require("./teamContacts.js");
let _teamContactsCache = { at: 0, rows: null };
exports.teamContacts = functions.https.onCall(async (data) => {
  const user = await requireMember(data);
  if (!_teamContacts.mayRead(user)) throw new functions.https.HttpsError("permission-denied", "The team phone list is for Homestead staff.");
  const now = Date.now();
  if (!_teamContactsCache.rows || now - _teamContactsCache.at > 10 * 60e3 || (data && data.fresh === true && now - _teamContactsCache.at > 30e3)) {
    const r = await simproReqWithRetry("GET", "/employees/?pageSize=250&columns=ID,Name,Archived,PrimaryContact");
    if (!r || !r.ok || !Array.isArray(r.data)) {
      if (_teamContactsCache.rows) return { ok: true, stale: true, contacts: _teamContactsCache.rows };
      throw new functions.https.HttpsError("unavailable", "Couldn't reach Simpro. Try again in a minute.");
    }
    _teamContactsCache = { at: now, rows: r.data };
  }
  const contacts = _teamContacts.buildContacts(_teamContactsCache.rows, await getUsers());
  return { ok: true, contacts };
});

// v739 (Koy 2026-12-07: "show the jobs Foreman as well"): a name → phone book
// for the GC portal's foreman line, from the same Simpro employee read as the
// team phone list (shared 10-minute cache). Never throws; null when Simpro and
// the cache are both unavailable (the portal then shows the foreman's name only).
async function gcLoadPhoneBook() {
  try {
    const now = Date.now();
    if (!_teamContactsCache.rows || now - _teamContactsCache.at > 10 * 60e3) {
      const r = await simproReqWithRetry("GET", "/employees/?pageSize=250&columns=ID,Name,Archived,PrimaryContact");
      if (r && r.ok && Array.isArray(r.data)) _teamContactsCache = { at: now, rows: r.data };
    }
    if (!_teamContactsCache.rows) return null;
    const contacts = _teamContacts.buildContacts(_teamContactsCache.rows, await getUsers());
    const byKey = {}, byFirst = {};
    contacts.forEach((c) => {
      const name = String((c && c.name) || "").trim();
      if (!name) return;
      const entry = { name, phone: String(c.phone || "") };
      byKey[name.toLowerCase().replace(/\s+/g, " ")] = entry;
      const first = name.split(/\s+/)[0].toLowerCase();
      byFirst[first] = Object.prototype.hasOwnProperty.call(byFirst, first) ? null : entry;   // shared first name → no guess
    });
    return { byKey, byFirst };
  } catch (e) {
    functions.logger.warn("[gcPortal] phone book unavailable (non-fatal)", e.message);
    return null;
  }
}

// ─── Meetings' running list (SW v699) ─────────────────────────────────────────
// Koy, 2026-12-01: "Build and deploy. I really like the mockups so let's just do it." One running list of items
// per meeting (meeting_items), each meeting's page in its Google Doc's order (meeting_layouts, admins edit), and
// who sees which meeting from their Team record: admins all four; foremen Lead + Foreman; jr. foremen, leads and
// crew the Lead Meeting. Dollar figures refused everywhere but the Friday Strategy. Rules and shapes:
// functions/meetingItems.js (tested by scripts/meeting-items-test.js). Both collections are server only
// (firestore.rules' catch-all). Also the one way to read a Friday Strategy record now (dollars; rules lock
// meetings/strategy_* to the server): { action: "record" } and { action: "weeks" }, admins only. Deploy ONLY this one:
//   FUNCTIONS_DISCOVERY_TIMEOUT=120 firebase deploy --only functions:meetingsApi --project homestead-electric
const _mi = require("./meetingItems.js");
// v713 (Koy 2026-12-02: "copies of the whole meeting"): a copy of each meeting once it is over. meeting_snapshots is
// server only (firestore.rules catch-all); <id>__costs keeps the Foreman Meeting's Job Costs page as it stood.
async function saveMeetingSnapshot(kind, ymd, nowIso, rebuilt) {
  const id = `${kind}_${ymd}`;
  const [its, lay, rec] = await Promise.all([
    db.collection("meeting_items").where("kind", "==", kind).get(),
    db.collection("meeting_layouts").doc(kind).get(),
    db.collection("meetings").doc(id).get(),
  ]);
  const snap = _mi.buildSnapshot({ kind, ymd, items: its.docs.map(d => ({ ...d.data(), id: d.id })), layoutSaved: lay.exists ? lay.data() : null,
    record: rec.exists ? rec.data() : null, nowIso, rebuilt });
  const writes = [db.collection("meeting_snapshots").doc(id).set(snap)];
  if (kind === "foreman") {
    const [pc, gs] = await Promise.all([db.collection("settings").doc("phaseCosts").get(), db.collection("settings").doc("goalsSimpro").get()]);
    writes.push(db.collection("meeting_snapshots").doc(id + "__costs").set({ kind, date: ymd, takenAt: nowIso,
      costsDoc: pc.exists ? pc.data() : null, costsGoals: gs.exists ? gs.data() : null }));
  }
  await Promise.all(writes);
  return snap;
}
// Every 30 minutes: any meeting that is over and has no copy yet gets one (so a copy is at most 30 minutes after the
// meeting, and a missed run catches up). Deploy: firebase deploy --only functions:meetingSnapshots
exports.meetingSnapshots = functions
  .runWith({ memory: "512MB", timeoutSeconds: 120 })
  .pubsub.schedule("*/30 * * * *")
  .timeZone(TZ)
  .onRun(async () => {
    const nowMs = Date.now(), nowIso = new Date(nowMs).toISOString();
    for (const kind of _mi.KINDS) {
      const ymd = _mi.lastHeld(kind, nowMs);
      const have = await db.collection("meeting_snapshots").doc(`${kind}_${ymd}`).get();
      let copied = have.exists;
      if (!copied) {
        try { await saveMeetingSnapshot(kind, ymd, nowIso, false); copied = true; console.log("[meetingSnapshots] saved", kind, ymd); }
        catch (e) { console.error("[meetingSnapshots]", kind, ymd, e && e.message); }
      }
      // This week only: once the meeting's copy is saved, its oneWeek items come off (the copy keeps them).
      if (!copied) continue;
      try {
        const ow = await db.collection("meeting_items").where("oneWeek", "==", true).where("status", "==", "open").limit(200).get();
        const ids = _mi.oneWeekExpired(ow.docs.map(d => ({ ...d.data(), id: d.id })), kind, ymd);
        if (ids.length) {
          const batch = db.batch();
          ids.forEach(id => batch.update(db.collection("meeting_items").doc(id), { status: "removed", removedBy: _mi.ONE_WEEK_BY, removedAt: nowIso, updatedAt: nowIso }));
          await batch.commit();
          console.log("[meetingSnapshots] this week only, taken off", kind, ymd, ids.length);
        }
      } catch (e) { console.error("[meetingSnapshots] this week only", kind, ymd, e && e.message); }
    }
    return null;
  });

exports.meetingsApi = functions.https.onCall(async (data) => {
  const user = await requireMember(data);
  const role = _mi.roleOf(user);
  const kinds = _mi.kindsFor(role);
  if (!kinds.length) throw new functions.https.HttpsError("permission-denied", "Meetings are for the Homestead team.");
  const act = String((data && data.action) || "list");
  const nowIso = new Date().toISOString();
  const items = db.collection("meeting_items");
  const layouts = db.collection("meeting_layouts");
  if (act === "list") {
    const since = new Date(Date.now() - 15 * 60e3).toISOString();
    const sinceDone = new Date(Date.now() - _mi.DONE_DAYS * 864e5).toISOString();   // v701: checked items stay shown, crossed out
    const [open, recent, done, ls] = await Promise.all([
      items.where("status", "==", "open").limit(3000).get(),
      items.where("updatedAt", ">", since).limit(500).get(),
      items.where("doneAt", ">", sinceDone).limit(2000).get(),
      layouts.get(),
    ]);
    const byId = new Map();
    done.docs.concat(open.docs, recent.docs).forEach(d => byId.set(d.id, { ...d.data(), id: d.id }));
    const saved = {}; ls.docs.forEach(d => { saved[d.id] = d.data(); });
    const lay = {}; kinds.forEach(k => { lay[k] = _mi.layoutFor(k, saved[k], role); });
    // v712: where an add goes right now (next week's meeting once this week's is over) and this week's meeting date.
    const nowMs = Date.now(), landsOn = {}, weekOf = {};
    kinds.forEach(k => { landsOn[k] = _mi.weekFor(k, nowMs); weekOf[k] = _mi.meetingOfWeek(k, nowMs); });
    return { ok: true, role, kinds, me: user.name || "", meId: user.id || "", layouts: lay, landsOn, weekOf, items: _mi.viewItems(Array.from(byId.values()), user, nowMs) };
  }
  if (act === "add") {
    const id = String((data && data.id) || "");
    if (!_mi.ITEM_ID.test(id)) throw new functions.https.HttpsError("invalid-argument", "Bad item id.");
    const jobId = String((data && data.jobId) || "");
    if (jobId && !/^[A-Za-z0-9_-]{1,120}$/.test(jobId)) throw new functions.https.HttpsError("invalid-argument", "Bad job id.");
    let out = null;
    await db.runTransaction(async (tx) => {
      const ref = items.doc(id);
      const [s, js] = await Promise.all([tx.get(ref), jobId ? tx.get(db.collection("jobs").doc(jobId)) : Promise.resolve(null)]);
      if (s.exists) { out = { ok: true, item: { ...s.data(), id } }; return; }   // a retried call adds nothing twice
      const jd = js && js.exists ? (js.data() || {}) : null;
      const job = jd ? { id: jobId, ...(jd.data && typeof jd.data === "object" ? jd.data : jd) } : null;
      const p = _mi.planAdd(data, user, job, nowIso);
      if (p.refused) { out = { ok: false, refused: p.refused }; return; }
      tx.set(ref, p.item);
      out = { ok: true, item: p.item };
    });
    return out;
  }
  if (["done", "reopen", "remove", "edit", "who", "photo", "unphoto", "file", "unfile", "addlink", "unlink", "sent", "unsent", "week"].includes(act)) {
    const id = String((data && data.id) || "");
    if (!_mi.ITEM_ID.test(id)) throw new functions.https.HttpsError("invalid-argument", "Bad item id.");
    let out = null;
    await db.runTransaction(async (tx) => {
      const ref = items.doc(id);
      const s = await tx.get(ref);
      const p = _mi.planUpdate(act, s.exists ? { ...s.data(), id } : null, data, user, nowIso);
      if (p.refused) { out = { ok: false, refused: p.refused }; return; }
      if (p.patch) tx.update(ref, p.patch);
      const merged = { ...(s.data() || {}), ...(p.patch || {}), id };
      out = { ok: true, item: { ...merged, forWeek: _mi.forWeekOf(merged) } };
    });
    return out;
  }
  if (act === "layout") {
    const kind = String((data && data.kind) || "");
    let out = null;
    await db.runTransaction(async (tx) => {
      const ref = layouts.doc(_mi.KINDS.includes(kind) ? kind : "_none");
      const s = await tx.get(ref);
      const p = _mi.planLayout(kind, s.exists ? s.data() : null, data, role, Math.random().toString(36).slice(2, 10));
      if (p.refused) { out = { ok: false, refused: p.refused }; return; }
      tx.set(ref, { ...p.layout, updatedAt: nowIso, updatedBy: user.name || "" });
      out = { ok: true, key: p.key || "", layout: _mi.layoutFor(kind, p.layout, role) };
    });
    return out;
  }
  if (act === "import") {
    // This week's open things from the old meeting records, once (ids from where they were).
    const kind = String((data && data.kind) || ""), date = String((data && data.date) || ""), prevDate = String((data && data.prevDate) || "");
    if (!kinds.includes(kind)) throw new functions.https.HttpsError("permission-denied", "You can't open that meeting.");
    const okDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Math.abs(Date.parse(d + "T12:00:00Z") - Date.now()) < 21 * 864e5;
    if (!okDate(date) || (prevDate && !/^\d{4}-\d{2}-\d{2}$/.test(prevDate))) throw new functions.https.HttpsError("invalid-argument", "Bad meeting date.");
    const curId = `${kind}_${date}`, prevId = prevDate ? `${kind}_${prevDate}` : "";
    const [c, pv, pf] = await Promise.all([db.collection("meetings").doc(curId).get(), prevId ? db.collection("meetings").doc(prevId).get() : Promise.resolve(null),
      db.collection("meetings").doc(kind + "__prefs").get()]);
    const plan = _mi.importPlan(kind, { cur: c.exists ? c.data() : null, curId, prev: pv && pv.exists ? pv.data() : null, prevId, prefs: pf.exists ? pf.data() : null }, nowIso);
    if (!plan.length) return { ok: true, added: 0 };
    const refs = plan.map(it => items.doc(it.id));
    let added = 0;
    for (let i = 0; i < refs.length; i += 200) {
      const chunk = refs.slice(i, i + 200);
      const snaps = await db.getAll(...chunk);
      const batch = db.batch();
      snaps.forEach((sn, k) => { if (!sn.exists) { batch.create(chunk[k], plan[i + k]); added++; } });
      await batch.commit();
    }
    return { ok: true, added };
  }
  if (act === "snapshots" || act === "snapshot") {
    // v713: past meetings. The list of saved copies of one meeting, or one copy, with the meeting's own who-sees-what.
    const kind = String((data && data.kind) || "");
    if (!kinds.includes(kind)) throw new functions.https.HttpsError("permission-denied", "You can't open that meeting.");
    if (act === "snapshots") {
      const s = await db.collection("meeting_snapshots").where("kind", "==", kind).select("date", "takenAt").get();
      return { ok: true, dates: s.docs.filter(d => !/__costs$/.test(d.id)).map(d => (d.data() || {}).date).filter(Boolean).sort().reverse() };
    }
    const date = String((data && data.date) || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new functions.https.HttpsError("invalid-argument", "Bad meeting date.");
    const id = `${kind}_${date}`;
    let snap = null;
    const sn = await db.collection("meeting_snapshots").doc(id).get();
    if (sn.exists) snap = sn.data();
    else if (date <= _mi.lastHeld(kind, Date.now())) snap = await saveMeetingSnapshot(kind, date, nowIso, true);   // an older week: made now, from what's kept
    if (!snap) return { ok: true, snapshot: null };
    const view = _mi.viewSnapshot(snap, user);
    let costs = null;
    if (kind === "foreman" && view) { const c = await db.collection("meeting_snapshots").doc(id + "__costs").get(); costs = c.exists ? c.data() : null; }
    return { ok: true, snapshot: view, costs };
  }
  if (act === "record" || act === "weeks") {
    // The Friday Strategy's own records (dollars): admins only, through here only.
    if (role !== "admin") throw new functions.https.HttpsError("permission-denied", "The Friday Strategy is for admins.");
    if (act === "weeks") {
      const s = await db.collection("meetings").where("type", "==", "strategy").select("date").get();
      return { ok: true, weeks: s.docs.map(d => (d.data() || {}).date).filter(Boolean).sort().reverse() };
    }
    const ids = (Array.isArray(data && data.ids) ? data.ids : []).map(String).slice(0, 4);
    if (!ids.length || ids.some(x => !/^strategy_(\d{4}-\d{2}-\d{2}|_prefs)$/.test(x))) throw new functions.https.HttpsError("invalid-argument", "Bad meeting id.");
    const snaps = await db.getAll(...ids.map(x => db.collection("meetings").doc(x)));
    const recs = {}; snaps.forEach((sn, i) => { recs[ids[i]] = sn.exists ? sn.data() : null; });
    return { ok: true, records: recs };
  }
  throw new functions.https.HttpsError("invalid-argument", "Unknown meetings action.");
});

// ─── Reports in the Claude tab (SW v616) ─────────────────────────────────────
// Koy, 2026-11-05: reports "easily accessable from the claude section in
// dashboard", "from here on any reports will go there as well organized
// neatly". claude_reports is server-only (rules: no client access), written
// only by duetApi's report.file / report.archive (functions/duetWrites/reports.js).
// This callable is the only way to read one. Gate: a live team PIN
// (requireMember). Owners-only reports (any with dollar figures) go to the
// ADMIN tier alone; to anyone else they don't exist (not found, title never
// sent). List mode sends no report bodies; { id } sends that one report.
// v667: non-admins get the foreman copy only (no dollar or cost lines), and
// not at all once archived or shared off; { id, share } is the one write
// (admins: turn the share link off / on). Deploy ONLY this one:
//   FUNCTIONS_DISCOVERY_TIMEOUT=120 firebase deploy --only functions:claudeReports,functions:duetApi --project homestead-electric
const _claudeReports = require("./duetWrites/reports.js");
// Reports filed on a quote-only job (no job number yet): read those jobs, so a quote Simpro has since made
// a job shows that job's number (reports.js liveNumber). Read-only; at most 100 job reads per call.
async function quoteReportJobs(docs) {
  const ids = [...new Set((docs || []).filter(d => d && !d.jobNo && d.quoteNo && /^[A-Za-z0-9_-]{1,80}$/.test(String(d.jobId || ""))).map(d => String(d.jobId)))].slice(0, 100);
  if (!ids.length) return {};
  const out = {};
  try {
    const snaps = await db.getAll(...ids.map(id => db.collection("jobs").doc(id)));
    snaps.forEach(s => { if (s.exists) out[s.id] = (s.data() || {}).data || null; });
  } catch (e) { functions.logger.warn("[claudeReports] quote job read failed", { error: e.message }); }
  return out;
}
exports.claudeReports = functions.https.onCall(async (data) => {
  const user = await requireMember(data);
  const isAdmin = gcAdminAccessOf(user) === "admin";
  const id = String((data && data.id) || "");
  if (id) {
    if (!/^rep_[A-Za-z0-9_-]{6,48}$/.test(id)) throw new functions.https.HttpsError("invalid-argument", "Bad report id.");
    const ref = db.collection("claude_reports").doc(id);
    // v667: an admin turns a report's share link off or back on ({ id, share }).
    // The only write here: shareOff / shareOffAt on that one report.
    if (data && typeof data.share === "boolean") {
      if (!isAdmin) throw new functions.https.HttpsError("permission-denied", "Only admins turn sharing on or off.");
      let out = null;
      await db.runTransaction(async (tx) => {
        const s = await tx.get(ref);
        const p = _claudeReports.planShare({ id, share: data.share }, s.exists ? s.data() : null, new Date().toISOString());
        if (p.refused) { out = { ok: false, refused: p.refused }; return; }
        if (p.patch) tx.update(ref, p.patch);
        out = { ok: true, shareOff: !data.share };
      });
      return out;
    }
    const s = await ref.get();
    const d = s.exists ? s.data() : null;
    return _claudeReports.buildOne(id, d, { isAdmin, job: (await quoteReportJobs(d ? [d] : []))[d && d.jobId] || null });
  }
  const snap = await db.collection("claude_reports").orderBy("updatedAt", "desc").limit(1000)
    .select("jobId", "jobNo", "quoteNo", "jobName", "type", "title", "forWho", "ownersOnly", "filedAt", "updatedAt", "version", "chars", "archived", "shareOff").get();
  const rows = snap.docs.map(d => [d.id, d.data()]);
  return { ok: true, isAdmin, reports: _claudeReports.buildList(rows, { isAdmin, includeArchived: false, jobs: await quoteReportJobs(rows.map(r => r[1])) }) };
});

// ─── Nightly Margin Watch email (v788) ────────────────────────────────────────
// Koy, 2026-12-10: "Set up a nightly email to me Josh Brady and the foreman and lead of the job for any
// job in margin watch with the report", then "I approve the auto send." Pure half and the rules for
// which jobs count: functions/marginWatchMail.js (scripts/margin-watch-mail-test.js).
// Every day at 2:00 PM Denver (Koy 2026-12-11, was 7 PM), with a 2:30 PM pass that sends only a report
// not yet sent (after the margin-tracker's morning refresh): one email per watched job whose Margin Watch report has a version not yet sent.
// Settings: gc_config/margin_watch_mail (server-only), { mode: off | test | live, testTo, always, alwaysTo }.
// A missing doc is TEST: every email goes only to testTo (else gc_config/mail.soakTo, else Koy's work
// inbox) with "[TEST → who it would reach]" in the subject. Live sends to Koy, Josh, Brady (by name from
// Simpro's employee list) plus the job card's foreman and lead. Emails are read from Simpro at send time
// and never saved. Sent versions and the last run: gc_config/margin_watch_mail_log.
// Deploy ONLY these:
//   FUNCTIONS_DISCOVERY_TIMEOUT=120 firebase deploy --only functions:marginWatchMailNightly,functions:marginWatchMailPreview --project homestead-electric
const _mwMail = require("./marginWatchMail.js");
async function mwContacts() {
  const now = Date.now();
  if (!_teamContactsCache.rows || now - _teamContactsCache.at > 10 * 60e3) {
    const r = await simproReqWithRetry("GET", "/employees/?pageSize=250&columns=ID,Name,Archived,PrimaryContact");
    if (r && r.ok && Array.isArray(r.data)) _teamContactsCache = { at: now, rows: r.data };
  }
  if (!_teamContactsCache.rows) return null;
  return _teamContacts.buildContacts(_teamContactsCache.rows, await getUsers());
}
async function mwSend(mail, { to, subject, html, text }) {
  const wait = _gcLastSendAt + 600 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  _gcLastSendAt = Date.now();
  const payload = { from: "Homestead Electric <" + mail.from + ">", to, subject: String(subject).slice(0, 200), html, text };
  if (mail.replyTo && GC_EMAIL_RE.test(mail.replyTo)) payload.reply_to = mail.replyTo;
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST", headers: { Authorization: "Bearer " + mail.key, "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  if (!resp.ok) { let b = ""; try { b = (await resp.text()).slice(0, 300); } catch (e) {} functions.logger.warn("[marginWatchMail] send failed", { status: resp.status, b }); return false; }
  return true;
}
// send:false = plan and render only (the preview); send:true = the nightly run.
async function runMarginWatchMail({ send, now = new Date() }) {
  const [cfgSnap, logSnap, totalsSnap] = await db.getAll(db.doc("gc_config/margin_watch_mail"), db.doc("gc_config/margin_watch_mail_log"), db.doc("settings/simproTotals"));
  const mail = await gcLoadMailConfig();
  const cfg = _mwMail.configOf(cfgSnap.exists ? cfgSnap.data() : null, mail);
  if (send && cfg.mode === "off") return { ok: true, mode: "off", sent: [], skipped: [] };
  const log = logSnap.exists ? (logSnap.data() || {}) : {};
  const sentKey = cfg.mode === "live" ? "sentLive" : "sentTest";
  const byNo = ((totalsSnap.exists ? totalsSnap.data() : {}) || {}).byNo || {};
  const stageByNo = {}; Object.keys(byNo).forEach((n) => { stageByNo[n] = (byNo[n] && byNo[n].stage) || ""; });
  const rs = await db.collection("claude_reports").where("type", "==", "margin").get();
  const reports = rs.docs.map((d) => [d.id, d.data()]);
  const jobIds = [...new Set(reports.map(([, r]) => String((r && r.jobId) || "")).filter(Boolean))];
  const jobsById = {};
  if (jobIds.length) (await db.getAll(...jobIds.map((id) => db.collection("jobs").doc(id)))).forEach((s) => { jobsById[s.id] = s.exists ? (((s.data() || {}).data) || null) : null; });
  const plan = _mwMail.pickWatched({ reports, jobsById, stageByNo, sent: log[sentKey] || {}, now });
  const contacts = plan.send.length ? await mwContacts() : [];
  if (plan.send.length && !contacts) return { ok: false, error: "Couldn't read Simpro's employee list for email addresses. Nothing was sent.", mode: cfg.mode };
  const out = [], marks = {};
  for (const { id, report, job } of plan.send) {
    const rcpt = _mwMail.recipientsFor(job, cfg, contacts);
    const live = cfg.mode === "live";
    const base = { id, jobNo: String(job.simproNo || report.jobNo || "").replace(/^#/, ""), jobName: job.name || report.jobName || "", version: report.version || 1, missing: rcpt.missing };
    if (live && !rcpt.to.length) { out.push({ ...base, sent: false, why: "nobody to send to" }); continue; }
    // v788b: owners get the full report; the foreman and lead get the crew copy (no labor-rate comparison).
    // One email to everyone when the two copies are the same.
    let anyOk = false;
    for (const part of _mwMail.emailsFor({ report, job, rcpt })) {
      const row = { ...base, who: part.who, to: part.people.map((p) => p.name + (p.role ? " (" + p.role + ")" : "")), subject: part.email.subject };
      if (part.refused || !_mwMail.looksSafe(part.email)) { out.push({ ...row, sent: false, why: part.refused ? "labor-rate check refused the crew copy" : "money check refused it" }); continue; }
      if (!send) { out.push({ ...row, html: part.email.html, text: part.email.text }); continue; }
      if (!mail.key) { out.push({ ...row, sent: false, why: "gc_config/mail has no key" }); continue; }
      const ok = await mwSend(mail, live ? { to: part.to, subject: part.email.subject, html: part.email.html, text: part.email.text }
        : { to: [cfg.testTo], subject: "[TEST → " + row.to.join(", ").slice(0, 120) + "] " + part.email.subject, html: part.email.html, text: part.email.text });
      anyOk = anyOk || ok;
      out.push({ ...row, sent: ok });
    }
    if (anyOk) marks[sentKey + "." + id] = report.version || 1;
  }
  if (send) {
    await db.doc("gc_config/margin_watch_mail_log").set({ lastRun: { at: now.toISOString(), mode: cfg.mode,
      sent: out.map(({ html, text, ...r }) => r), skipped: plan.skipped } }, { merge: true });
    if (Object.keys(marks).length) await db.doc("gc_config/margin_watch_mail_log").update(marks);
  }
  functions.logger.info("[marginWatchMail]", { mode: cfg.mode, send, emails: out.length, skipped: plan.skipped.length });
  return { ok: true, mode: cfg.mode, emails: out, skipped: plan.skipped };
}
exports.marginWatchMailNightly = functions
  .runWith({ timeoutSeconds: 120, memory: "256MB" })
  .pubsub.schedule("0,30 14 * * *").timeZone(TZ)   // Koy 2026-12-11: "Let's have the margin watch go out at two" (2:30 pass sends only reports not ready at 2)
  .onRun(() => stampAutoRun("marginWatchMail", () => runMarginWatchMail({ send: true })));
// Admins: what tonight's run would send, rendered, without sending anything.
exports.marginWatchMailPreview = functions.https.onCall(async (data) => {
  await requireAdmin(data);
  return runMarginWatchMail({ send: false });
});

// ─── Morning Daily Job Updates email ───────────────────────────────────────────
// Koy, 2026-12-11 (voice): "a daily email to me, Josh, Brady, and Justin with all daily updates in it and all
// recent and not recent and all job status notes all in one spot so we can see them all" (not the foremen or
// leads). Pure half: functions/dailyJobsMail.js (scripts/daily-jobs-mail-test.js).
// Weekdays 8:00 PM Denver (Koy, 2026-12-15, voice: "we have a daily updates email every day at 8 8 or yeah, sometime in
// the morning. Can we change that to like 8 p.m.?"; was 6:00 AM). Each run covers everything written since the last
// email went out (lastSentLive), so the switch skips nothing and repeats nothing: the first 8 PM run picks up from that
// morning's 6 AM email, and Monday's covers Friday 8 PM through Monday. The function keeps its old name so the deploy
// moves the existing schedule instead of leaving a second 6 AM job behind.
// One email with every live job's daily updates and status notes, grouped by job
// number and name, what is new since the last email first. No money fields are read.
// Settings: gc_config/daily_jobs_mail (server-only), { mode: off | test | live, testTo, always, alwaysTo }.
// A missing doc is LIVE (Koy, 2026-12-11: "Yes, I want them added to the daily email"). mode "test" sends only to
// testTo with "[TEST → who it would reach]" in the subject. Live sends to Koy Wilkinson, Josh Cloward, Brady Nelson
// and Justin Cloward (emails read from Simpro's employee list at send time, never saved).
// Last run + last send time: gc_config/daily_jobs_mail_log.
// Deploy ONLY these:
//   FUNCTIONS_DISCOVERY_TIMEOUT=120 firebase deploy --only functions:dailyJobsMailMorning,functions:dailyJobsMailFirst,functions:dailyJobsMailPreview --project homestead-electric
const _djMail = require("./dailyJobsMail.js");
async function runDailyJobsMail({ send, now = new Date() }) {
  const [cfgSnap, logSnap] = await db.getAll(db.doc("gc_config/daily_jobs_mail"), db.doc("gc_config/daily_jobs_mail_log"));
  const mail = await gcLoadMailConfig();
  const cfg = _djMail.configOf(cfgSnap.exists ? cfgSnap.data() : null, mail);
  if (send && cfg.mode === "off") return { ok: true, mode: "off", sent: false };
  const log = logSnap.exists ? (logSnap.data() || {}) : {};
  const lastKey = cfg.mode === "live" ? "lastSentLive" : "lastSentTest";
  // The first live run picks up from the last test email, so Monday's covers Friday on.
  const since = Date.parse(log[lastKey] || log.lastSentTest || "") || null;
  const snap = await db.collection("jobs").get();
  const jobs = snap.docs.map((d) => [d.id, ((d.data() || {}).data) || null]);
  const plan = _djMail.planDigest({ jobs, since, now });
  const contacts = await mwContacts();
  if (!contacts) return { ok: false, error: "Couldn't read Simpro's employee list for email addresses. Nothing was sent.", mode: cfg.mode };
  const rcpt = _djMail.recipientsFor(cfg, contacts);
  const email = _djMail.renderDigest(plan, { now, rcpt, logoUrl: /^https:\/\//.test(mail.origin || "") ? mail.origin + "/hs-logo-white.png" : "" });
  const counts = { news: plan.news.length, quiet: plan.quiet.length, empty: plan.empty.length, live: plan.liveCount, olderPerJob: email.olderN, htmlBytes: email.html.length };
  const base = { ok: true, mode: cfg.mode, subject: email.subject, to: rcpt.people.map((p) => p.name), missing: rcpt.missing, counts, since: new Date(plan.since).toISOString() };
  if (!_djMail.looksSafe(email)) return { ...base, ok: false, sent: false, error: "money check refused it" };
  if (!send) return { ...base, html: email.html, text: email.text };
  if (!mail.key) return { ...base, ok: false, sent: false, error: "gc_config/mail has no key" };
  const live = cfg.mode === "live";
  if (live && !rcpt.to.length) return { ...base, ok: false, sent: false, error: "nobody to send to" };
  const ok = await mwSend(mail, live ? { to: rcpt.to, subject: email.subject, html: email.html, text: email.text }
    : { to: [cfg.testTo], subject: "[TEST → " + base.to.join(", ").slice(0, 120) + "] " + email.subject, html: email.html, text: email.text });
  const at = now.toISOString();
  await db.doc("gc_config/daily_jobs_mail_log").set({ lastRun: { at, ...base, sent: ok }, ...(ok ? { [lastKey]: at } : {}) }, { merge: true });
  functions.logger.info("[dailyJobsMail]", { mode: cfg.mode, sent: ok, ...counts });
  return { ...base, sent: ok };
}
exports.dailyJobsMailMorning = functions
  .runWith({ timeoutSeconds: 120, memory: "512MB" })
  .pubsub.schedule("0 20 * * 1-5").timeZone(TZ)   // 8:00 PM Mon-Fri, America/Denver (daylight saving handled by the time zone)
  .onRun(() => stampAutoRun("dailyJobsMail", () => runDailyJobsMail({ send: true })));
// Koy, 2026-12-11: "send a first one now and then everyday after". Runs every 5 minutes but sends only until the
// first LIVE email has gone out (lastSentLive in the log), at most 3 tries; after that it only reads two docs and stops.
// Same mode and recipients as the morning run.
exports.dailyJobsMailFirst = functions
  .runWith({ timeoutSeconds: 120, memory: "512MB" })
  .pubsub.schedule("every 5 minutes").timeZone(TZ)
  .onRun(async () => {
    const ref = db.doc("gc_config/daily_jobs_mail_log");
    let go = false;
    // Koy, 2026-12-11 21:15: "will you send the daily update email to everybody? now? Today? It looks good, and then we
    // can continue at the 6 a.m. scheduled run" / "Yes, send it." So: one first LIVE send too (Koy, Josh, Brady, Justin),
    // only while the mode is live and no live email has gone out yet; it stops once lastSentLive is set (max 3 tries).
    const cfgRef = db.doc("gc_config/daily_jobs_mail");
    await db.runTransaction(async (tx) => {
      const [s, c] = await Promise.all([tx.get(ref), tx.get(cfgRef)]);
      const log = s.exists ? (s.data() || {}) : {};
      const live = _djMail.configOf(c.exists ? c.data() : null, {}).mode === "live";
      if (!live || log.lastSentLive || (log.firstLiveTries || 0) >= 3) return;
      const claimed = Date.parse(log.firstLiveClaimAt || "");
      if (isFinite(claimed) && Date.now() - claimed < 4 * 60e3) return;
      tx.set(ref, { firstLiveClaimAt: new Date().toISOString(), firstLiveTries: (log.firstLiveTries || 0) + 1 }, { merge: true });
      go = true;
    });
    if (!go) return null;
    return stampAutoRun("dailyJobsMail", () => runDailyJobsMail({ send: true }));
  });
// Admins: what the next evening's email would look like, rendered, without sending anything.
exports.dailyJobsMailPreview = functions.https.onCall(async (data) => {
  await requireAdmin(data);
  return runDailyJobsMail({ send: false });
});

// ─── "Change order signed" email to the job's foreman and lead ─────────────────
// Koy, 2026-12-17: when a change order gets signed, the job's foreman (and, "Probably the lead too", the lead) gets an
// email with the CO's task lines, material lines ("3x material, 2x this material, not provide and install") and
// estimated time, so the crew knows the new work before they show up. No dollars or cost numbers.
// Fired from onJobUpdate on the CO's move from not signed to approved / scheduled / converted (the "Change Order
// Approved" push's edge: by hand in the app or the hourly Simpro check). Residential jobs only.
// One email per CO, ever: gc_config/co_signed_mail_log.sent["<jobId>__<coKey>"] is claimed in a transaction first.
// Settings: gc_config/co_signed_mail (server-only) { mode: off | test | live, testTo }. A MISSING doc is LIVE (Koy,
// 2026-12-17 9:27 PM: "Deploy and turn co emails on too"); mode "test" sends only to testTo with "[TEST → who]".
// Emails come from Simpro's employee list at send time (mwContacts), never saved.
// Pure half: functions/coSignedMail.js (scripts/co-signed-mail-test.js).
// Deploy-functions: onJobUpdate,coSignedMailPreview
const _coMail = require("./coSignedMail.js");
async function runCoSignedMail({ jobId, job, signed, now = new Date() }) {
  const mail = await gcLoadMailConfig();
  const cfgSnap = await db.doc("gc_config/co_signed_mail").get();
  const cfg = _coMail.configOf(cfgSnap.exists ? cfgSnap.data() : null, mail);
  if (cfg.mode === "off") return { ok: true, mode: "off" };
  const logRef = db.doc("gc_config/co_signed_mail_log");
  // Claim each CO first, so two runs of the trigger can never both send it.
  const mine = [];
  await db.runTransaction(async (tx) => {
    const s = await tx.get(logRef);
    const sent = (s.exists && (s.data() || {}).sent) || {};
    const patch = {};
    signed.forEach((x) => { const k = `${jobId}__${x.key}`; if (!sent[k]) { patch[k] = { at: now.toISOString(), mode: cfg.mode, co: x.index + 1 }; mine.push(x); } });
    if (mine.length) tx.set(logRef, { sent: patch }, { merge: true });
  });
  if (!mine.length) return { ok: true, mode: cfg.mode, sent: 0 };
  const contacts = await mwContacts();
  const rcpt = contacts ? _coMail.recipientsFor(job, contacts) : { to: [], people: [], missing: ["Simpro's employee list couldn't be read"] };
  const logoUrl = /^https:\/\//.test(mail.origin || "") ? mail.origin + "/hs-logo-white.png" : "";
  const results = [];
  for (const x of mine) {
    const email = _coMail.renderEmail({ job, co: x.co, index: x.index, jobId, origin: mail.origin, logoUrl, now, rcpt });
    const base = { co: x.index + 1, subject: email.subject, to: rcpt.people.map((p) => p.name), missing: rcpt.missing };
    let ok = false, why = "";
    if (!_coMail.looksSafe(email)) why = "money check refused it";
    else if (!mail.key) why = "gc_config/mail has no key";
    else if (cfg.mode === "live" && !rcpt.to.length) why = "no foreman or lead email";
    else ok = await mwSend(mail, cfg.mode === "live" ? { to: rcpt.to, subject: email.subject, html: email.html, text: email.text }
      : { to: [cfg.testTo], subject: "[TEST → " + (base.to.join(", ") || "nobody found").slice(0, 120) + "] " + email.subject, html: email.html, text: email.text });
    results.push({ ...base, sent: ok, ...(why ? { why } : {}) });
  }
  await logRef.set({ lastRun: { at: now.toISOString(), jobId, mode: cfg.mode, results } }, { merge: true }).catch(() => {});
  functions.logger.info("[coSignedMail]", { jobId, mode: cfg.mode, results });
  return { ok: true, mode: cfg.mode, results };
}
// Admins: what the email for one CO would look like, rendered, without sending or claiming anything.
// data: { jobId, co: number (1-based) }
exports.coSignedMailPreview = functions.https.onCall(async (data) => {
  await requireAdmin(data);
  const jobId = String((data && data.jobId) || "").trim();
  const n = parseInt(data && data.co, 10);
  if (!jobId || !(n >= 1)) throw new functions.https.HttpsError("invalid-argument", "jobId and co (1-based) are needed");
  const snap = await db.doc("jobs/" + jobId).get();
  const job = (snap.exists && (snap.data() || {}).data) || null;
  const co = job && Array.isArray(job.changeOrders) ? job.changeOrders[n - 1] : null;
  if (!co) throw new functions.https.HttpsError("not-found", "no such change order");
  const mail = await gcLoadMailConfig();
  const cfgSnap = await db.doc("gc_config/co_signed_mail").get();
  const cfg = _coMail.configOf(cfgSnap.exists ? cfgSnap.data() : null, mail);
  const contacts = await mwContacts();
  const rcpt = contacts ? _coMail.recipientsFor(job, contacts) : { to: [], people: [], missing: ["Simpro's employee list couldn't be read"] };
  const email = _coMail.renderEmail({ job, co, index: n - 1, jobId, origin: mail.origin, logoUrl: /^https:\/\//.test(mail.origin || "") ? mail.origin + "/hs-logo-white.png" : "", now: new Date(), rcpt });
  return { mode: cfg.mode, to: rcpt.people.map((p) => p.name), missing: rcpt.missing, safe: _coMail.looksSafe(email), subject: email.subject, html: email.html, text: email.text };
});

// ─── Pull from Simpro: bring a whole report up to date (SW v729) ───────────────
// Koy, 2026-12-04: "when i pull a new report on jobs tab i want the whole report brought up to date". Admins only
// (live PIN). Reads the report's job live from Simpro (pcJob, the Job Costs tab's own read, saved to phaseCostsState
// like getJobCostsLive) and from Command Center (jobs/<id>), has Claude rewrite the report from those fresh facts
// (functions/reportRefresh.js), and files it as the next version through reports.js planFile's own checks: a report
// that isn't owners-only gets no dollar figures in its facts and is refused if the rewrite still has a money line.
// The version it replaces is kept in claude_reports/<id>/versions/<n> (server-only). Takes about a minute or two.
const _reportRefresh = require("./reportRefresh.js");
const REPORT_MODEL = "claude-opus-5-5";
async function callClaudeReport({ system, user }) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error("ANTHROPIC_API_KEY not configured");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "anthropic-beta": "server-side-fallback-2026-07-01", "content-type": "application/json" },
    body: JSON.stringify({ model: REPORT_MODEL, max_tokens: 16000, output_config: { effort: "medium" }, fallbacks: "default",
      system, messages: [{ role: "user", content: user }] }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    functions.logger.warn("[refreshReport] API error", { status: r.status, error: data && data.error });
    throw new Error((data && data.error && data.error.message) || `Claude API ${r.status}`);
  }
  if (data.stop_reason === "refusal") throw new Error("Claude declined to rewrite this report.");
  if (data.stop_reason === "max_tokens") throw new Error("The rewrite ran too long. Nothing was changed.");
  return (data.content || []).filter(b => b && b.type === "text").map(b => b.text || "").join("").trim();
}
exports.refreshReport = functions
  .runWith({ timeoutSeconds: 300, memory: "512MB", secrets: ["ANTHROPIC_API_KEY"] })
  .https.onCall(async (data) => {
    const user = await requireMember(data);
    if (gcAdminAccessOf(user) !== "admin") throw new functions.https.HttpsError("permission-denied", "Only admins bring reports up to date.");
    const id = String((data && data.id) || "");
    if (!/^rep_[A-Za-z0-9_-]{6,48}$/.test(id)) throw new functions.https.HttpsError("invalid-argument", "Bad report id.");
    const ref = db.collection("claude_reports").doc(id);
    const s0 = await ref.get();
    const rep = s0.exists ? s0.data() : null;
    if (!rep || rep.archived) return { ok: false, refused: "That report isn't there any more." };
    const js = rep.jobId ? await db.collection("jobs").doc(String(rep.jobId)).get() : null;
    const job = js && js.exists ? ((js.data() || {}).data || null) : null;
    if (!job) return { ok: false, refused: "The report's job isn't in Command Center any more, so it can't be brought up to date." };
    // A report filed while the job was a quote: once Simpro made the job, use its number now.
    const no = String(rep.jobNo || ((_claudeReports.liveNumber(rep, job) || {}).jobNo) || "").replace(/^#/, "");
    if (!/^\d{1,6}$/.test(no)) return { ok: false, refused: "The report has no Simpro job number." };
    const nowIso = new Date().toISOString();
    // Live Simpro job costs (same as getJobCostsLive), saved for the Job Costs tab too.
    const pref = db.collection(PC_STATE).doc(no);
    const ps = await pref.get(); const prev = ps.exists ? ps.data() : null;
    const meta = (prev && prev.meta) || { no };
    let live;
    try { live = await pcJob({ ...meta, no }, prev); }
    catch (e) { functions.logger.warn("[refreshReport] Simpro read failed", { id, no, error: e.message }); return { ok: false, refused: "Couldn't read the job from Simpro just now. Nothing was changed. Try again in a minute." }; }
    await pref.set({ at: nowIso, meta, row: live.row, ccs: live.ccs, cache: live.cache });
    const meta2 = _claudeReports.buildList([[id, rep]], { isAdmin: true, includeArchived: true })[0] || {};
    const factsText = _reportRefresh.facts(job, live, { ownersOnly: !!rep.ownersOnly, nowIso });
    const pr = _reportRefresh.prompts({ ...meta2, content: rep.content, version: rep.version }, factsText, nowIso);
    let plan = null, lastRefusal = "";
    for (let attempt = 0; attempt < 2 && !(plan && plan.doc); attempt++) {
      let text;
      try { text = _reportRefresh.clean(await callClaudeReport(attempt ? { system: pr.system + "\nYour last draft was refused: " + lastRefusal + " Fix that.", user: pr.user } : pr)); }
      catch (e) { functions.logger.warn("[refreshReport] rewrite failed", { id, error: e.message }); return { ok: false, refused: `Couldn't rewrite the report: ${e.message}. Nothing was changed.` }; }
      if (!text) { lastRefusal = "It was empty."; continue; }
      plan = _claudeReports.planFile({ jobId: String(rep.jobId), type: rep.type, title: rep.title, content: text, ownersOnly: !!rep.ownersOnly, forWho: rep.forWho || "", key: id.slice(4) },
        { simproNo: job.simproNo || no, name: job.name, simproQuoteNo: job.simproQuoteNo }, rep, nowIso);
      if (plan.refused) { lastRefusal = plan.refused; plan = null; }
    }
    if (!plan || !plan.doc || plan.id !== id) return { ok: false, refused: `The rewrite didn't pass the report checks (${lastRefusal || "unknown"}). Nothing was changed.` };
    const doc = { ...plan.doc, filedBy: `Pull from Simpro (${String(user.name || "admin").slice(0, 60)})`, refreshedAt: nowIso, refreshedFromVersion: rep.version || 1 };
    let clash = false;
    await db.runTransaction(async (tx) => {
      const cur = await tx.get(ref);
      const c = cur.exists ? cur.data() : null;
      if (!c || (c.version || 1) !== (rep.version || 1) || c.content !== rep.content) { clash = true; return; }
      tx.set(ref.collection("versions").doc(String(rep.version || 1)), { ...c, keptAt: nowIso, keptBecause: "pulled from Simpro" });
      tx.set(ref, { ...doc, shareOff: !!c.shareOff, shareOffAt: c.shareOffAt || "" });
    });
    if (clash) return { ok: false, refused: "Someone else updated this report while it was being rewritten. Nothing was changed; open it again to see the newer one." };
    const fresh = await ref.get();
    functions.logger.info("[refreshReport] updated", { id, no, from: rep.version || 1, to: doc.version, by: user.name || "" });
    return { ok: true, at: nowIso, ..._claudeReports.buildOne(id, fresh.data(), { isAdmin: true }) };
  });

// ─── Automations + Needs you in the Claude tab (SW v633) ──────────────────────
// Koy, 2026-11-12: every automation listed in the dashboard's Claude section, and
// "be able to click on what on see, see all of it. So I can work in one spot";
// a Yes there should "Change it right then". claude_routines / claude_flags are
// server-only (rules: no client access), written only by duetApi's routine.* /
// flag.* actions (functions/duetWrites/claudeWork.js). claudeWork reads both
// (live ADMIN PIN). claudeFlagAnswer is Koy's answer, Koy's own record only: a
// Yes on a flag with a proposal runs each change through duetApi's own handle()
// in-process (_duet.runAsKoy) — the same checks, audit and undo as every Duet
// write, okBy "Koy (dashboard)" — and never a stage, a rough / finish status, an
// email or announcement (claudeWork.js FLAG_ACTIONS). Deploy these three:
//   FUNCTIONS_DISCOVERY_TIMEOUT=120 firebase deploy --only functions:claudeWork,functions:claudeFlagAnswer,functions:duetApi --project homestead-electric
const _claudeWork = require("./duetWrites/claudeWork.js");
const _claudeInventory = require("./claudeInventory.js");
exports.claudeWork = functions.https.onCall(async (data) => {
  const user = await requireAdmin(data);
  if (gcAdminAccessOf(user) !== "admin") throw new functions.https.HttpsError("permission-denied", "The Claude tab is for admins.");
  const [rs, fs] = await Promise.all([
    db.collection("claude_routines").limit(500).get(),
    db.collection("claude_flags").orderBy("updatedAt", "desc").limit(1000).get(),
  ]);
  const work = _claudeWork.buildWork({ routines: rs.docs.map(d => [d.id, d.data()]), flags: fs.docs.map(d => [d.id, d.data()]), viewer: user, nowIso: new Date().toISOString() });
  // SW v689: "Everything Claude runs" (functions/claudeInventory.json); Koy-only rows go to Koy alone.
  return { ...work, inventory: _claudeInventory.inventoryFor(user) };
});
// ─── Sheets in the Claude section (SW v718) ──────────────────────────────────
// Koy, 2026-12-03: "lets just make it so i paste every link i guess and so i can paste nore links in
// the futre without having to update the dashboard and re deploy". His links live in one server-only
// doc, claude_sheets/koy (firestore.rules: no browser access), so no link is in the app or the repo.
// Gate: a live admin PIN, then Koy's own record only. Actions: list, add { text, title }, rename
// { id, title }, remove { id }. Rules in functions/claudeSheets.js (scripts/claude-sheets-test.js).
// Deploy ONLY this one:
//   FUNCTIONS_DISCOVERY_TIMEOUT=120 firebase deploy --only functions:claudeSheets --project homestead-electric
const _claudeSheets = require("./claudeSheets.js");
exports.claudeSheets = functions.https.onCall(async (data) => {
  const user = await requireAdmin(data);
  const ref = db.collection("claude_sheets").doc("koy");
  const act = String((data && data.action) || "list");
  // v727: every admin reads the shared links (Koy's own stay his); only Koy changes the list.
  if (act === "list") {
    if (!_claudeSheets.mayRead(user)) throw new functions.https.HttpsError("permission-denied", "Admins only.");
    const s = await ref.get();
    return { ok: true, mine: _claudeSheets.isKoy(user), items: _claudeSheets.listFor(s.exists ? s.data() : null, user) };
  }
  if (!_claudeSheets.mayUse(user)) throw new functions.https.HttpsError("permission-denied", "Only Koy changes Sheets.");
  if (!["add", "rename", "remove", "only"].includes(act)) throw new functions.https.HttpsError("invalid-argument", "Unknown sheets action.");
  const nowIso = new Date().toISOString();
  const newId = () => "sh_" + require("crypto").randomBytes(6).toString("hex");
  let out = null;
  await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const cur = s.exists ? s.data() : null;
    const p = act === "add" ? _claudeSheets.planAdd(cur, data, nowIso, newId)
      : act === "rename" ? _claudeSheets.planRename(cur, data, nowIso) : act === "only" ? _claudeSheets.planOnly(cur, data, nowIso) : _claudeSheets.planRemove(cur, data);
    if (p.refused) { out = { ok: false, refused: p.refused }; return; }
    tx.set(ref, _claudeSheets.toDoc(p.items, nowIso, user.name));
    out = { ok: true, mine: true, items: _claudeSheets.listOf({ items: p.items }), added: p.added || 0, skipped: p.skipped || 0, bad: p.bad || [] };
  });
  return out;
});
exports.claudeFlagAnswer = functions.runWith({ timeoutSeconds: 120 }).https.onCall(async (data) => {
  const user = await requireAdmin(data);
  if (!user || user.id !== "koy") throw new functions.https.HttpsError("permission-denied", "Only Koy answers these.");
  const id = String((data && data.id) || "");
  if (!_claudeWork.FLAG_ID.test(id)) throw new functions.https.HttpsError("invalid-argument", "Bad flag id.");
  const ref = db.collection("claude_flags").doc(id);
  const nowIso = new Date().toISOString();
  // Claim the flag in one transaction (a double tap can't run the changes twice).
  let plan = null, refused = null;
  await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const p = _claudeWork.planAnswer(data, s.exists ? s.data() : null, nowIso);
    if (p.refused) { refused = p.refused; return; }
    plan = p;
    if (p.run.length) tx.update(ref, { status: "applying", updatedAt: nowIso });
    else tx.update(ref, _claudeWork.finishAnswer(p, [], nowIso));
  });
  if (refused) return { ok: false, refused };
  if (!plan.run.length) return { ok: true, status: plan.status };
  const results = [];
  const tag = Date.parse(nowIso).toString(36);
  for (const p of plan.run) {
    const requestId = `fa_${id.slice(4, 18)}_${tag}_${p.i}`;
    let r;
    try { r = await _duet.runAsKoy({ requestId, action: p.action, args: p.args, email: "" }); }
    catch (e) { functions.logger.error("[claudeFlagAnswer] change failed", { id, action: p.action, error: e && e.message }); r = { status: 500, body: { ok: false, refused: "Couldn't complete that change. Check the job before trying again." } }; }
    const ok = r.status === 200 && r.body && r.body.ok !== false;
    results.push({ i: p.i, action: p.action, ok, requestId, refused: ok ? "" : (r.body && (r.body.refused || r.body.error)) || "refused" });
    if (!ok) break;
  }
  const done = _claudeWork.finishAnswer(plan, results, new Date().toISOString());
  await ref.update(done);
  return { ok: done.status === "applied", status: done.status, applied: done.applied };
});

// ─── Crew POs from the app (SW v523) ──────────────────────────────────────────
// Send on a Material Tracking card creates the PO in Simpro and emails it
// (functions/materialPO/, rules tested by scripts/materialpo-test.js). Mode on
// gc_config/material_po; missing = test (admins only, email only to the test
// inbox). Vault: 03-Roadmap/Crew POs from the App.md. Deploy ONLY this:
//   firebase deploy --only functions:sendMaterialPO
// 2026-10-09: PO email goes through Google Workspace as bids@ (po-mailer service
// account, domain-wide delegation, gmail.send only) — CED's Mimecast held the .cc mail.
// (_poGmail is built above duetApi since ship 8 — duetApi shares it.)
const _materialPO = require("./materialPO/send.js")({
  functions, db, TZ,
  simproReqWithRetry,
  requireMember,
  accessOf: gcAdminAccessOf,
  loadMailConfig: gcLoadMailConfig,
  gmailSend: _poGmail.send,
});
exports.poMailerTest = _poGmail.test;
exports.sendMaterialPO = _materialPO.sendMaterialPO;
// v524: one order from the bid → one PO per cost center, one email (deploy with sendMaterialPO).
exports.sendMaterialOrder = _materialPO.sendMaterialOrder;
// v570: the PO form PDF also lands on the Simpro PO (inside the two sends above), the
// card's PO form button opens it (getPoForm), and admins backfill older POs once
// (backfillPoForms, console: __HE_PO_FORMS_BACKFILL). Deploy with the sends:
//   firebase deploy --only functions:sendMaterialPO,functions:sendMaterialOrder,functions:getPoForm,functions:backfillPoForms
exports.getPoForm = _materialPO.getPoForm;
exports.backfillPoForms = _materialPO.backfillPoForms;
// v548: receipt photo on a Home Depot / ACE / Amazon card → that PO's Attachments in
// Simpro (functions/materialPO/receipt.js). Deploy ONLY this:
//   firebase deploy --only functions:attachStoreReceipt
const _receipt = require("./materialPO/receipt.js")({
  functions, db, TZ, simproReqWithRetry, requireMember, accessOf: gcAdminAccessOf,
});
exports.attachStoreReceipt = _receipt.attachStoreReceipt;

// POs made in Simpro show up on Material Tracking by themselves
// (functions/materialPO/simproPull.js, tested by scripts/simpro-pull-sim.js).
// Mode on settings/simproPoSync: dry (default) | live | off. Deploy ONLY these:
//   firebase deploy --only functions:scheduledSimproPOSync,functions:syncSimproPOsForJob
const _simproPull = require("./materialPO/simproPull.js")({ functions, db, simproReqWithRetry, requireAppKey,
  getSheets: () => google.sheets({ version: "v4", auth: new google.auth.GoogleAuth({ scopes: ["https://www.googleapis.com/auth/spreadsheets"] }) }) });
exports.scheduledSimproPOSync = _simproPull.scheduledSimproPOSync;
exports.syncSimproPOsForJob = _simproPull.syncSimproPOsForJob;

// ─────────────────────────────────────────────────────────────
// SCOREBOARD — nightly Simpro pull for the in-app Scoreboard tab (2026-10-16)
// Writes ONE slim cache doc, settings/scoreboardCompleted:
//   { generated_at, since, done:[…], prog:[…], counts }
// done = every Simpro job in a DONE stage (Complete / Invoiced / Archived) completed in the
// last 12 months; prog = every job in Progress stage. Percent / ratio inputs only — the tab never
// renders a dollar figure. The rules (who gets credit, what is scored) live in the page's own
// shape.js so the standalone doc and the tab can never disagree. Read-only against Simpro.
// ─────────────────────────────────────────────────────────────
const SCOREBOARD_DOC = "scoreboardCompleted";
function scoreboardNum(v) { return (typeof v === "number" && Number.isFinite(v)) ? v : (v == null || v === "" ? null : Number(v)); }
function scoreboardSlim(j, stage) {
  const t = j.Totals || {}, rc = t.ResourcesCost || {};
  const r0 = (v) => { const n = scoreboardNum(v); return n == null ? null : Math.round(n); };
  const r1 = (v) => { const n = scoreboardNum(v); return n == null ? null : Math.round(n * 10) / 10; };
  const techs = Array.isArray(j.Technicians) ? j.Technicians.map(x => x && x.Name).filter(Boolean) : [];
  const bg = (j.CustomFields || []).find(c => c && c.CustomField && /business group/i.test(c.CustomField.Name || ""));
  let division = bg && bg.Value ? String(bg.Value).toLowerCase().replace(/\s+/g, "") : "";
  if (division === "multi-family") division = "multifamily";
  return {
    id: j.ID, name: j.Name || "", stage, status: String((j.Status && j.Status.Name) || "").replace(/^Job\s*-\s*/i, "").trim(),
    completed: j.CompletedDate || null, issued: j.DateIssued || null, division, type: j.Type || null,
    tech: techs.length ? techs.join(" / ") : "UNASSIGNED",
    contract: r0(j.Total && j.Total.ExTax), inv_pct: r1(t.InvoicePercentage),
    nm_act: r1(t.NettMargin && t.NettMargin.Actual), nm_est: r1(t.NettMargin && t.NettMargin.Estimate),
    gm_act: r1(t.GrossMargin && t.GrossMargin.Actual), npl_act: r0(t.NettProfitLoss && t.NettProfitLoss.Actual),
    hrs_act: r1(rc.LaborHours && rc.LaborHours.Actual), hrs_est: r1(rc.LaborHours && rc.LaborHours.Estimate),
    mat_act: r0(t.MaterialsCost && t.MaterialsCost.Actual), mat_est: r0(t.MaterialsCost && t.MaterialsCost.Estimate),
    lab_act: r0(rc.Labor && rc.Labor.Actual), lab_est: r0(rc.Labor && rc.Labor.Estimate),
  };
}
async function scoreboardList(stage) {
  const out = [];
  for (let page = 1; page <= 60; page++) {
    const r = await simproReqWithRetry("GET", `/jobs/?Stage=${stage}&columns=ID,Name,Stage,Status,DateIssued,CompletedDate&pageSize=250&page=${page}`);
    if (!r.ok || !Array.isArray(r.data)) { functions.logger.warn("[scoreboard] list failed", { stage, page, status: r.status }); break; }
    out.push(...r.data);
    if (r.data.length < 250) break;
  }
  return out;
}
async function scoreboardFetchAll(ids, stageOf, concurrency) {
  const rows = []; let i = 0, failed = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (i < ids.length) {
      const id = ids[i++];
      const r = await simproReqWithRetry("GET", `/jobs/${id}`);
      if (r.ok && r.data && r.data.ID != null) rows.push(scoreboardSlim(r.data, stageOf(id)));
      else { failed++; functions.logger.warn("[scoreboard] job failed", { id, status: r.status }); }
    }
  }));
  return { rows, failed };
}
async function runScoreboardPull({ reason = "nightly" } = {}) {
  const startedAt = Date.now();
  const sinceD = new Date(); sinceD.setFullYear(sinceD.getFullYear() - 1);
  const since = sinceD.toISOString().slice(0, 10);
  const stageOfId = {};
  const doneIds = [];
  for (const st of ["Complete", "Invoiced", "Archived"]) {
    const list = await scoreboardList(st);
    list.forEach(j => { if (j && j.ID != null && (j.CompletedDate || "") >= since) { doneIds.push(j.ID); stageOfId[j.ID] = st; } });
  }
  const progList = await scoreboardList("Progress");
  const progIds = progList.map(j => j && j.ID).filter(id => id != null);
  progIds.forEach(id => { stageOfId[id] = "Progress"; });
  const done = await scoreboardFetchAll(doneIds, id => stageOfId[id], 6);
  const prog = await scoreboardFetchAll(progIds, id => stageOfId[id], 6);
  // Refuse to overwrite a good cache with a half-empty one (Simpro hiccup, rate limiting).
  if (doneIds.length && done.rows.length < doneIds.length * 0.9) {
    throw new Error(`[scoreboard] only ${done.rows.length} of ${doneIds.length} done jobs came back — keeping the previous cache`);
  }
  done.rows.sort((a, b) => String(b.completed || "").localeCompare(String(a.completed || "")));
  const payload = {
    generated_at: new Date().toISOString(), since, reason,
    done: done.rows, prog: prog.rows,
    counts: { done: done.rows.length, prog: prog.rows.length, doneFailed: done.failed, progFailed: prog.failed, listedDone: doneIds.length, listedProg: progIds.length },
    seconds: Math.round((Date.now() - startedAt) / 1000),
  };
  const bytes = Buffer.byteLength(JSON.stringify(payload));
  if (bytes > 950000) throw new Error(`[scoreboard] cache would be ${bytes} bytes — over the document limit, not written`);
  await db.collection("settings").doc(SCOREBOARD_DOC).set(payload);
  functions.logger.info("[scoreboard] cache written", { ...payload.counts, bytes, seconds: payload.seconds, reason });
  return { ok: true, ...payload.counts, bytes, seconds: payload.seconds, generated_at: payload.generated_at };
}
// 5:20 AM Mountain, every day — after Simpro's own overnight posting, before anyone opens the tab.
exports.scoreboardNightly = functions
  .runWith({ timeoutSeconds: 540, memory: "1GB" })
  .pubsub.schedule("20 5 * * *").timeZone(TZ)
  .onRun(async () => { try { return await stampAutoRun("feedScoreboard", () => runScoreboardPull({ reason: "nightly" })); } catch (e) { functions.logger.error("[scoreboard] nightly failed", { error: e.message }); return null; } });
// Admin "Pull from Simpro now" button on the Scoreboard tab (same app-key guard as every other callable).
exports.sendTestScoreboardPull = functions
  .runWith({ timeoutSeconds: 540, memory: "1GB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    try { return await runScoreboardPull({ reason: "manual" }); }
    catch (e) { functions.logger.error("[scoreboard] manual pull failed", { error: e.message }); return { ok: false, error: e.message }; }
  });

// ─────────────────────────────────────────────────────────────
// GOALS — nightly Simpro pull for the Dashboard › Goals tab (SW v562, 2026-10-23)
// Josh's Builder Scorecard rule, adopted by Koy as the Goals tab's Simpro truth:
// every customer invoice dated this calendar year → its jobs → each job's Totals.
// Writes ONE slim doc, settings/goalsSimpro:
//   { generated_at, year, reason, jobs:[slim], measures, invoices, counts, seconds }
// Read-only against Simpro (about 250 calls). The math lives in functions/goalsPull.js
// (tested by scripts/goals-pull-test.js); the dashboard repeats it on the slim rows.
// ─────────────────────────────────────────────────────────────
const _goals = require("./goalsPull");
const GOALS_DOC = "goalsSimpro";
// The same CSV the Goals tab fetches (src/App.js OD_GOALS_SHEET) — keep the two in step.
const GOALS_SHEET_CSV = "https://docs.google.com/spreadsheets/d/1p4ZPUck4VM4GxffWx_zkHZCis0ZR3PWqHtDHRrYY-l4/gviz/tq?tqx=out:csv&headers=0&sheet=Goals";
async function goalsListInvoices(year) {
  const cols = "ID,DateIssued,IsPaid,DatePaid,DueDate,Total,Jobs,Customer,IsCredit";
  const out = [];
  for (let page = 1; page <= 40; page++) {
    const r = await simproReqWithRetry("GET", `/customerInvoices/?pageSize=250&page=${page}&columns=${cols}&DateIssued=between(${year}-01-01,${year}-12-31)`);
    if (!r.ok || !Array.isArray(r.data)) throw new Error(`[goals] invoice list failed on page ${page} (${r.status})`);
    out.push(...r.data);
    if (r.data.length < 250) break;
  }
  // The filter is server-side, but keep the year check: a Simpro that ignores it must not count last year.
  return out.filter(i => i && String(i.DateIssued || "").startsWith(`${year}-`));
}
async function goalsFetchJobs(ids, concurrency) {
  const rows = []; let i = 0, failed = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (i < ids.length) {
      const id = ids[i++];
      const r = await simproReqWithRetry("GET", `/jobs/${id}`);
      if (r.ok && r.data && r.data.ID != null) rows.push(_goals.slimJob(r.data));
      else { failed++; functions.logger.warn("[goals] job failed", { id, status: r.status }); }
    }
  }));
  return { rows, failed };
}
async function runGoalsPull({ reason = "nightly" } = {}) {
  const startedAt = Date.now();
  const now = new Date();
  const todayYmd = new Date(now.toLocaleString("en-US", { timeZone: TZ })).toISOString().slice(0, 10);
  const year = Number(todayYmd.slice(0, 4));
  const invoices = await goalsListInvoices(year);
  const ids = _goals.distinctJobIds(invoices);
  const jobs = await goalsFetchJobs(ids, 6);
  // Refuse to overwrite a good doc with a half-empty one (Simpro hiccup, rate limiting).
  if (ids.length && jobs.rows.length < ids.length * 0.9) {
    throw new Error(`[goals] only ${jobs.rows.length} of ${ids.length} jobs came back — keeping the previous doc`);
  }
  const divOf = {}; jobs.rows.forEach(j => { divOf[j.id] = j.division || ""; });
  const payload = {
    generated_at: now.toISOString(), year, reason,
    jobs: jobs.rows,
    measures: _goals.measures(jobs.rows),
    invoices: _goals.invoiceStats(invoices, todayYmd, (id) => divOf[id] || ""),
    counts: { invoices: invoices.length, jobs: jobs.rows.length, jobsFailed: jobs.failed, listedJobs: ids.length, counted: jobs.rows.filter(j => j.counts).length },
    seconds: Math.round((Date.now() - startedAt) / 1000),
  };
  // Phase 2 (SW v583): warranty hours, CO hours in their own cost center, Home Depot / ACE runs,
  // hours tracked weekly — one extra key, `phase2`, so Phase 1 above stays byte-identical. It
  // never fails the run: a thrown Phase 2 carries the previous doc's phase2 forward (marked) or
  // leaves the key off, and the Phase 1 numbers still land.
  try {
    const getJson = async (path) => { const r = await simproReqWithRetry("GET", path); if (!r.ok) { functions.logger.warn("[goals] phase2 simpro miss", { path, status: r.status }); return null; } return r.data; };
    const [usersSnap, poSnap] = await Promise.all([db.collection("settings").doc("users").get(), db.collection("material_po_log").where("kind", "==", "number").get()]);
    const users = (usersSnap.exists && Array.isArray((usersSnap.data() || {}).list)) ? usersSnap.data().list : [];
    const appLog = poSnap.docs.map(d => { const x = d.data() || {}; return { kind: x.kind, supplierName: x.supplierName, at: x.doneAt || x.createdAt || x.startedAt || "" }; });
    payload.phase2 = await _goals.pullPhase2({ get: getJson, year, todayYmd, slim: jobs.rows, users, appLog, concurrency: 4, log: (m, o) => functions.logger.info(`[goals] ${m}`, o) });
    payload.phase2.seconds = Math.round((Date.now() - startedAt) / 1000) - payload.seconds;
    payload.seconds = Math.round((Date.now() - startedAt) / 1000);
  } catch (e) {
    functions.logger.error("[goals] phase2 failed", { error: e.message });
    try { const prev = await db.collection("settings").doc(GOALS_DOC).get(); const p2 = prev.exists && (prev.data() || {}).phase2; if (p2) payload.phase2 = { ...p2, carried: true, carriedReason: e.message, carriedAt: now.toISOString() }; } catch (_) { /* no previous doc */ }
  }
  // SW v630: when was the Team Goals sheet last edited? Fingerprint the same public CSV the Goals tab
  // reads and keep the day it last changed (functions/goalsPull.js sheetStamp). Never fails the run:
  // an unreadable sheet carries the previous stamp forward with an error note.
  try {
    let prevSheet = null;
    try { const prev = await db.collection("settings").doc(GOALS_DOC).get(); prevSheet = (prev.exists && (prev.data() || {}).sheet) || null; } catch (_) { /* no previous doc */ }
    let text = null;
    try { const res = await fetch(GOALS_SHEET_CSV, { redirect: "follow", signal: AbortSignal.timeout(20000) }); text = res.ok ? await res.text() : null; if (!res.ok) functions.logger.warn("[goals] sheet read miss", { status: res.status }); }
    catch (e) { functions.logger.warn("[goals] sheet read failed", { error: e.message }); }
    const stamp = _goals.sheetStamp({ text, prev: prevSheet, nowIso: now.toISOString() });
    if (stamp) payload.sheet = stamp;
  } catch (e) { functions.logger.warn("[goals] sheet stamp failed", { error: e.message }); }
  const bytes = Buffer.byteLength(JSON.stringify(payload));
  if (bytes > 900000) throw new Error(`[goals] doc would be ${bytes} bytes — over the document limit, not written`);
  // v626 ship 2: the doc counts jobs invoiced THIS year, so the first pull of a new year would overwrite
  // last year's final numbers. Keep them once as settings/goalsSimpro_<year> first. If that copy can't be
  // written the pull stops here and the old doc stays (never lose the year to save a night).
  {
    const prevSnap = await db.collection("settings").doc(GOALS_DOC).get();
    const keep = _dashHistory.goalsYearEndCopy(prevSnap.exists ? prevSnap.data() : null, year, GOALS_DOC);
    if (keep) {
      await db.collection("settings").doc(keep.id).create(keep.doc).catch(e => { if (!(e && (e.code === 6 || /already exists/i.test(String(e.message))))) throw e; });
      functions.logger.info("[goals] kept last year's final doc", { id: keep.id });
    }
  }
  await db.collection("settings").doc(GOALS_DOC).set(payload);
  const p2 = payload.phase2 || {};
  functions.logger.info("[goals] doc written", { ...payload.counts, bytes, seconds: payload.seconds, reason, marginPct: payload.measures.marginPct, hoursPct: payload.measures.hoursPct,
    phase2: payload.phase2 ? { warrantyPct: p2.hours && p2.hours.warranty.sharePct, coHours: p2.hours && p2.hours.co.hours, storeRuns: p2.storeRuns && p2.storeRuns.total, weeksAll: p2.weekly && p2.weekly.weeksAll, errors: p2.errors, carried: !!p2.carried } : null });
  return { ok: true, ...payload.counts, marginPct: payload.measures.marginPct, hoursPct: payload.measures.hoursPct, bytes, seconds: payload.seconds, generated_at: payload.generated_at,
    phase2: payload.phase2 ? { warrantyPct: p2.hours && p2.hours.warranty.sharePct, coHours: p2.hours && p2.hours.co.hours, storeRuns: p2.storeRuns && p2.storeRuns.total, weeksAll: p2.weekly && p2.weekly.weeksAll, errors: p2.errors || [], carried: !!p2.carried } : null };
}
// 5:40 AM Mountain, every day — after scoreboardNightly (5:20), before anyone opens the tab.
exports.goalsNightly = functions
  .runWith({ timeoutSeconds: 540, memory: "1GB" })
  .pubsub.schedule("40 5 * * *").timeZone(TZ)
  .onRun(async () => { try { return await stampAutoRun("feedGoals", () => runGoalsPull({ reason: "nightly" })); } catch (e) { functions.logger.error("[goals] nightly failed", { error: e.message }); return null; } });
// "Pull from Simpro now" on the Goals tab (admins; same app-key guard as every other callable).
exports.sendTestGoalsPull = functions
  .runWith({ timeoutSeconds: 540, memory: "1GB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    try { return await runGoalsPull({ reason: "manual" }); }
    catch (e) { functions.logger.error("[goals] manual pull failed", { error: e.message }); return { ok: false, error: e.message }; }
  });

// ─────────────────────────────────────────────────────────────
// JOB COSTS — nightly rough / finish split for Dashboard › Job Costs (SW v564, 2026-10-23)
// Every Simpro job in progress or complete, plus the invoiced jobs still on the Job Board, plus (v566)
// every job the Goals tab counts under Josh's rule (settings/goalsSimpro, invoiced this year),
// split item by item into rough / finish / untagged across every cost center (base bid and
// change orders). Math in functions/phaseCosts.js (scripts/phasecosts-test.js).
// Writes settings/phaseCosts (one row per job) and settings/phaseCostsCc0..N (each job's cost
// centers, sharded under the doc limit; the tab reads one when a job is opened). Each job's
// last pull is kept in phaseCostsState/{simproNo} — server-only (the rules' catch-all closes it
// to the app) — so a run re-reads a cost center's items only when its estimate changed,
// invoiced jobs are re-read weekly, and a run that hits its time budget leaves the rest for
// the next run (2:15, 3:15 and 4:15 AM; the first full pull is ~20 min of reads, later runs a
// minute or two). Read-only against Simpro; no job write.
// ─────────────────────────────────────────────────────────────
const _pc = require("./phaseCosts");
const PC_DOC = "phaseCosts", PC_CC_DOC = "phaseCostsCc", PC_STATE = "phaseCostsState", PC_HRS_DOC = "phaseHours";
// tech = Simpro's technicians, as the Goals tab names them (Josh's rule credits the first one; v566).
const pcTechOf = (x) => { const t = Array.isArray(x && x.Technicians) ? x.Technicians.map(y => y && y.Name).filter(Boolean) : []; return t.length ? t.join(" / ") : "UNASSIGNED"; };
const pcMetaOf = (x) => ({ no: String(x.ID), name: x.Name || "", site: (x.Site && x.Site.Name) || "", stage: x.Stage || "", status: (x.Status && x.Status.Name) || "", tech: pcTechOf(x) });
const pcJob = (meta, prevState) => _pc.pullJob(meta, prevState, simproReqWithRetry);
async function runPhaseCosts({ reason = "nightly", budgetMs = 420000 } = {}) {
  const startedAt = Date.now();
  const now = new Date();
  // 1. Which jobs: Simpro's in-progress and complete jobs, plus invoiced jobs still on the Job Board.
  const metas = new Map();
  for (const st of ["Progress", "Complete"]) {
    for (let page = 1; page <= 10; page++) {
      const r = await simproReqWithRetry("GET", `/jobs/?Stage=${st}&pageSize=250&page=${page}&columns=ID,Name,Stage,Status,Site,Technicians`);
      if (!r.ok || !Array.isArray(r.data)) throw new Error(`[phaseCosts] ${st} job list failed on page ${page} (${r.status})`);
      r.data.forEach(x => { if (x && x.ID != null) metas.set(String(x.ID), pcMetaOf(x)); });
      if (r.data.length < 250) break;
    }
  }
  const snap = await db.collection("jobs").select("data.simproNo", "data.type", "data.archived", "data.deleted").get();
  const board = new Set();
  snap.docs.forEach(d => { const j = (d.data() || {}).data || {}; const sn = String(j.simproNo || "").trim(); if (sn && !j.deleted && !j.archived && j.type !== "quote") board.add(sn); });
  const stateSnap = await db.collection(PC_STATE).get();
  const state = {}; stateSnap.docs.forEach(d => { state[d.id] = d.data(); });
  // v566 (Koy: "use joshs logic … his numbers … should be the truth"): every job the Goals tab counts —
  // settings/goalsSimpro, jobs with a customer invoice dated this year — is pulled too, whatever its stage.
  const goals = ((await db.collection("settings").doc(GOALS_DOC).get()).data() || {});
  const goalsIds = new Set((Array.isArray(goals.jobs) ? goals.jobs : []).map(j => j && j.id != null ? String(j.id) : "").filter(Boolean));
  for (const sn of new Set([...board, ...goalsIds])) {
    if (metas.has(sn)) continue;
    const st = state[sn];
    if (st && st.meta && st.meta.stage === "Invoiced" && st.meta.tech !== undefined) { metas.set(sn, st.meta); continue; }   // invoiced stays invoiced
    const r = await simproReqWithRetry("GET", `/jobs/?ID=${encodeURIComponent(sn)}&pageSize=1&columns=ID,Name,Stage,Status,Site,Technicians`);
    const x = r.ok && Array.isArray(r.data) ? r.data[0] : null;
    if (x && (x.Stage === "Invoiced" || goalsIds.has(sn))) metas.set(sn, pcMetaOf(x));
  }
  // 2. Pull: never-pulled jobs first, then the rest; invoiced jobs only once a week. Stop at the budget.
  const WEEK = 7 * 86400000;
  const all = [...metas.values()];
  const todo = all.filter(m => !(m.stage === "Invoiced" && state[m.no] && state[m.no].at && (now - new Date(state[m.no].at)) < WEEK))
    .sort((a, b) => (state[a.no] ? 1 : 0) - (state[b.no] ? 1 : 0));
  let i = 0, refreshed = 0, failed = 0, itemReads = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (i < todo.length) {
      if (Date.now() - startedAt > budgetMs) return;
      const m = todo[i++];
      try {
        const r = await pcJob(m, state[m.no]);
        const docData = { at: now.toISOString(), meta: m, row: r.row, ccs: r.ccs, cache: r.cache };
        await db.collection(PC_STATE).doc(m.no).set(docData);
        state[m.no] = docData; refreshed++; itemReads += r.itemReads;
      } catch (e) { failed++; functions.logger.warn("[phaseCosts] job failed", { no: m.no, error: e.message }); }
    }
  }));
  // 3. Assemble: today's Simpro name / stage over the last pull's numbers.
  const rows = [], ccsByNo = {};
  all.forEach(m => {
    const st = state[m.no]; if (!st || !st.row) return;
    const row = { ...st.row, name: m.name, site: m.site, stage: m.stage, status: m.stage === "Invoiced" ? "Invoiced" : String(m.status || "").replace(/^Job\s*-\s*/i, "").trim(), tech: m.tech || "UNASSIGNED", pulledAt: st.at };
    if (!_pc.hasEstimate(row)) return;
    rows.push(row); ccsByNo[m.no] = st.ccs || [];
  });
  const { shards, where } = _pc.shardCcs(ccsByNo);
  for (let k = 0; k < shards.length; k++) await db.collection("settings").doc(PC_CC_DOC + k).set({ generated_at: now.toISOString(), jobs: shards[k] });
  const payload = {
    generated_at: now.toISOString(), reason, rows, ccShard: where, shardCount: shards.length,
    counts: { jobs: rows.length, listed: all.length, refreshed, failed, pending: Math.max(0, todo.length - refreshed - failed), itemReads },
    seconds: Math.round((Date.now() - startedAt) / 1000),
  };
  const bytes = Buffer.byteLength(JSON.stringify(payload));
  if (bytes > 900000) throw new Error(`[phaseCosts] doc would be ${bytes} bytes — over the document limit, not written`);
  await db.collection("settings").doc(PC_DOC).set(payload);
  // Hours only (no dollars) for the field app's Rough / Finish badges — crew phones read this one, never phaseCosts.
  await db.collection("settings").doc(PC_HRS_DOC).set({ generated_at: payload.generated_at, jobs: _pc.hoursDoc(rows) });
  functions.logger.info("[phaseCosts] written", { ...payload.counts, bytes, shards: shards.length, seconds: payload.seconds, reason });
  return { ok: true, ...payload.counts, shards: shards.length, bytes, seconds: payload.seconds, generated_at: payload.generated_at };
}
// 2:15, 3:15 and 4:15 AM Mountain — a later run finishes anything an earlier one left at its time budget.
exports.phaseCostsNightly = functions
  .runWith({ timeoutSeconds: 540, memory: "1GB" })
  .pubsub.schedule("15 2,3,4 * * *").timeZone(TZ)
  .onRun(async () => { try { return await stampAutoRun("feedPhaseCosts", () => runPhaseCosts({ reason: "nightly" })); } catch (e) { functions.logger.error("[phaseCosts] nightly failed", { error: e.message }); return null; } });
// v577: live rough / finish hours for ONE job (the field app's Rough / Finish badges). Reads the job's
// cost-center totals now (sections + one list per section) and reuses each cost center's saved split from
// the nightly pull; items are re-read only for a cost center whose estimate changed since. Hours only.
exports.getPhaseHours = functions
  .runWith({ timeoutSeconds: 120 })
  .https.onCall(async (data) => {
    requireAppKey(data);
    const no = String((data && data.simproJobNo) || "").trim();
    if (!/^\d+$/.test(no)) throw new functions.https.HttpsError("invalid-argument", "simproJobNo required");
    const ref = db.collection(PC_STATE).doc(no);
    const snap = await ref.get(); const prev = snap.exists ? snap.data() : null;
    const r = await pcJob({ ...((prev && prev.meta) || {}), no }, prev);
    // Item reads mean an estimate changed: keep the new split so the next open and tonight's pull skip them.
    if (r.itemReads) await ref.set({ at: new Date().toISOString(), meta: (prev && prev.meta) || { no }, row: r.row, ccs: r.ccs, cache: r.cache });
    // v683: ccIds = the job's cost centers as Simpro has them now ("section-costCenter" ids, no figures), so the
    // app can tell when its saved Bid Items copy is missing a new or moved section and re-read it.
    return { ok: true, at: new Date().toISOString(), itemReads: r.itemReads, ccIds: r.ids || [], ...(_pc.hoursDoc([r.row])[no] || {}) };
  });
// v683 (Koy, 1224 Jimenez: "Why is the Dimmers cost center not showing up … It got moved into it in Simpro but it's
// still not showing"): Job Costs showed last night's pull, so a section added in Simpro today stayed hidden until 2:15 AM.
// Opening a job on the tab now reads that one job live (same reads as getPhaseHours: sections + one list per section,
// items only for a cost center that is new or whose estimate changed) and saves the split back, so tonight's pull
// reuses it. Admins / managers only (live PIN): it returns the tab's dollar figures. Read-only against Simpro.
exports.getJobCostsLive = functions
  .runWith({ timeoutSeconds: 120 })
  .https.onCall(async (data) => {
    await requireAdmin(data);
    const no = String((data && data.simproJobNo) || "").trim();
    if (!/^\d+$/.test(no)) throw new functions.https.HttpsError("invalid-argument", "simproJobNo required");
    const ref = db.collection(PC_STATE).doc(no);
    const snap = await ref.get(); const prev = snap.exists ? snap.data() : null;
    const meta = (prev && prev.meta) || { no };
    const r = await pcJob({ ...meta, no }, prev);
    const at = new Date().toISOString();
    await ref.set({ at, meta, row: r.row, ccs: r.ccs, cache: r.cache });
    return { ok: true, at, row: r.row, ccs: r.ccs, itemReads: r.itemReads };
  });
// "Pull from Simpro now" on the Job Costs tab (admins; same app-key guard as every other callable).
exports.sendTestPhaseCosts = functions
  .runWith({ timeoutSeconds: 540, memory: "1GB" })
  .https.onCall(async (data) => {
    requireAppKey(data);
    try { return await runPhaseCosts({ reason: "manual" }); }
    catch (e) { functions.logger.error("[phaseCosts] manual pull failed", { error: e.message }); return { ok: false, error: e.message }; }
  });


// ─────────────────────────────────────────────────────────────
// DASHBOARD HISTORY + FEED HEALTH — 6:45 AM Mountain, every day (v626 ship 2, audit 2026-11-11)
// After the four Simpro feeds have run (phaseCosts 2:15–4:15, scoreboard 5:20, goals 5:40,
// simproTotals 6:15 weekdays): one small create-only row in dash_history/{YYYY-MM-DD} (so a
// number has a yesterday), and settings/dashFeeds (each feed's last good data time, and whether
// it is on schedule or its last run failed). Reads four settings docs with a field mask (never
// the big job / row arrays) and settings/autoDocRuns. No Simpro call, no job read or write.
// Rules: dash_history has no client rule, so the catch-all denies browsers; server only for now.
// ─────────────────────────────────────────────────────────────
const _dashHistory = require("./dashHistory.js");
async function runDashHistory({ now = new Date() } = {}) {
  const S = db.collection("settings");
  const mask = ["generated_at", "year", "counts", "measures", "phase2.hours.warranty.sharePct", "phase2.hours.co.hours", "phase2.storeRuns.total", "phase2.weekly.weeksAll", "at", "byNo",
    "feedPhaseCosts", "feedScoreboard", "feedGoals", "feedSimproTotals"];
  const [g, c, sb, t, r] = await db.getAll(S.doc(GOALS_DOC), S.doc(PC_DOC), S.doc(SCOREBOARD_DOC), S.doc("simproTotals"), S.doc("autoDocRuns"), { fieldMask: mask });
  const D = (snap) => (snap.exists ? (snap.data() || {}) : null);
  const goals = D(g), costs = D(c), scoreboard = D(sb), totals = D(t), runs = D(r) || {};
  const feeds = _dashHistory.feedHealth({ at: { goals: goals && goals.generated_at, costs: costs && costs.generated_at, scoreboard: scoreboard && scoreboard.generated_at, totals: totals && totals.at }, runs, now });
  const row = _dashHistory.snapshotRow({ goals, costs, scoreboard, totals, feeds, now });
  let created = true;
  await db.collection("dash_history").doc(row.date).create(row).catch(e => { if (e && (e.code === 6 || /already exists/i.test(String(e.message)))) created = false; else throw e; });
  await S.doc("dashFeeds").set({ at: now.toISOString(), feeds });
  const bad = Object.entries(feeds).filter(([, f]) => !f.ok).map(([k]) => k);
  functions.logger[bad.length ? "warn" : "info"]("[dashHistory] written", { date: row.date, created, feedsNotOk: bad });
  return { ok: true, date: row.date, created, feedsNotOk: bad };
}
exports.dashHistoryNightly = functions
  .runWith({ timeoutSeconds: 120, memory: "512MB" })
  .pubsub.schedule("45 6 * * *").timeZone(TZ)
  .onRun(async () => { try { return await stampAutoRun("feedDashHistory", () => runDashHistory()); } catch (e) { functions.logger.error("[dashHistory] failed", { error: e.message }); return null; } });

// ─────────────────────────────────────────────────────────────
// SCHEDULED — every day 4:45am Mountain Time (2026-11-11)
// App → Simpro job status sync (functions/stageSync.js). Josh, 2026-11-11:
// seven stages with the same names in the app and Simpro; "the foreman sets
// them in the app, a nightly sync copies them to Simpro."
//
// Reads every job (field mask) and Simpro's open jobs (Pending + Progress),
// works out the Simpro status each full residential job should carry, and
// sets it where it differs. settings/simproStageSync.mode:
//   missing / "dry" = plan only, nothing written to Simpro (the default)
//   "live"          = write the status changes to Simpro
//   "off"           = do nothing
// Every run writes its plan and results to the same doc (lastRunAt, counts,
// rows, simproOnly). It NEVER writes a job in the app. Simpro only accepts a move
// UP its status order from the API, so: a job parked on a status Simpro ranks
// above the stages (Material Deposit Paid, Matterport) is tried and reported as
// blocked until someone moves it by hand once; no Simpro setup is changed. Left
// alone in Simpro: a job Simpro shows further along than the app (a person decides),
// money statuses (Ready to Invoice, Receipts Reviewed), hold statuses (Waiting
// on GC / Material, Change Order Pending), jobs on hold in the app, quick jobs,
// temp peds, commercial jobs, and jobs that share a Simpro #.
// Runs before scoreboardNightly (5:20) and dailySimproTotals (6:15), so the
// morning numbers read the status this set.
// ─────────────────────────────────────────────────────────────
const stageSync = require("./stageSync.js");

// Every Simpro job that is Pending or Progress, keyed by job number. Throws when
// a page fails: a short list would make open jobs look closed.
async function _simproOpenJobs() {
  const out = {};
  for (const stage of stageSync.OPEN_SIMPRO_STAGES) {
    for (let page = 1; ; page++) {
      if (page > 20) throw new Error(`Simpro ${stage} job list is longer than 20 pages`);
      const rows = await _simproGetJson(`/jobs/?Stage=${stage}&columns=ID,Name,Stage,Status&pageSize=250&page=${page}`);
      if (!Array.isArray(rows)) throw new Error(`Simpro ${stage} job list failed on page ${page}`);
      rows.forEach(r => { if (r && r.ID != null) out[String(r.ID)] = r; });
      if (rows.length < 250) break;
    }
  }
  return out;
}

// Set one Simpro job's status. Never throws: { ok } | { ok:false, blocked } | { ok:false, error }.
// blocked = Simpro refused a move down its status order (see stageSync.js).
async function _simproSetJobStatus(sn, statusId) {
  for (let a = 0; a < 3; a++) {
    let resp;
    try {
      resp = await fetch(`${SIMPRO_BASE}/jobs/${encodeURIComponent(sn)}`, {
        method: "PATCH", headers: { Authorization: `Bearer ${SIMPRO_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ Status: statusId }), signal: AbortSignal.timeout(20000) });
    } catch (e) { return { ok: false, error: String((e && e.message) || e).slice(0, 120) }; }
    if (resp.status === 429) { await new Promise(r => setTimeout(r, 1500 * (a + 1))); continue; }
    if (resp.ok) return { ok: true };
    const text = await resp.text().catch(() => "");
    if (stageSync.isPriorityBlock(resp.status, text)) return { ok: false, blocked: true };
    return { ok: false, error: `Simpro ${resp.status}: ${text.slice(0, 100)}` };
  }
  return { ok: false, error: "Simpro rate limit" };
}

async function _runSimproStageSync(trigger) {
  const cfgRef = db.doc("settings/simproStageSync");
  const cfg = await cfgRef.get();
  const wanted = cfg.exists ? String((cfg.data() || {}).mode || "") : "";
  let mode = "dry";                                   // anything but exactly "live" / "off" plans only
  if (wanted === "live" || wanted === "off") mode = wanted;
  const at = new Date().toISOString();
  if (mode === "off") {
    await cfgRef.set({ lastRunAt: at, ok: true, error: "", trigger, modeRan: "off" }, { merge: true });
    return { mode, changed: 0, blocked: 0, failed: 0 };
  }
  const snap = await db.collection("jobs").select("data.name", "data.type", "data.archived", "data.archivedAt", "data.deleted", "data.simproNo",
    "data.division", "data.quickJob", "data.tempPed", "data.roughStatus", "data.roughStage", "data.roughOnHold",
    "data.finishStatus", "data.finishStage", "data.finishOnHold", "data.finishPunchList", "data.finishPunch", "data.qcPunch",
    "data.finalInspectionResult", "data.finalInspectionItems", "data.returnTrips",
    "data.prepStage", "data.prepOverride", "data.prepChecklist", "data.prepNA").get();
  const jobs = snap.docs.map(d => ({ id: d.id, ...((d.data() || {}).data || {}) }));
  const open = await _simproOpenJobs();
  // Simpro's status ranks tell the planner which moves go down the order. If the
  // list can't be read every move is tried, and Simpro refuses the ones it won't take.
  const priorities = stageSync.priorityMap(await _simproGetJson("/setup/statusCodes/projects/?pageSize=250&columns=ID,Name,Priority"));
  const plan = stageSync.planAll(jobs, open, priorities);
  let changed = 0, blocked = 0, failed = 0;
  for (const r of plan.rows) {
    if (r.action !== "set") continue;
    if (mode === "live") {
      const w = await _simproSetJobStatus(r.sn, r.toId);
      if (w.ok) { r.result = "changed"; changed++; }
      else if (w.blocked) { r.result = "blocked"; r.error = stageSync.blockedNote(r); blocked++; }
      else { r.result = "failed"; r.error = w.error || "failed"; failed++; }
    } else {
      r.result = r.downhill ? "would try (Simpro refuses a move off this status)" : "would change";
    }
  }
  await cfgRef.set({ lastRunAt: at, ok: true, error: "", trigger, modeRan: mode,
    counts: { ...plan.counts, changed, blocked, failed, appJobs: plan.rows.length, simproOpen: Object.keys(open).length },
    rows: plan.rows.filter(r => r.action !== "same").slice(0, 200),
    simproOnly: plan.simproOnly.slice(0, 50) }, { merge: true });
  functions.logger.info("simproStageSync", { trigger, mode, ...plan.counts, changed, blocked, failed });
  return { mode, changed, blocked, failed };
}

exports.scheduledSimproStageSync = functions
  .runWith({ timeoutSeconds: 300, memory: "512MB" })
  .pubsub.schedule("45 4 * * *")
  .timeZone(TZ)
  .onRun(async () => {
    try {
      const r = await _runSimproStageSync("scheduled");
      // A live night with a real failure should not be silent. Blocked jobs (Simpro's
      // status order) repeat every night until moved by hand, so they stay in the
      // report (settings/simproStageSync.rows) and do not push.
      if (r.mode === "live" && r.failed) {
        await sendToName("Koy", { title: "Simpro stage sync needs a look",
          body: `${r.changed} updated, ${r.failed} failed${r.blocked ? `, ${r.blocked} blocked by Simpro's status order` : ""}.` });
      }
      return null;
    } catch (e) {
      functions.logger.error("[simproStageSync] FAILED", e.message);
      try { await db.doc("settings/simproStageSync").set({ lastRunAt: new Date().toISOString(), ok: false, error: String(e.message || e).slice(0, 200) }, { merge: true }); } catch (_) {}
      await sendToName("Koy", { title: "Simpro stage sync failed", body: `Nothing was changed in Simpro: ${String(e.message || e).slice(0, 120)}` });
      throw e;
    }
  });

// ─── Weekly Scramble calendar (SW v651, Koy 2026-11-17) ──────────────────────
// Koy: "we can put it on there and see what it looks like. And then we can schedule from there", then
// "lets send it". Two callables for the dashboard's Meetings tab, both behind a live office PIN (admin or
// manager, the same tiers as the dashboard):
//   scrambleCalContext  read only: active Simpro staff (ID + name) for the crew picker, and the bid /
//                       used labor HOURS of the Upcoming rows (quote or job estimate). Never dollars.
//   scrambleBook        "Book in Simpro". mode "preview" builds every schedule entry it would write (Base
//                       section's Rough In / Finish cost center, 7:00 AM starts, hours over 40 in the
//                       person's week at Overtime 1.5x). mode "book" rebuilds the same entries from Simpro
//                       as it is now and writes them only when they hash the same as the preview the person
//                       confirmed; otherwise it writes nothing and asks for a new look. Writes one entry at a
//                       time and stops at the first error. Creates schedule entries only: never a job's
//                       stage or status. Each run is logged to scrambleBookings (server-only).
const SB = require("./scrambleBook");
const ST = require("./scrambleTrip");
async function requireOffice(data) {
  const user = await requireMember(data);
  if (!["admin", "manager"].includes(gcAdminAccessOf(user))) {
    throw new functions.https.HttpsError("permission-denied", "Only office admins can book crews in Simpro from here.");
  }
  return user;
}
async function sbActiveStaff() {
  const out = [];
  for (let page = 1; page <= 4; page++) {
    const r = await simproReqWithRetry("GET", `/employees/?pageSize=250&page=${page}&columns=ID,Name,Archived`);
    if (!r.ok || !Array.isArray(r.data)) break;
    r.data.forEach(e => { if (e && !e.Archived && e.ID && e.Name) out.push({ id: Number(e.ID), name: String(e.Name) }); });
    if (r.data.length < 250) break;
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
exports.scrambleCalContext = functions
  .runWith({ timeoutSeconds: 120 })
  .https.onCall(async (data) => {
    await requireOffice(data);
    const staff = await sbActiveStaff();
    const upHours = {};
    const want = (Array.isArray(data && data.upcoming) ? data.upcoming : []).slice(0, 40)
      .filter(u => u && /^\d{1,6}$/.test(String(u.no || "")) && ["quote", "job"].includes(u.kind));
    for (const u of want) {
      const r = await simproReqWithRetry("GET", `/${u.kind === "quote" ? "quotes" : "jobs"}/${u.no}?columns=ID,Totals`);
      const lh = r.ok && r.data && r.data.Totals && r.data.Totals.ResourcesCost && r.data.Totals.ResourcesCost.LaborHours;
      if (lh && Number(lh.Estimate) > 0) upHours[u.no] = { est: Math.round(Number(lh.Estimate) * 10) / 10, used: Math.round((Number(lh.Actual) || 0) * 10) / 10 };
    }
    return { ok: true, staff, upHours };
  });
exports.scrambleBook = functions
  .runWith({ timeoutSeconds: 300 })
  .https.onCall(async (data) => {
    const user = await requireOffice(data);
    const held = { release: null };
    try { return await sbRun(data, user, held); }
    finally { if (held.release) await held.release(); }
  });
const SL = require("./scrambleLock");
async function sbRun(data, user, held) {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
    const bad = SB.validate(data, today);
    if (bad) throw new functions.https.HttpsError("invalid-argument", bad);
    const no = String(data.jobNo), phase = data.phase;
    const days = data.days.map(d => ({ date: d.date, hours: Number(d.hours), ...(d.start ? { start: String(d.start) } : {}), ...(Array.isArray(d.staffIds) && d.staffIds.length ? { staffIds: d.staffIds.map(Number) } : {}),
      // v678: people on their own start and finish that day (checked in SB.validate)
      ...(Array.isArray(d.people) && d.people.length ? { people: d.people.map(o => ({ staffId: Number(o.staffId), start: String(o.start), hours: Number(o.hours) })) } : {}) }));
    const ids = data.staffIds.map(Number);
    // v682: one booking at a time per person and day. Taken before Simpro is read, so a second booking for the same person
    // waits out the first and then sees its entries; released by the caller when this returns or throws.
    if (data.mode === "book") {
      try { held.release = await SL.take(db, SL.pairsOf(days, ids), user.name || "office"); }
      catch (e) { if (e && e.busy) throw new functions.https.HttpsError("aborted", e.message); throw e; }
    }
    // The job and the cost center it books on.
    const jr = await simproReqWithRetry("GET", `/jobs/${no}?columns=ID,Name,Stage`);
    if (!jr.ok || !jr.data || !jr.data.ID) throw new functions.https.HttpsError("not-found", `Simpro has no job #${no}.`);
    const sr = await simproReqWithRetry("GET", `/jobs/${no}/sections/?pageSize=250&columns=ID,Name,DisplayOrder`);
    const sections = Array.isArray(sr.data) ? sr.data : [];
    // v674: every section's cost centers, whole (what has been invoiced is on each one), so a warranty cost center in
    // its own section can be found and a fully invoiced one is never booked.
    for (const s of sections.slice(0, 20)) {
      if (s.ccs) continue;
      const cr = await simproReqWithRetry("GET", `/jobs/${no}/sections/${s.ID}/costCenters/?pageSize=250`);
      s.ccs = Array.isArray(cr.data) ? cr.data : [];
    }
    // v684: where the work goes (SB.chooseCostCenter): the person's pick, else the pick saved for this job and phase
    // (scrambleCcPicks/<job>, server-only), else warranty / the change order's own / the one that fits; when it can't
    // tell, the preview asks with the job's open cost centers and nothing is written.
    const pickKey = phase === "trip" && data.tripId ? "t_" + String(data.tripId).replace(/[^A-Za-z0-9_-]/g, "_") : phase === "trip" ? "trip_" + (data.cc || "finish") : phase;
    let saved = null, co = null;
    try { const ps = await db.collection("scrambleCcPicks").doc(no).get(); saved = ps.exists ? ((ps.data() || {})[pickKey] || null) : null; } catch (e) { functions.logger.warn("[scrambleBook] pick read failed", e.message); }
    if (phase === "trip" && data.jobId && data.tripId && data.cc !== "warranty") {
      try { const js = await db.collection("jobs").doc(String(data.jobId)).get(), jd = js.exists && js.data() && js.data().data;
        const t = jd && String(jd.simproNo || "").trim() === no ? (jd.returnTrips || []).find(x => x && String(x.id) === String(data.tripId)) : null;
        const o = t && t.fromCOId ? (jd.changeOrders || []).find(x => x && x.id === t.fromCOId) : null;
        if (o) co = { date: String(o.createdAt || o.date || "").slice(0, 10), desc: `${o.desc || ""} ${o.task || ""}` };
      } catch (e) { functions.logger.warn("[scrambleBook] co read failed", e.message); }
    }
    const cc = SB.chooseCostCenter(sections, phase, data.cc, { pick: data.ccPick || null, saved, co });
    if (cc && cc.refused) throw new functions.https.HttpsError("failed-precondition", `Job #${no}: ${cc.refused} Nothing was written.`);
    if (cc && cc.ask) {
      if (data.mode === "book") throw new functions.https.HttpsError("failed-precondition", `Job #${no}: pick which cost center this goes on first. Nothing was written.`);
      return { ok: true, job: { no, name: String(jr.data.Name || "") }, askCostCenter: cc.ask };
    }
    const ccSec = {}; sections.forEach(s => (s.ccs || []).forEach(c => { if (c && c.ID) ccSec[Number(c.ID)] = Number(s.ID); }));
    const ccName = (id) => { for (const s of sections) { const c = (s.ccs || []).find(x => Number(x.ID) === Number(id)); if (c) return `${s.Name} › ${c.Name}`; } return "another cost center"; };
    // Who, by Simpro's own names.
    const staffAll = await sbActiveStaff();
    const staff = ids.map(id => staffAll.find(s => s.id === id)).filter(Boolean);
    if (staff.length !== ids.length) throw new functions.https.HttpsError("invalid-argument", "Someone picked isn't an active Simpro employee.");
    // Each person's hours already on Simpro for the weeks touched (for the 40-hour line).
    const sorted = days.map(d => d.date).sort();
    const from = SB.mondayOf(sorted[0]), to = SB.addDays(SB.mondayOf(sorted[sorted.length - 1]), 6);
    let rows = [];
    for (let page = 1; page <= 12; page++) {
      const r = await simproReqWithRetry("GET", `/schedules/?pageSize=250&page=${page}&Date=between(${from},${to})`);
      if (!r.ok || !Array.isArray(r.data)) throw new functions.https.HttpsError("unavailable", "Couldn't read Simpro's schedule to check overtime. Nothing was written; try again.");
      rows = rows.concat(r.data);
      if (r.data.length < 250) break;
      // v663: a schedule too big to read whole is not a schedule to check against. Refuse instead of checking part of it.
      if (page === 12) throw new functions.https.HttpsError("failed-precondition", "That's too long a stretch to check against Simpro's schedule in one go. Nothing was written; book it in shorter pieces.");
    }
    // v684: this job's own blocks that the new times replace don't count toward the 40 (times don't depend on the split,
    // so a first build finds what is replaced and the second build counts the week without it).
    const rows2 = SB.withoutReplaced(rows, no, SB.buildEntries(days, staff, {}));
    const entries = SB.buildEntries(days, staff, data.mode === "preview" ? SB.addPending(SB.weekHours(rows2, ids), data.pending, ids) : SB.weekHours(rows2, ids));
    // Nobody is booked over time they already have in Simpro (another job, an activity or time off), in preview or book.
    // v684: the same job that day is not a clash; that schedule is changed to match (SB.planWrites).
    const clash = SB.overlaps(rows, entries, no);
    if (clash.length) {
      const c = clash[0], more = clash.length > 1 ? ` (${clash.length - 1} more)` : "";
      throw new functions.https.HttpsError("failed-precondition", `${c.name} already has ${c.type === "activity" ? "time off or an activity" : "a booking" + (c.ref ? " on " + c.ref.split("-")[0] : "")} in Simpro ${c.date} ${c.at}${more}. Nothing was written; change the time or the person.`);
    }
    // The people rules, on the server for a person's Book too (they were browser-only until Duet's booking door needed
    // them): a Crew Board crew, not off, not a holiday or a weekend refuse the booking; a split pair or someone alone is
    // shown on the preview as a note, since a person pressing Book is the one who decides that.
    const [sbUsers, sbPto, sbPrefs] = await Promise.all([getUsers(), db.collection("settings").doc("crewPTO").get(), db.collection("meetings").doc("scramble__prefs").get()]);
    const people = require("./scrambleDoor.js").humanCheck({ entries, users: sbUsers, pto: sbPto.exists ? (sbPto.data() || {}).list : [], holidays: sbPrefs.exists ? (sbPrefs.data() || {}).holidays : null, schedules: rows2, jobNo: no });
    if (people.refused.length) {
      const c = people.refused[0], more = people.refused.length > 1 ? ` (${people.refused.length - 1} more)` : "";
      throw new functions.https.HttpsError("failed-precondition", `${c.why}${more} Nothing was written.`);
    }
    const plan = SB.planWrites(no, cc, entries, rows, ccSec), stuck = plan.find(p => p.refused);
    if (stuck) throw new functions.https.HttpsError("failed-precondition", stuck.refused);
    // What the preview shows per person-day when Simpro already has this job that day.
    plan.forEach(p => { if (p.method === "PATCH") p.e.merge = { keeps: p.keeps, replaces: p.replaces, ...(p.otherCc ? { on: ccName(p.otherCc) } : {}) }; });
    const hash = SB.hashOf(no, cc, entries);
    const job = { no, name: String(jr.data.Name || ""), stage: String(jr.data.Stage || "") };
    const totals = { entries: entries.length, hours: entries.reduce((a, e) => a + e.hours, 0), ot: entries.reduce((a, e) => a + e.ot, 0) };
    if (data.mode === "preview") return { ok: true, job, costCenter: cc, entries, hash, totals, notes: people.notes };
    if (data.hash !== hash) {
      throw new functions.https.HttpsError("aborted", "Simpro changed since that preview (someone booked or moved a day). Nothing was written. Look at the new preview and confirm again.");
    }
    const path = `/jobs/${no}/sections/${cc.sectionId}/costCenters/${cc.id}/schedules/`;
    const created = []; let failed = null;
    for (const p of plan) {
      const e = p.e, r = await simproReqWithRetry(p.method, p.path, p.body);
      if (!r.ok) {
        const why = typeof r.data === "string" ? r.data : JSON.stringify(r.data || {});
        failed = { date: e.date, name: e.name, status: r.status, error: why.slice(0, 300) };
        break;
      }
      created.push({ date: e.date, name: e.name, hours: e.hours, ot: e.ot, scheduleId: (r.data && r.data.ID) || p.scheduleId || null, ...(p.method === "PATCH" ? { changed: true } : {}), ...(p.otherCc ? { otherCc: true } : {}) });
    }
    // v684: the cost center a person picked is kept for this job and phase, so the next Book doesn't ask again.
    if (created.length && (cc.picked || cc.saved)) {
      try { await db.collection("scrambleCcPicks").doc(no).set({ [pickKey]: { sectionId: cc.sectionId, id: cc.id, name: cc.name, sectionName: cc.sectionName, by: user.name || "", at: new Date().toISOString() } }, { merge: true }); }
      catch (e) { functions.logger.warn("[scrambleBook] pick save failed", e.message); }
    }
    try {
      await db.collection("scrambleBookings").add({ at: new Date().toISOString(), by: user.name || "", job, phase, costCenter: cc,
        planned: entries.map(e => ({ date: e.date, staffId: e.staffId, name: e.name, hours: e.hours, ot: e.ot })), created, failed, ok: !failed });
    } catch (e) { functions.logger.warn("[scrambleBook] log failed", e.message); }
    functions.logger.info("scrambleBook", { no, phase, by: user.name, created: created.length, failed: !!failed });
    // v663: a return trip that made it into Simpro is scheduled, so the trip says so in the app, on the day booked.
    // Only the trip's own schedule fields; never the job's stage or status. A failure here never undoes the booking.
    let trip = null;
    if (phase === "trip" && created.length && data.jobId && data.tripId) {
      try {
        const date = created.map(c => c.date).sort()[0];
        trip = await sbTripWrite(String(data.jobId), no, (trips) => ST.planTripBooked(trips, String(data.tripId), date,
          { at: new Date().toISOString(), by: user.name || "", path, ids: created.filter(c => !c.otherCc).map(c => c.scheduleId).filter(Boolean) }), user.name);
      } catch (e) { functions.logger.warn("[scrambleBook] trip mark failed", e.message); trip = { ok: false }; }
    }
    return { ok: !failed, job, costCenter: cc, created, failed, planned: entries.length, trip };
}
// One return trip's schedule fields on jobs/<id>, the way every server job write goes: re-read in a transaction, write
// data.returnTrips back as a dotted key, updated_at strictly newer, the version-lock stamp, merged:false.
const SB_BUILD = 663;
async function sbTripWrite(jobId, no, plan, who) {
  const ref = db.collection("jobs").doc(jobId); let out = { ok: false };
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref), raw = snap.exists ? snap.data() : null, jd = raw && raw.data;
    if (!jd || String(jd.simproNo || "").trim() !== String(no)) { out = { ok: false, why: "job" }; return; }
    const p = plan(jd.returnTrips);
    if (!p) { out = { ok: true, noop: true }; return; }
    let t = Date.now(); const prev = Date.parse(raw.updated_at || ""); if (!isNaN(prev) && t <= prev) t = prev + 1;
    tx.update(ref, { "data.returnTrips": p.returnTrips, updated_at: new Date(t).toISOString(), lastActivityAt: admin.firestore.FieldValue.serverTimestamp(),
      saved_by: `Crew calendar (${who || "office"})`, device: "server", tab: "scramble-book", app_build: SB_BUILD, w: `${SB_BUILD}.cal${Math.random().toString(36).slice(2, 10)}`, merged: false });
    out = { ok: true, rtStatus: p.after.rtStatus || "", rtStatusDate: p.after.rtStatusDate || "" };
  });
  return out;
}
// A trip the calendar booked whose Simpro entries may be gone or moved: ask Simpro about the exact entries it wrote.
// Every one gone (404) puts the trip back to needs scheduling; one moved to another day moves the trip's date; anything
// Simpro couldn't answer leaves the trip alone.
exports.scrambleTripSync = functions
  .runWith({ timeoutSeconds: 60 })
  .https.onCall(async (data) => {
    const user = await requireOffice(data);
    const jobId = String((data && data.jobId) || ""), tripId = String((data && data.tripId) || "");
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(jobId) || !/^[A-Za-z0-9_.-]{1,80}$/.test(tripId)) throw new functions.https.HttpsError("invalid-argument", "Which trip?");
    const snap = await db.collection("jobs").doc(jobId).get(), jd = snap.exists && snap.data().data;
    const t = jd && (jd.returnTrips || []).find(x => x && String(x.id) === tripId), cb = t && t.calBooked;
    if (!cb || !cb.path || !Array.isArray(cb.ids) || !cb.ids.length || !/^\/jobs\/\d+\/sections\/\d+\/costCenters\/\d+\/schedules\/$/.test(cb.path)) return { ok: true, noop: true };
    const found = [];
    for (const id of cb.ids.slice(0, 40)) {
      const r = await simproReqWithRetry("GET", `${cb.path}${Number(id)}?columns=ID,Date`);
      if (r.ok && r.data && r.data.Date) found.push(String(r.data.Date).slice(0, 10));
      else if (r.status !== 404) return { ok: true, noop: true, unsure: true };
    }
    const res = await sbTripWrite(jobId, String(jd.simproNo || "").trim(), (trips) => ST.planTripUnbooked(trips, tripId, found), user.name);
    functions.logger.info("scrambleTripSync", { jobId, tripId, found: found.length, by: user.name, res });
    return res;
  });

// ─── Team rating and goals on My Day (SW v654) ───────────────────────────────
// Koy, 2026-11-19: guys see their own crew ratings (as words, no names) and the goal they set
// with him, at the top of My Day; scores show only "after i release"; they can add goals of their
// own. myScores / myScoresMeta / crewGoals / myGoals are server-only (rules: no phone access);
// these three callables are the only way in. Pure logic + tests: functions/myScores.js,
// scripts/my-scores-test.js. Deploy:
//   FUNCTIONS_DISCOVERY_TIMEOUT=120 firebase deploy --only functions:myTeamCard,functions:myGoalEdit,functions:crewScoresRelease --project homestead-electric
const _myScores = require("./myScores.js");
const MS_GOALS_DOC = () => db.collection("crewGoals").doc("fromKoy");
// The nightly goal copy writes crewGoals/fromKoy through the Duet door, which only changes a doc
// that already exists. Make it once, empty, the first time anyone opens the card or Koy's status.
async function msEnsureGoalsDoc() {
  const ref = MS_GOALS_DOC();
  try {
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists) tx.create(ref, { byUser: {}, updated_at: new Date().toISOString(), saved_by: "app (Team rating and goals)" });
    });
  } catch (e) { functions.logger.warn("[myTeamCard] goals doc", e.message); }
  return ref;
}
// The guy's own card: his scores (if Koy released a round he was rated in), Koy's goal, his goals.
exports.myTeamCard = functions.https.onCall(async (data) => {
  const user = await requireMember(data);
  const uid = String(user.id || "");
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(uid)) throw new functions.https.HttpsError("failed-precondition", "Your Team record has no id. Ask Koy.");
  const gref = await msEnsureGoalsDoc();
  const [ss, gs, os] = await Promise.all([db.collection("myScores").doc(uid).get(), gref.get(), db.collection("myGoals").doc(uid).get()]);
  const byUser = (gs.exists && gs.data().byUser) || {};
  return _myScores.buildCard({ scores: ss.exists ? ss.data() : null, koyGoal: byUser[uid] || null, own: os.exists ? os.data().goals : [] });
});
// Add, tick or remove one of his OWN goals. Koy's goal from the one-on-one is never touched here.
exports.myGoalEdit = functions.https.onCall(async (data) => {
  const user = await requireMember(data);
  const uid = String(user.id || "");
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(uid)) throw new functions.https.HttpsError("failed-precondition", "Your Team record has no id. Ask Koy.");
  const ref = db.collection("myGoals").doc(uid);
  const nowIso = new Date().toISOString();
  let out = null;
  await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const p = _myScores.planGoalEdit(s.exists ? s.data().goals : [], data, nowIso, () => "g" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
    if (p.refused) { out = { ok: false, err: p.refused }; return; }
    tx.set(ref, { goals: p.goals, updatedAt: nowIso, name: String(user.name || "") });
    out = { ok: true, goals: p.goals };
  });
  return out;
});
// Koy's Release card in the Claude tab. mode "status" reads; mode "release" { roundId } writes one
// myScores doc per person rated in that finished round and stamps myScoresMeta/release.
exports.crewScoresRelease = functions.runWith({ timeoutSeconds: 120 }).https.onCall(async (data) => {
  const user = await requireAdmin(data);
  if (gcAdminAccessOf(user) !== "admin") throw new functions.https.HttpsError("permission-denied", "Releasing crew ratings is for admins.");
  const [as, cs, ms] = await Promise.all([
    db.collection("crewRatings").get(),
    db.collection("crewRatingRounds").doc("current").get(),
    db.collection("myScoresMeta").doc("release").get(),
  ]);
  const answers = as.docs.map(d => d.data());
  const current = cs.exists ? cs.data() : null;
  const today = _myScores.denverDay();
  if (!data || data.mode !== "release") {
    await msEnsureGoalsDoc();
    return _myScores.releaseStatus(answers, today, current, ms.exists ? ms.data() : null);
  }
  const nowIso = new Date().toISOString();
  const r = _myScores.buildRelease(answers, String(data.roundId || ""), today, current, nowIso);
  if (r.refused) return { ok: false, err: r.refused };
  const batch = db.batch();
  Object.entries(r.docs).forEach(([pid, doc]) => {
    if (/^[A-Za-z0-9_-]{1,80}$/.test(pid)) batch.set(db.collection("myScores").doc(pid), doc);
  });
  batch.set(db.collection("myScoresMeta").doc("release"), { roundId: r.roundId, startsOn: r.startsOn, endsOn: r.endsOn, people: r.people, releasedAt: nowIso, releasedBy: String(user.name || "") });
  await batch.commit();
  functions.logger.info("crewScoresRelease", { roundId: r.roundId, people: r.people, by: user.name });
  return { ok: true, ..._myScores.releaseStatus(answers, today, current, { roundId: r.roundId, startsOn: r.startsOn, endsOn: r.endsOn, people: r.people, releasedAt: nowIso, releasedBy: user.name }) };
});

// ─── Year in Review + Crew stats (SW v719) ───────────────────────────────────
// Koy, 2026-12-03: each guy gets his own Year in Review in the app with a way back in, and Koy
// gets "a view of all of the stats and everyone ranking in the dashboard ... literally every
// trackable statistic shown, including for me". One server-only doc per year, yearReview/<year>,
// rebuilt every night from Simpro time + the jobs (punch, return trips, inspections, change
// orders) and on Koy's Refresh. Phones never read it (rules: false); myYearReview gives a person
// their own year plus the team page (his own live PIN), yearReviewAll gives the office everyone
// (admin PIN, admin access only; foremen are refused). Hours and counts only: no dollar figure is
// read or written. Pure logic + tests: functions/yearReview.js, scripts/year-review-test.js.
const _yr = require("./yearReview.js");
const yrDenverDay = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
async function yrPaged(pathOf, maxPages) {
  let rows = [];
  for (let page = 1; page <= maxPages; page++) {
    const r = await simproReqWithRetry("GET", pathOf(page));
    if (!r.ok || !Array.isArray(r.data)) { if (page === 1) throw new Error(`Simpro ${r.status} on ${pathOf(page).split("?")[0]}`); break; }
    rows = rows.concat(r.data);
    if (r.data.length < 250) break;
  }
  return rows;
}
async function yrSimJobs(nums) {
  const out = {}, siteOf = {};
  for (let i = 0; i < nums.length; i += 60) {
    const ids = nums.slice(i, i + 60).join(",");
    const r = await simproReqWithRetry("GET", `/jobs/?ID=in(${ids})&columns=ID,Name,Site&pageSize=250`);
    (Array.isArray(r.data) ? r.data : []).forEach(j => { out[String(j.ID)] = { name: String(j.Name || ""), city: "" }; if (j.Site && j.Site.ID) siteOf[String(j.ID)] = String(j.Site.ID); });
  }
  const sites = Array.from(new Set(Object.values(siteOf))), city = {};
  for (let i = 0; i < sites.length; i += 60) {
    const r = await simproReqWithRetry("GET", `/sites/?ID=in(${sites.slice(i, i + 60).join(",")})&columns=ID,Address&pageSize=250`);
    (Array.isArray(r.data) ? r.data : []).forEach(s => { city[String(s.ID)] = String((s.Address && s.Address.City) || ""); });
  }
  Object.entries(siteOf).forEach(([n, sid]) => { if (out[n]) out[n].city = city[sid] || ""; });   // city only, never the street
  return out;
}
// A whole collection as plain objects (the {data:{...}} envelope opened when asked); Timestamps become
// ISO strings so the year math can read them. A missing or unreadable collection counts as empty.
async function yrDocs(name, envelope) {
  try {
    const snap = await db.collection(name).get();
    return snap.docs.map(d => {
      const raw = d.data() || {};
      const x = envelope ? raw.data : raw;
      if (!x || typeof x !== "object") return null;
      const o = { ...x };
      for (const k of Object.keys(o)) if (o[k] && typeof o[k].toDate === "function") o[k] = o[k].toDate().toISOString();
      return o;
    }).filter(Boolean);
  } catch (e) { functions.logger.warn("yearReview: couldn't read " + name, { err: String(e && e.message || e) }); return []; }
}
async function buildYearReview(year) {
  const today = yrDenverDay();
  const to = year < today.slice(0, 4) ? `${year}-12-31` : today;
  const [users, jobsSnap, schedules, closed] = await Promise.all([
    getUsers(),
    db.collection("jobs").get(),
    yrPaged(p => `/schedules/?pageSize=250&page=${p}&Date=between(${year}-01-01,${to})&columns=ID,Type,Reference,TotalHours,Date,Staff`, 80),
    yrPaged(p => `/jobs/?pageSize=250&page=${p}&CompletedDate=between(${year}-01-01,${to})&columns=ID`, 10).catch(() => null),
  ]);
  const jobs = jobsSnap.docs.map(d => { const j = d.data() && d.data().data; return j ? { ...applyPunchTicks(j), id: d.id } : null; }).filter(Boolean);
  const nums = Array.from(new Set(schedules.filter(s => s && s.Type === "job").map(s => String(s.Reference || "").split("-")[0]).filter(n => /^\d{1,7}$/.test(n))));
  const simJobs = await yrSimJobs(nums);
  // Other collections with a name + date on them (tasks, meetings, walks, ideas, announcements, question replies).
  const [needs, meetingItems, walks, suggestions, broadcasts, qThreads] = await Promise.all([
    yrDocs("needs", true), yrDocs("meeting_items"), yrDocs("redlineWalks", true),
    yrDocs("suggestions"), yrDocs("broadcasts"), yrDocs("homeowner_requests"),
  ]);
  const doc = _yr.build({ year, today: to, users, schedules, jobs, simJobs, jobsClosed: closed ? closed.length : null,
    needs, meetingItems, walks, suggestions, broadcasts, qThreads });
  const builtAt = new Date().toISOString();
  await db.collection("yearReview").doc(String(year)).set({ ...doc, builtAt });
  functions.logger.info("yearReview built", { year, people: Object.keys(doc.people).length, rows: schedules.length, jobs: jobs.length });
  return { ...doc, builtAt };
}
async function yrRead(year) {
  const s = await db.collection("yearReview").doc(String(year)).get();
  return s.exists ? s.data() : null;
}
const yrYearOf = (data) => { const y = String((data && data.year) || ""); return /^20\d{2}$/.test(y) ? y : _yr.reviewYear(yrDenverDay()); };
exports.yearReviewNightly = functions.runWith({ timeoutSeconds: 540, memory: "1GB" })
  .pubsub.schedule("30 2 * * *").timeZone(TZ)
  .onRun(async () => {
    const today = yrDenverDay(), year = today.slice(0, 4);
    await buildYearReview(year);
    // Early January: finish last year with its last days of December, once.
    if (today.slice(5) <= "01-03") await buildYearReview(String(+year - 1));
    return null;
  });
// A person's own year + the team page.
// Koy turns the year on for the crew from Crew stats (Koy, Dec 3: "i want a real preview with real
// numbers for ... everybody's year review so I can see them all first before it goes live").
// Until then only the office gets it back; once on, it pops up once on each phone.
const yrLiveRef = () => db.collection("yearReview").doc("_live");
async function yrLiveOf(year) {
  const s = await yrLiveRef().get();
  const v = s.exists ? (s.data() || {})[String(year)] : null;
  return v && v.on ? v : null;
}
const yrIsOffice = (user) => user.id === "koy" || gcAdminAccessOf(user) === "admin";
exports.myYearReview = functions.https.onCall(async (data) => {
  const user = await requireMember(data);
  const year = yrYearOf(data);
  const [doc, live] = await Promise.all([yrRead(year), yrLiveOf(year)]);
  if (!live && !yrIsOffice(user)) return { ok: true, ready: false, live: false };
  return { ..._yr.forMember(doc, String(user.id || "")), live: !!live };
});
// Everyone, for the dashboard's Crew stats (admin access only). mode "rebuild" runs the build now.
exports.yearReviewAll = functions.runWith({ timeoutSeconds: 300, memory: "1GB" }).https.onCall(async (data) => {
  const user = await requireAdmin(data);
  if (!yrIsOffice(user)) throw new functions.https.HttpsError("permission-denied", "Crew stats are for the office.");
  const year = yrYearOf(data);
  const mode = data && data.mode;
  if (mode === "golive" || mode === "hide") {
    await yrLiveRef().set({ [year]: { on: mode === "golive", at: new Date().toISOString(), by: String(user.name || "") } }, { merge: true });
  }
  const doc = mode === "rebuild" ? await buildYearReview(year) : await yrRead(year);
  const live = await yrLiveOf(year);
  return { ..._yr.forAdmin(doc), live: !!live, liveAt: live ? live.at || "" : "", liveBy: live ? live.by || "" : "" };
});

// ─── Clock in / out, TEST ONLY (SW v747, Koy 2026-12-08) ─────────────────────
// Keegan first ("Let's use Keegan as a test dummy"). Callables live in functions/clockTestApi.js,
// pure logic in functions/clockTest.js (scripts/clock-test-test.js). Simpro is only read.
const _clockTestApi = require("./clockTestApi.js")({ functions, db, requireMember, requireAdmin, getUsers, simproReqWithRetry, gcAdminAccessOf });
exports.clockMine = _clockTestApi.clockMine;
exports.clockAdmin = _clockTestApi.clockAdmin;
// v819: clock hours into Josh's HQ (Koy 2026-12-16, "Yes, use Keegan"). Off until the office switches it on;
// the key is the HQ_SYNC_KEY secret. Logic functions/hqSync.js (scripts/hq-sync-test.js), calls functions/hqSyncApi.js.
const _hqSyncApi = require("./hqSyncApi.js")({ functions, db, requireAdmin, getUsers, gcAdminAccessOf });
exports.hqAdmin = _hqSyncApi.hqAdmin;
exports.hqOnClockDay = _hqSyncApi.hqOnClockDay;
exports.hqSyncNightly = _hqSyncApi.hqSyncNightly;
// v820: read HQ's job costs, POs, invoices and crew schedule next to Simpro's (Koy 2026-12-28). Read-only, owners and
// admins only (server check), nothing saved; Simpro stays the source of truth. functions/hqRead.js, functions/hqReadApi.js.
const _hqReadApi = require("./hqReadApi.js")({ functions, db, requireAdmin, gcAdminAccessOf, simproReqWithRetry, tokenOk: _duet.tokenOk, duetSecret: _duet.SECRET });
exports.hqRead = _hqReadApi.hqRead;
exports.duetHqRead = _hqReadApi.duetHqRead;   // v822: the same HQ check for Claude Duet (read only, Duet's bearer token)
