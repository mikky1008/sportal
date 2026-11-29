// Scholarship proposals: a coach scouts a student, the school's representative approves, the coach sends.
//
// SERVER ONLY. Table `scholarship_proposals` (migration 17 in db.server.ts).
//
//   coach proposes ──> pending ──(rep approves)──> approved ──(coach presses Send)──> sent ──(athlete)──> accepted
//                         │                           │                                 └────────────────> athlete_declined
//                         └──(rep declines)──> declined         (coach cancels, or 30 days pass) ──> cancelled / expired
//
// Rules that matter:
//  - Only a VERIFIED coach can propose, and only for their own school (taken from the coach's saved profile,
//    never from the request). The proposal is either one of the school's open scholarships or a custom one.
//  - Only an ACTIVE representative of the same school can decide it; any of them can. The representative may
//    adjust the coverage when approving. After approval the terms are LOCKED: the coach can add a personal
//    message when sending but cannot change what the school approved.
//  - Nothing reaches the athlete until the coach presses Send. The athlete then accepts or declines.
//    Accepting also creates a normal application when the proposal was for a posted scholarship.
//  - Only athletes who are discoverable (showcase visible) or already connected to the coach can be proposed.
//  - A coach can have at most MAX_PENDING_PROPOSALS waiting for the school, one live proposal per athlete,
//    and cannot propose to the same athlete again for PROPOSAL_COOLDOWN_DAYS after a "no" from the school or athlete.
//  - Proposals not acted on expire after PROPOSAL_EXPIRY_DAYS (an invitation likewise, counted from when it was sent).
//  - The athlete sees "Scholarship invitation from <school>", never a guaranteed award. No emails are shared.
//  - Every step is audited and the other side is notified.

import { randomUUID } from "node:crypto";
import { getDb, type Db } from "./db.server.ts";
import { audit, type PublicUser, type RequestMeta } from "./auth.server.ts";
import { notify } from "./notifications.server.ts";
import { ScholarshipError } from "./scholarships.server.ts";
import { ATHLETE_ROLE, COACH_ROLE, isVerifiedCoach } from "./connections.server.ts";
import { resolveSchool } from "./rep-dashboard.server.ts";

export const MAX_PENDING_PROPOSALS = 5;
export const PROPOSAL_COOLDOWN_DAYS = 30;
export const PROPOSAL_EXPIRY_DAYS = 30;
const DAY = 86_400_000;

export type ProposalStatus = "pending" | "approved" | "declined" | "sent" | "accepted" | "athlete_declined" | "cancelled" | "expired";

export interface ProposalInput {
  athleteId: string;
  /** one of the school's open scholarships, or leave out and describe a custom one */
  scholarshipId?: string | undefined;
  name?: string | undefined;
  sport?: string | undefined;
  coverage?: string | undefined;
  details?: string | undefined;
  /** why this student: shown to the representative */
  reason: string;
}

export interface ProposalView {
  id: string;
  status: ProposalStatus;
  university: string;
  scholarshipId: string | null;
  name: string;
  sport: string;
  coverage: string;
  details: string;
  reason: string;
  decisionNote: string;
  coachMessage: string;
  createdAt: string;
  decidedAt: string | null;
  sentAt: string | null;
  respondedAt: string | null;
  expiresAt: string;
  coach: { id: string; name: string };
  athlete: { id: string; name: string; sport: string; school: string };
}

type Row = {
  id: string; status: ProposalStatus; university: string; scholarship_id: string | null; name: string; sport: string;
  coverage: string; details: string; reason: string; decision_note: string; coach_message: string;
  created_at: Date; decided_at: Date | null; sent_at: Date | null; responded_at: Date | null; expires_at: Date;
  coach_id: string; coach_name: string; athlete_id: string; athlete_name: string; athlete_sport: string; athlete_school: string;
};

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const toView = (r: Row): ProposalView => ({
  id: r.id, status: r.status, university: r.university, scholarshipId: r.scholarship_id, name: r.name, sport: r.sport,
  coverage: r.coverage, details: r.details, reason: r.reason, decisionNote: r.decision_note, coachMessage: r.coach_message,
  createdAt: r.created_at.toISOString(), decidedAt: iso(r.decided_at), sentAt: iso(r.sent_at), respondedAt: iso(r.responded_at),
  expiresAt: r.expires_at.toISOString(),
  coach: { id: r.coach_id, name: r.coach_name },
  athlete: { id: r.athlete_id, name: r.athlete_name, sport: r.athlete_sport, school: r.athlete_school },
});

const SELECT = (db: Db) => db`
  SELECT p.id, p.status, p.university, p.scholarship_id, p.name, p.sport, p.coverage, p.details, p.reason, p.decision_note,
         p.coach_message, p.created_at, p.decided_at, p.sent_at, p.responded_at, p.expires_at,
         p.coach_id, COALESCE(NULLIF(btrim(concat_ws(' ', cup.first_name, cup.last_name)), ''), cu.display_name) AS coach_name,
         p.athlete_id, COALESCE(NULLIF(btrim(concat_ws(' ', aup.first_name, aup.last_name)), ''), au.display_name) AS athlete_name,
         COALESCE(ap.sport, '') AS athlete_sport, COALESCE(ap.school, '') AS athlete_school
  FROM scholarship_proposals p
  JOIN users cu ON cu.id = p.coach_id
  LEFT JOIN user_profiles cup ON cup.user_id = cu.id
  JOIN users au ON au.id = p.athlete_id
  LEFT JOIN user_profiles aup ON aup.user_id = au.id
  LEFT JOIN athlete_profiles ap ON ap.user_id = au.id`;

const fail = (status: number, code: string, message: string) => new ScholarshipError(status, code, message);
const notFound = () => fail(404, "not_found", "That proposal could not be found.");

/** Marks proposals nobody acted on in time as expired. Cheap, so it runs whenever proposals are read or changed. */
async function expireOld(db: Db): Promise<void> {
  await db`UPDATE scholarship_proposals SET status = 'expired', updated_at = now()
           WHERE status IN ('pending', 'approved', 'sent') AND expires_at < now()`;
}

/** Active representatives of a school, to be told about new proposals. */
async function schoolReps(db: Db, key: string): Promise<string[]> {
  const rows = await db<{ id: string }[]>`
    SELECT ru.id FROM university_representative_profiles rp
    JOIN users ru ON ru.id = rp.user_id AND ru.is_active = TRUE AND ru.deleted_at IS NULL
    LEFT JOIN rep_applications ra ON ra.user_id = rp.user_id
    WHERE lower(btrim(rp.university_name)) = ${key} AND (ra.status IS NULL OR ra.status = 'approved')`;
  return rows.map((r) => r.id);
}

async function requireCoach(db: Db, user: PublicUser): Promise<{ key: string; university: string }> {
  if (!user.roles.includes(COACH_ROLE)) throw fail(403, "role_not_allowed", "Only coaches can use this.");
  if (!(await isVerifiedCoach(db, user.id)))
    throw fail(403, "coach_not_verified", "Your coach account must be approved by your school's representative first.");
  const [p] = await db<{ organization: string }[]>`SELECT organization FROM coach_profiles WHERE user_id = ${user.id}`;
  const university = (p?.organization ?? "").trim();
  if (!university) throw fail(409, "no_school", "Add your school to your profile first.");
  return { key: university.toLowerCase(), university };
}

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/* ------------------------------------------------------------------ coach */

export async function createProposal(user: PublicUser, input: ProposalInput, meta: Partial<RequestMeta> = {}, dbArg?: Db): Promise<ProposalView> {
  const db = dbArg ?? (await getDb());
  const { key, university } = await requireCoach(db, user);
  await expireOld(db);

  const reason = text(input.reason);
  if (reason.length < 10 || reason.length > 1000) throw fail(400, "validation", "Tell the school why this student, in 10 to 1000 characters.");

  // The athlete must be someone a scout can reach: an active athlete with a visible showcase (or already connected).
  const [ath] = await db<{ id: string; visible: boolean; connected: boolean }[]>`
    SELECT u.id, COALESCE(ap.showcase_visible, TRUE) AS visible,
           EXISTS (SELECT 1 FROM coach_athlete_connections c WHERE c.coach_id = ${user.id} AND c.athlete_id = u.id AND c.status = 'accepted') AS connected
    FROM users u LEFT JOIN athlete_profiles ap ON ap.user_id = u.id
    WHERE u.id = ${input.athleteId} AND u.is_active = TRUE AND u.deleted_at IS NULL AND u.id <> ${user.id}
      AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id AND r.name = ${ATHLETE_ROLE})`;
  if (!ath || !(ath.visible || ath.connected)) throw fail(404, "athlete_not_found", "That athlete could not be found.");

  // Terms: a posted scholarship of this school, or a custom one.
  let terms: { scholarshipId: string | null; name: string; sport: string; coverage: string; details: string };
  if (input.scholarshipId) {
    const [s] = await db<{ id: string; name: string; sport: string; coverage: string; details: string }[]>`
      SELECT id, name, sport, coverage, details FROM scholarships
      WHERE id = ${input.scholarshipId} AND lower(btrim(university)) = ${key} AND is_open = TRUE AND deadline >= CURRENT_DATE`;
    if (!s) throw fail(404, "scholarship_not_found", "That scholarship isn't open at your school.");
    terms = { scholarshipId: s.id, name: s.name, sport: s.sport, coverage: s.coverage, details: s.details };
  } else {
    const name = text(input.name), sport = text(input.sport), coverage = text(input.coverage), details = text(input.details);
    if (name.length < 3 || name.length > 120) throw fail(400, "validation", "Give the scholarship a name (3 to 120 characters).");
    if (!sport || sport.length > 60) throw fail(400, "validation", "Choose a sport.");
    if (coverage.length > 120) throw fail(400, "validation", "Coverage is too long (120 characters at most).");
    if (details.length > 2000) throw fail(400, "validation", "Details are too long (2000 characters at most).");
    terms = { scholarshipId: null, name, sport, coverage, details };
  }

  const [waiting] = await db<{ n: number }[]>`
    SELECT count(*)::int AS n FROM scholarship_proposals WHERE coach_id = ${user.id} AND status = 'pending'`;
  if ((waiting?.n ?? 0) >= MAX_PENDING_PROPOSALS)
    throw fail(429, "too_many_pending", `You already have ${MAX_PENDING_PROPOSALS} proposals waiting for your school. Wait for a decision or cancel one first.`);
  const [recent] = await db<{ n: number }[]>`
    SELECT count(*)::int AS n FROM scholarship_proposals
    WHERE coach_id = ${user.id} AND athlete_id = ${input.athleteId} AND status IN ('declined', 'athlete_declined')
      AND updated_at > ${new Date(Date.now() - PROPOSAL_COOLDOWN_DAYS * DAY)}`;
  if ((recent?.n ?? 0) > 0) throw fail(409, "declined_recently", "This was declined recently. You can propose again later.");

  const id = randomUUID();
  const now = new Date();
  try {
    await db`
      INSERT INTO scholarship_proposals (id, coach_id, athlete_id, school_key, university, scholarship_id, name, sport, coverage, details, reason, status, expires_at, created_at, updated_at)
      VALUES (${id}, ${user.id}, ${input.athleteId}, ${key}, ${university}, ${terms.scholarshipId}, ${terms.name}, ${terms.sport}, ${terms.coverage}, ${terms.details},
              ${reason}, 'pending', ${new Date(now.getTime() + PROPOSAL_EXPIRY_DAYS * DAY)}, ${now}, ${now})`;
  } catch (err) {
    if ((err as { code?: string }).code === "23505") throw fail(409, "already_proposed", "You already have a live proposal for this athlete.");
    throw err;
  }
  await audit("scholarship_proposal.created", { userId: user.id, ...meta, detail: { proposalId: id, athleteId: input.athleteId } }, db);
  for (const rid of await schoolReps(db, key))
    await notify(rid, { category: "scholarship", title: "New scholarship proposal", message: `A coach at ${university} proposed a scholarship for a student. Review it.`, link: "/rep/proposals" }, db);
  return toView(((await db<Row[]>`${SELECT(db)} WHERE p.id = ${id}`)[0]) as Row);
}

export async function listCoachProposals(user: PublicUser, dbArg?: Db): Promise<{ items: ProposalView[] }> {
  const db = dbArg ?? (await getDb());
  if (!user.roles.includes(COACH_ROLE)) throw fail(403, "role_not_allowed", "Only coaches can use this.");
  await expireOld(db);
  const rows = await db<Row[]>`${SELECT(db)} WHERE p.coach_id = ${user.id} ORDER BY p.updated_at DESC, p.id LIMIT 200`;
  return { items: rows.map(toView) };
}

/** The coach's live proposal (if any) for one athlete, so the showcase can show its state instead of the button. */
export async function liveProposalFor(user: PublicUser, athleteId: string, dbArg?: Db): Promise<ProposalView | null> {
  const db = dbArg ?? (await getDb());
  if (!user.roles.includes(COACH_ROLE)) return null;
  await expireOld(db);
  const [r] = await db<Row[]>`${SELECT(db)} WHERE p.coach_id = ${user.id} AND p.athlete_id = ${athleteId} AND p.status IN ('pending', 'approved', 'sent')`;
  return r ? toView(r) : null;
}

export async function cancelProposal(user: PublicUser, id: string, meta: Partial<RequestMeta> = {}, dbArg?: Db): Promise<{ status: ProposalStatus }> {
  const db = dbArg ?? (await getDb());
  await expireOld(db);
  const rows = await db<{ id: string }[]>`
    UPDATE scholarship_proposals SET status = 'cancelled', updated_at = now()
    WHERE id = ${id} AND coach_id = ${user.id} AND status IN ('pending', 'approved') RETURNING id`;
  if (!rows.length) throw fail(409, "cannot_cancel", "This proposal can't be cancelled any more.");
  await audit("scholarship_proposal.cancelled", { userId: user.id, ...meta, detail: { proposalId: id } }, db);
  return { status: "cancelled" };
}

/** The coach presses Send on an APPROVED proposal. The approved terms are not changed; only a personal message is added. */
export async function sendProposal(user: PublicUser, id: string, rawMessage: unknown, meta: Partial<RequestMeta> = {}, dbArg?: Db): Promise<ProposalView> {
  const db = dbArg ?? (await getDb());
  await requireCoach(db, user);
  await expireOld(db);
  const message = text(rawMessage);
  if (message.length > 1000) throw fail(400, "validation", "Your message is too long (1000 characters at most).");

  const sent = await db.begin(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const [p] = await tx<{ id: string; status: ProposalStatus; athlete_id: string; university: string; name: string }[]>`
      SELECT id, status, athlete_id, university, name FROM scholarship_proposals WHERE id = ${id} AND coach_id = ${user.id} FOR UPDATE`;
    if (!p) throw notFound();
    if (p.status !== "approved") throw fail(409, "not_approved", p.status === "sent" ? "You already sent this." : "Only an approved proposal can be sent.");
    const [a] = await tx<{ ok: boolean }[]>`
      SELECT TRUE AS ok FROM users u WHERE u.id = ${p.athlete_id} AND u.is_active = TRUE AND u.deleted_at IS NULL`;
    if (!a) throw fail(409, "athlete_unavailable", "This athlete's account is no longer available.");
    await tx`
      UPDATE scholarship_proposals SET status = 'sent', coach_message = ${message}, sent_at = now(), updated_at = now(),
             expires_at = ${new Date(Date.now() + PROPOSAL_EXPIRY_DAYS * DAY)}
      WHERE id = ${id}`;
    await audit("scholarship_proposal.sent", { userId: user.id, ...meta, detail: { proposalId: id } }, tx);
    return p;
  });
  await notify(sent.athlete_id, {
    category: "scholarship",
    title: "Scholarship invitation",
    message: `${user.displayName} from ${sent.university} sent you a scholarship invitation: ${sent.name}.`,
    link: "/scholarships?tab=invitations",
  }, db);
  return toView(((await db<Row[]>`${SELECT(db)} WHERE p.id = ${id}`)[0]) as Row);
}

/* ------------------------------------------------------------------ school representative */

export async function listRepProposals(user: PublicUser, status: ProposalStatus | "all" | undefined, dbArg?: Db): Promise<{ items: ProposalView[]; counts: Record<string, number> }> {
  const db = dbArg ?? (await getDb());
  const school = await resolveSchool(db, user);
  await expireOld(db);
  const rows = await db<Row[]>`
    ${SELECT(db)} WHERE p.school_key = ${school.key} ${status && status !== "all" ? db`AND p.status = ${status}` : db``}
    ORDER BY (p.status = 'pending') DESC, p.updated_at DESC, p.id LIMIT 200`;
  const counts = await db<{ status: string; n: number }[]>`SELECT status, count(*)::int AS n FROM scholarship_proposals WHERE school_key = ${school.key} GROUP BY status`;
  return { items: rows.map(toView), counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) };
}

export async function decideProposal(
  user: PublicUser,
  id: string,
  decision: "approve" | "decline",
  input: { note?: unknown; coverage?: unknown },
  meta: Partial<RequestMeta> = {},
  dbArg?: Db,
): Promise<ProposalView> {
  const db = dbArg ?? (await getDb());
  const school = await resolveSchool(db, user);
  await expireOld(db);
  const note = text(input.note);
  if (note.length > 500) throw fail(400, "validation", "The note is too long (500 characters at most).");
  if (decision === "decline" && note.length < 1) throw fail(400, "validation", "Give the coach a short reason, so they know why.");
  const coverage = input.coverage === undefined ? undefined : text(input.coverage);
  if (coverage !== undefined && coverage.length > 120) throw fail(400, "validation", "Coverage is too long (120 characters at most).");

  const p = await db.begin(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const [row] = await tx<{ id: string; status: ProposalStatus; coach_id: string; name: string }[]>`
      SELECT id, status, coach_id, name FROM scholarship_proposals WHERE id = ${id} AND school_key = ${school.key} FOR UPDATE`;
    if (!row) throw notFound();
    if (row.status !== "pending") throw fail(409, "already_decided", "This proposal was already decided or is no longer open.");
    await tx`
      UPDATE scholarship_proposals
      SET status = ${decision === "approve" ? "approved" : "declined"}, decided_by = ${user.id}, decided_at = now(), decision_note = ${note},
          coverage = ${decision === "approve" && coverage !== undefined ? coverage : db`coverage`}, updated_at = now(),
          expires_at = ${decision === "approve" ? new Date(Date.now() + PROPOSAL_EXPIRY_DAYS * DAY) : db`expires_at`}
      WHERE id = ${id}`;
    await audit(`scholarship_proposal.${decision}d`, { userId: user.id, ...meta, detail: { proposalId: id } }, tx);
    return row;
  });
  await notify(p.coach_id, decision === "approve"
    ? { category: "scholarship", title: "Proposal approved", message: `${school.name} approved your scholarship proposal "${p.name}". You can send it to the student now.`, link: "/coach/proposals" }
    : { category: "scholarship", title: "Proposal declined", message: `${school.name} declined your scholarship proposal "${p.name}": ${note}`, link: "/coach/proposals" }, db);
  return toView(((await db<Row[]>`${SELECT(db)} WHERE p.id = ${id}`)[0]) as Row);
}

/* ------------------------------------------------------------------ athlete */

export async function listInvitations(user: PublicUser, dbArg?: Db): Promise<{ items: ProposalView[] }> {
  const db = dbArg ?? (await getDb());
  if (!user.roles.includes(ATHLETE_ROLE)) throw fail(403, "role_not_allowed", "Only student-athletes can use this.");
  await expireOld(db);
  const rows = await db<Row[]>`
    ${SELECT(db)} WHERE p.athlete_id = ${user.id} AND p.status IN ('sent', 'accepted', 'athlete_declined')
    ORDER BY (p.status = 'sent') DESC, p.sent_at DESC NULLS LAST, p.id LIMIT 100`;
  // The athlete sees who invited them and the terms, not the coach's private reason to the school.
  return { items: rows.map((r) => ({ ...toView(r), reason: "", decisionNote: "" })) };
}

export async function respondToInvitation(user: PublicUser, id: string, decision: "accept" | "decline", meta: Partial<RequestMeta> = {}, dbArg?: Db): Promise<{ status: ProposalStatus; applied: boolean }> {
  const db = dbArg ?? (await getDb());
  if (!user.roles.includes(ATHLETE_ROLE)) throw fail(403, "role_not_allowed", "Only student-athletes can use this.");
  await expireOld(db);

  const out = await db.begin(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const [p] = await tx<{ id: string; status: ProposalStatus; coach_id: string; school_key: string; university: string; name: string; scholarship_id: string | null }[]>`
      SELECT id, status, coach_id, school_key, university, name, scholarship_id FROM scholarship_proposals
      WHERE id = ${id} AND athlete_id = ${user.id} FOR UPDATE`;
    if (!p) throw notFound();
    if (p.status !== "sent") throw fail(409, "not_open", "This invitation is no longer open.");
    const status: ProposalStatus = decision === "accept" ? "accepted" : "athlete_declined";
    await tx`UPDATE scholarship_proposals SET status = ${status}, responded_at = now(), updated_at = now() WHERE id = ${id}`;

    // Accepting an invitation for a posted scholarship also files the normal application (if it is still open).
    let applied = false;
    if (decision === "accept" && p.scholarship_id) {
      const [s] = await tx<{ ok: boolean }[]>`SELECT TRUE AS ok FROM scholarships WHERE id = ${p.scholarship_id} AND is_open = TRUE AND deadline >= CURRENT_DATE`;
      if (s) {
        const now = new Date();
        const rows = await tx<{ id: string }[]>`
          INSERT INTO scholarship_applications (id, scholarship_id, athlete_id, status, created_at, updated_at)
          VALUES (${randomUUID()}, ${p.scholarship_id}, ${user.id}, 'submitted', ${now}, ${now})
          ON CONFLICT (scholarship_id, athlete_id) DO UPDATE SET status = 'submitted', updated_at = ${now}
            WHERE scholarship_applications.status = 'withdrawn'
          RETURNING id`;
        applied = rows.length > 0;
      }
    }
    await audit(`scholarship_invitation.${decision}ed`, { userId: user.id, ...meta, detail: { proposalId: id, applied } }, tx);
    return { p, status, applied };
  });

  const verb = decision === "accept" ? "accepted" : "declined";
  await notify(out.p.coach_id, { category: "scholarship", title: `Invitation ${verb}`, message: `${user.displayName} ${verb} your scholarship invitation "${out.p.name}".`, link: "/coach/proposals" }, db);
  if (decision === "accept")
    for (const rid of await schoolReps(db, out.p.school_key))
      await notify(rid, { category: "scholarship", title: "Invitation accepted", message: `${user.displayName} accepted the scholarship invitation "${out.p.name}".`, link: "/rep/proposals" }, db);
  return { status: out.status, applied: out.applied };
}
