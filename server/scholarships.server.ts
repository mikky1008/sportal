// Scholarships and scholarship applications.
//
// SERVER ONLY. Works on `scholarships` and `scholarship_applications` (migration 6 in db.server.ts).
//
// Who may do what:
//  - Anyone signed in can browse open scholarships.
//  - Only a university representative (or an admin) can post one. Any active representative of the same school
//    can change it, close it and review its applicants (the poster is not a single point of failure).
//  - A scholarship whose school has no active representative (and whose poster is inactive) is hidden and cannot be applied to.
//  - A school can have at most MAX_OPEN_SCHOLARSHIPS open at once.
//  - Only a student-athlete can apply, once per scholarship, and only while it is open and before
//    its deadline. Withdrawing keeps the row. Applying and withdrawing notify the poster.

import { randomUUID } from "node:crypto";
import { getDb, type Db } from "./db.server.ts";
import { audit, type PublicUser, type RequestMeta } from "./auth.server.ts";
import { notify } from "./notifications.server.ts";

export const ATHLETE_ROLE = "student_athlete";
export const UNIVERSITY_ROLE = "university_representative";
export const ADMIN_ROLE = "admin";

export const SCHOLARSHIP_PAGE_DEFAULT = 30;
export const SCHOLARSHIP_PAGE_MAX = 100;

export class ScholarshipError extends Error {
  readonly httpStatus: number;
  readonly code: string;
  constructor(httpStatus: number, code: string, message: string) {
    super(message);
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

export interface ScholarshipInput {
  name: string;
  university?: string | undefined;
  sport: string;
  coverage: string;
  details: string;
  eligibility: string[];
  /** YYYY-MM-DD */
  deadline: string;
}

export type ApplicationStatus = "submitted" | "under_review" | "accepted" | "rejected" | "withdrawn";

export interface ScholarshipView {
  id: string;
  name: string;
  university: string;
  sport: string;
  coverage: string;
  details: string;
  eligibility: string[];
  deadline: string;
  isOpen: boolean;
  /** true when the signed-in user posted it, so the app can offer Close / Reopen */
  postedByMe: boolean;
  /** Only filled for the signed-in athlete's own application, otherwise null. */
  myApplication: { id: string; status: ApplicationStatus } | null;
}

interface Row {
  id: string;
  university: string;
  name: string;
  sport: string;
  coverage: string;
  details: string;
  eligibility: string[];
  deadline: string;
  is_open: boolean;
  posted_by_me: boolean;
  app_id: string | null;
  app_status: ApplicationStatus | null;
}

const toView = (r: Row): ScholarshipView => ({
  id: r.id,
  name: r.name,
  university: r.university,
  sport: r.sport,
  coverage: r.coverage,
  details: r.details,
  eligibility: Array.isArray(r.eligibility) ? r.eligibility : [],
  deadline: r.deadline,
  isOpen: r.is_open,
  postedByMe: r.posted_by_me,
  myApplication: r.app_id && r.app_status ? { id: r.app_id, status: r.app_status } : null,
});

const hasRole = (u: Pick<PublicUser, "roles">, role: string) => u.roles.includes(role);
const likeLiteral = (t: string) => t.replace(/[\\%_]/g, (c) => `\\${c}`);
const todayIso = () => new Date().toISOString().slice(0, 10);

function clean(input: ScholarshipInput, unchangedDeadline?: string): ScholarshipInput {
  const name = input.name.trim();
  if (name.length < 3 || name.length > 120) throw new ScholarshipError(400, "validation", "Name must be 3-120 characters.");
  if (!input.sport.trim()) throw new ScholarshipError(400, "validation", "Choose a sport.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.deadline) || Number.isNaN(Date.parse(input.deadline)))
    throw new ScholarshipError(400, "validation", "Deadline must be a date (YYYY-MM-DD).");
  if (input.deadline < todayIso() && input.deadline !== unchangedDeadline) throw new ScholarshipError(400, "validation", "Deadline cannot be in the past.");
  if (input.details.length > 2000) throw new ScholarshipError(400, "validation", "Details are too long.");
  const eligibility = input.eligibility.map((e) => e.trim()).filter(Boolean).slice(0, 10).map((e) => e.slice(0, 120));
  return { ...input, name, sport: input.sport.trim(), coverage: input.coverage.trim().slice(0, 120), eligibility };
}

/**
 * Scholarships belong to the SCHOOL, not to one person. A scholarship is "mine" when I posted it, or when I
 * am an active representative of the school it was posted for (any rep of the school can manage it, so it is
 * never orphaned when the rep who posted it leaves). Alias `s` = the scholarships row.
 */
export const MINE = (db: Db, userId: string) => db`(
  (s.posted_by IS NOT NULL AND s.posted_by = ${userId})
  OR EXISTS (
    SELECT 1 FROM university_representative_profiles me
    WHERE me.user_id = ${userId} AND lower(btrim(me.university_name)) = lower(btrim(s.university))))`;

/**
 * A scholarship is live (listed, open to applications) while someone can answer applicants: the account that
 * posted it is active, or an active representative of the same school exists. Otherwise it is hidden and
 * cannot be applied to, so athletes never apply to a scholarship nobody will read. It comes back by itself
 * when a representative is active again.
 */
const LIVE = (db: Db) => db`(
  EXISTS (SELECT 1 FROM users pu WHERE pu.id = s.posted_by AND pu.is_active = TRUE AND pu.deleted_at IS NULL)
  OR EXISTS (
    SELECT 1 FROM university_representative_profiles rp
    JOIN users ru ON ru.id = rp.user_id AND ru.is_active = TRUE AND ru.deleted_at IS NULL
    WHERE lower(btrim(rp.university_name)) = lower(btrim(s.university))))`;

/** Most scholarships a school can have open at once. */
export const MAX_OPEN_SCHOLARSHIPS = 20;

const SELECT = (db: Db, viewerId: string) => db`
  SELECT s.id, s.university, s.name, s.sport, s.coverage, s.details, s.eligibility,
         to_char(s.deadline, 'YYYY-MM-DD') AS deadline, s.is_open,
         (${MINE(db, viewerId)}) AS posted_by_me,
         a.id AS app_id, a.status AS app_status
  FROM scholarships s
  LEFT JOIN scholarship_applications a ON a.scholarship_id = s.id AND a.athlete_id = ${viewerId}`;

export async function listScholarships(
  user: PublicUser,
  opts: { sport?: string | undefined; q?: string | undefined; includeClosed?: boolean; limit: number; offset: number },
  dbArg?: Db,
): Promise<{ items: ScholarshipView[]; total: number }> {
  const db = dbArg ?? (await getDb());
  const sport = opts.sport?.trim();
  const q = opts.q?.trim().slice(0, 80);
  const where = db`
    WHERE TRUE
    ${
      opts.includeClosed
        ? hasRole(user, ADMIN_ROLE)
          ? db``
          : db`AND (((s.is_open = TRUE AND s.deadline >= CURRENT_DATE) AND ${LIVE(db)}) OR ${MINE(db, user.id)})` // your school's closed ones too
        : hasRole(user, ADMIN_ROLE) ? db`AND s.is_open = TRUE AND s.deadline >= CURRENT_DATE` : db`AND s.is_open = TRUE AND s.deadline >= CURRENT_DATE AND ${LIVE(db)}`
    }
    ${sport ? db`AND lower(s.sport) = lower(${sport})` : db``}
    ${q ? db`AND (s.name ILIKE ${`%${likeLiteral(q)}%`} OR s.university ILIKE ${`%${likeLiteral(q)}%`})` : db``}`;
  const rows = await db<Row[]>`${SELECT(db, user.id)} ${where} ORDER BY s.deadline, s.id LIMIT ${opts.limit} OFFSET ${opts.offset}`;
  const [c] = await db<{ n: string }[]>`SELECT count(*) AS n FROM scholarships s ${where}`;
  return { items: rows.map(toView), total: Number(c?.n ?? 0) };
}

export async function createScholarship(user: PublicUser, input: ScholarshipInput, meta: Partial<RequestMeta> = {}, dbArg?: Db): Promise<ScholarshipView> {
  if (!hasRole(user, UNIVERSITY_ROLE) && !hasRole(user, ADMIN_ROLE))
    throw new ScholarshipError(403, "role_not_allowed", "Only university representatives can post scholarships.");
  const db = dbArg ?? (await getDb());
  const c = clean(input);

  let university = c.university?.trim();
  if (hasRole(user, UNIVERSITY_ROLE)) {
    // A representative always posts under their own university; the request cannot override it.
    const [p] = await db<{ university_name: string }[]>`SELECT university_name FROM university_representative_profiles WHERE user_id = ${user.id}`;
    if (p) university = p.university_name;
  }
  if (!university || university.length < 2) throw new ScholarshipError(400, "validation", "University is required.");

  const [open] = await db<{ n: number }[]>`
    SELECT count(*)::int AS n FROM scholarships s
    WHERE lower(btrim(s.university)) = lower(btrim(${university})) AND s.is_open = TRUE AND s.deadline >= CURRENT_DATE`;
  if ((open?.n ?? 0) >= MAX_OPEN_SCHOLARSHIPS)
    throw new ScholarshipError(409, "too_many_open", `${university} already has ${MAX_OPEN_SCHOLARSHIPS} open scholarships. Close one before posting another.`);

  const id = randomUUID();
  const now = new Date();
  await db`
    INSERT INTO scholarships (id, posted_by, university, name, sport, coverage, details, eligibility, deadline, created_at, updated_at)
    VALUES (${id}, ${user.id}, ${university.slice(0, 120)}, ${c.name}, ${c.sport}, ${c.coverage}, ${c.details},
            ${db.json(c.eligibility)}, ${c.deadline}::date, ${now}, ${now})`;
  await audit("scholarship.created", { userId: user.id, ...meta, detail: { scholarshipId: id } }, db);
  const [row] = await db<Row[]>`${SELECT(db, user.id)} WHERE s.id = ${id}`;
  return toView(row as Row);
}

/** Opens or closes a scholarship. Only the poster (or an admin) can. */
export async function setScholarshipOpen(user: PublicUser, id: string, open: boolean, meta: Partial<RequestMeta> = {}, dbArg?: Db): Promise<ScholarshipView> {
  const db = dbArg ?? (await getDb());
  const admin = hasRole(user, ADMIN_ROLE);
  const updated = await db`
    UPDATE scholarships s SET is_open = ${open}, updated_at = ${new Date()}
    WHERE s.id = ${id} AND (${admin} OR ${MINE(db, user.id)}) RETURNING s.id`;
  if (!updated.length) throw new ScholarshipError(404, "not_found", "Scholarship not found.");
  await audit(open ? "scholarship.opened" : "scholarship.closed", { userId: user.id, ...meta, detail: { scholarshipId: id } }, db);
  const [row] = await db<Row[]>`${SELECT(db, user.id)} WHERE s.id = ${id}`;
  return toView(row as Row);
}

/** Who answers applicants for a scholarship: its poster if active, otherwise the school's active representatives. */
async function scholarshipHandlers(db: Db, scholarshipId: string): Promise<string[]> {
  const poster = await db<{ id: string }[]>`
    SELECT pu.id FROM scholarships s JOIN users pu ON pu.id = s.posted_by AND pu.is_active = TRUE AND pu.deleted_at IS NULL
    WHERE s.id = ${scholarshipId}`;
  if (poster.length) return poster.map((r) => r.id);
  const reps = await db<{ id: string }[]>`
    SELECT ru.id FROM scholarships s
    JOIN university_representative_profiles rp ON lower(btrim(rp.university_name)) = lower(btrim(s.university))
    JOIN users ru ON ru.id = rp.user_id AND ru.is_active = TRUE AND ru.deleted_at IS NULL
    WHERE s.id = ${scholarshipId}`;
  return reps.map((r) => r.id);
}

export async function applyToScholarship(user: PublicUser, scholarshipId: string, meta: Partial<RequestMeta> = {}, dbArg?: Db): Promise<{ id: string; status: ApplicationStatus }> {
  if (!hasRole(user, ATHLETE_ROLE)) throw new ScholarshipError(403, "role_not_allowed", "Only student-athletes can apply.");
  const db = dbArg ?? (await getDb());

  const [s] = await db<{ id: string; name: string; posted_by: string | null; open: boolean }[]>`
    SELECT s.id, s.name, s.posted_by, (s.is_open AND s.deadline >= CURRENT_DATE AND ${LIVE(db)}) AS open FROM scholarships s WHERE s.id = ${scholarshipId}`;
  if (!s) throw new ScholarshipError(404, "not_found", "Scholarship not found.");
  if (!s.open) throw new ScholarshipError(409, "closed", "This scholarship is no longer accepting applications.");

  const id = randomUUID();
  const now = new Date();
  // One conditional statement, so two taps cannot create two applications. A withdrawn one can be re-opened.
  let rows: { id: string; status: ApplicationStatus }[];
  try {
    rows = await db<{ id: string; status: ApplicationStatus }[]>`
      INSERT INTO scholarship_applications (id, scholarship_id, athlete_id, status, created_at, updated_at)
      VALUES (${id}, ${scholarshipId}, ${user.id}, 'submitted', ${now}, ${now})
      ON CONFLICT (scholarship_id, athlete_id) DO UPDATE SET status = 'submitted', updated_at = ${now}
        WHERE scholarship_applications.status = 'withdrawn'
      RETURNING id, status`;
  } catch (err) {
    // The poster deleted the scholarship between the check above and this insert.
    if ((err as { code?: string }).code === "23503") throw new ScholarshipError(404, "not_found", "Scholarship not found.");
    throw err;
  }
  const app = rows[0];
  if (!app) throw new ScholarshipError(409, "already_applied", "You have already applied to this scholarship.");

  await audit("scholarship.applied", { userId: user.id, ...meta, detail: { scholarshipId } }, db);
  await notify(user.id, { category: "application", title: "Application received", message: `Your application to ${s.name} was submitted.`, link: "/scholarships" }, db);
  // The poster hears about it; if the poster's account is inactive, the school's active representatives do.
  for (const rid of await scholarshipHandlers(db, scholarshipId))
    await notify(rid, { category: "application", title: "New applicant", message: `${user.displayName} applied to ${s.name}.`, link: `/scholarships?highlight=${encodeURIComponent(scholarshipId)}` }, db);
  return app;
}

export async function withdrawApplication(user: PublicUser, scholarshipId: string, meta: Partial<RequestMeta> = {}, dbArg?: Db): Promise<{ id: string; status: ApplicationStatus }> {
  const db = dbArg ?? (await getDb());
  const rows = await db<{ id: string; status: ApplicationStatus }[]>`
    UPDATE scholarship_applications SET status = 'withdrawn', updated_at = ${new Date()}
    WHERE scholarship_id = ${scholarshipId} AND athlete_id = ${user.id} AND status IN ('submitted', 'under_review')
    RETURNING id, status`;
  const app = rows[0];
  if (!app) throw new ScholarshipError(404, "not_found", "No active application to withdraw.");
  await audit("scholarship.withdrawn", { userId: user.id, ...meta, detail: { scholarshipId } }, db);
  return app;
}

/** The signed-in athlete's applications, newest first. */
export async function listMyApplications(user: PublicUser, limit: number, offset: number, dbArg?: Db) {
  const db = dbArg ?? (await getDb());
  const rows = await db<{ id: string; status: ApplicationStatus; created_at: Date; scholarship_id: string; name: string; university: string }[]>`
    SELECT a.id, a.status, a.created_at, s.id AS scholarship_id, s.name, s.university
    FROM scholarship_applications a JOIN scholarships s ON s.id = a.scholarship_id
    WHERE a.athlete_id = ${user.id} ORDER BY a.created_at DESC LIMIT ${limit} OFFSET ${offset}`;
  const [c] = await db<{ n: string }[]>`SELECT count(*) AS n FROM scholarship_applications WHERE athlete_id = ${user.id}`;
  return {
    items: rows.map((r) => ({ id: r.id, status: r.status, appliedAt: r.created_at.toISOString(), scholarship: { id: r.scholarship_id, name: r.name, university: r.university } })),
    total: Number(c?.n ?? 0),
  };
}

/** Universities with at least one open scholarship, for the athlete's "interested in" picker. */
export async function listUniversities(dbArg?: Db): Promise<string[]> {
  const db = dbArg ?? (await getDb());
  const rows = await db<{ university: string }[]>`
    SELECT DISTINCT s.university FROM scholarships s WHERE s.is_open = TRUE AND s.deadline >= CURRENT_DATE AND ${LIVE(db)} ORDER BY s.university`;
  return rows.map((r) => r.university);
}

// ---------- reviewing applicants (the poster, or an admin) ----------

export interface ApplicantView {
  id: string;
  status: ApplicationStatus;
  appliedAt: string;
  updatedAt: string;
  athlete: { id: string; displayName: string; sport: string; school: string };
}

/** A scholarship the signed-in user posted (any, for an admin). Anything else looks like it does not exist. */
async function ownedScholarship(db: Db, user: PublicUser, scholarshipId: string): Promise<{ id: string; name: string }> {
  const admin = hasRole(user, ADMIN_ROLE);
  const [s] = await db<{ id: string; name: string }[]>`
    SELECT s.id, s.name FROM scholarships s WHERE s.id = ${scholarshipId} AND (${admin} OR ${MINE(db, user.id)})`;
  if (!s) throw new ScholarshipError(404, "not_found", "Scholarship not found.");
  return s;
}

export async function listApplicants(user: PublicUser, scholarshipId: string, dbArg?: Db): Promise<{ items: ApplicantView[] }> {
  const db = dbArg ?? (await getDb());
  await ownedScholarship(db, user, scholarshipId);
  const rows = await db<{ id: string; status: ApplicationStatus; created_at: Date; updated_at: Date; athlete_id: string; name: string; sport: string; school: string }[]>`
    SELECT a.id, a.status, a.created_at, a.updated_at, u.id AS athlete_id,
           COALESCE(NULLIF(btrim(concat_ws(' ', up.first_name, up.last_name)), ''), u.display_name) AS name,
           COALESCE(ap.sport, '') AS sport, COALESCE(ap.school, '') AS school
    FROM scholarship_applications a
    JOIN users u ON u.id = a.athlete_id
    LEFT JOIN user_profiles up ON up.user_id = u.id
    LEFT JOIN athlete_profiles ap ON ap.user_id = u.id
    WHERE a.scholarship_id = ${scholarshipId}
    ORDER BY (a.status = 'withdrawn'), a.created_at DESC, a.id`;
  return {
    items: rows.map((r) => ({
      id: r.id,
      status: r.status,
      appliedAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
      athlete: { id: r.athlete_id, displayName: r.name, sport: r.sport, school: r.school },
    })),
  };
}

const STATUS_PHRASE: Record<"under_review" | "accepted" | "rejected", string> = {
  under_review: "is now under review",
  accepted: "was accepted",
  rejected: "was not selected",
};

/** Moves an application between under review, accepted and not selected, and tells the athlete. */
export async function setApplicationStatus(
  user: PublicUser,
  applicationId: string,
  status: "under_review" | "accepted" | "rejected",
  meta: Partial<RequestMeta> = {},
  dbArg?: Db,
): Promise<ApplicantView["status"]> {
  const db = dbArg ?? (await getDb());
  const admin = hasRole(user, ADMIN_ROLE);
  const [a] = await db<{ id: string; status: ApplicationStatus; athlete_id: string; scholarship_id: string; name: string }[]>`
    SELECT a.id, a.status, a.athlete_id, a.scholarship_id, s.name
    FROM scholarship_applications a JOIN scholarships s ON s.id = a.scholarship_id
    WHERE a.id = ${applicationId} AND (${admin} OR ${MINE(db, user.id)})`;
  if (!a) throw new ScholarshipError(404, "not_found", "Application not found.");
  if (a.status === "withdrawn") throw new ScholarshipError(409, "withdrawn", "The athlete withdrew this application.");
  if (a.status === status) return status; // nothing changed, so nobody is notified twice
  await db`UPDATE scholarship_applications SET status = ${status}, updated_at = ${new Date()} WHERE id = ${applicationId}`;
  await audit("scholarship.application_status", { userId: user.id, ...meta, detail: { applicationId, status } }, db);
  await notify(a.athlete_id, { category: "scholarship", title: "Application update", message: `Your application to ${a.name} ${STATUS_PHRASE[status]}.`, link: "/scholarships" }, db);
  return status;
}

/* ------------------------------------------------------------------ edit and delete */

const CHANGE_LABEL: Record<string, string> = {
  name: "the name", sport: "the sport", coverage: "the coverage", details: "the details", eligibility: "the requirements", deadline: "the deadline",
};

/**
 * Changes a scholarship's name, sport, coverage, details, requirements or deadline. Only the poster (or an
 * admin) can; the university, who posted it and whether it is open are not changed here. Anyone who has
 * applied (and wasn't turned down or didn't withdraw) is told what changed. Saving without any change does nothing.
 */
export async function updateScholarship(user: PublicUser, id: string, input: ScholarshipInput, meta: Partial<RequestMeta> = {}, dbArg?: Db): Promise<ScholarshipView> {
  const db = dbArg ?? (await getDb());
  await ownedScholarship(db, user, id);
  const [cur] = await db<{ name: string; university: string; sport: string; coverage: string; details: string; eligibility: string[]; deadline: string }[]>`
    SELECT name, university, sport, coverage, details, eligibility, to_char(deadline, 'YYYY-MM-DD') AS deadline FROM scholarships WHERE id = ${id}`;
  if (!cur) throw new ScholarshipError(404, "not_found", "Scholarship not found.");
  const c = clean(input, cur.deadline);

  const before = { ...cur, eligibility: Array.isArray(cur.eligibility) ? cur.eligibility : [] };
  const changed = (["name", "sport", "coverage", "details", "eligibility", "deadline"] as const).filter((k) =>
    k === "eligibility" ? JSON.stringify(before.eligibility) !== JSON.stringify(c.eligibility) : before[k] !== c[k]);

  if (changed.length > 0) {
    await db`
      UPDATE scholarships SET name = ${c.name}, sport = ${c.sport}, coverage = ${c.coverage}, details = ${c.details},
             eligibility = ${db.json(c.eligibility)}, deadline = ${c.deadline}::date, updated_at = ${new Date()}
      WHERE id = ${id}`;
    await audit("scholarship.updated", { userId: user.id, ...meta, detail: { scholarshipId: id, changed } }, db);
    const people = await db<{ athlete_id: string }[]>`
      SELECT athlete_id FROM scholarship_applications WHERE scholarship_id = ${id} AND status IN ('submitted', 'under_review', 'accepted')`;
    const what = changed.map((k) => CHANGE_LABEL[k]).join(", ");
    for (const p of people)
      await notify(p.athlete_id, { category: "scholarship", title: "Scholarship updated", message: `${cur.university} changed ${what} of ${c.name}. Check the scholarship for the latest details.`, link: "/scholarships" }, db);
  }
  const [row] = await db<Row[]>`${SELECT(db, user.id)} WHERE s.id = ${id}`;
  return toView(row as Row);
}

/**
 * Deletes a scholarship nobody has applied to. Once anyone has applied (even if they withdrew) it can't be
 * deleted, because that would erase the athletes' application records; close it instead. Only the poster (or an admin).
 */
export async function deleteScholarship(user: PublicUser, id: string, meta: Partial<RequestMeta> = {}, dbArg?: Db): Promise<{ deleted: true }> {
  const db = dbArg ?? (await getDb());
  const s = await ownedScholarship(db, user, id);
  await db.begin(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    // Lock the scholarship first: an athlete applying at the same moment either lands before this check (and blocks the delete) or is refused.
    const [locked] = await tx`SELECT id FROM scholarships WHERE id = ${id} FOR UPDATE`;
    if (!locked) throw new ScholarshipError(404, "not_found", "Scholarship not found.");
    const [c] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM scholarship_applications WHERE scholarship_id = ${id}`;
    const n = c?.n ?? 0;
    if (n > 0)
      throw new ScholarshipError(409, "has_applications", `${n} athlete${n === 1 ? " has" : "s have"} applied to this scholarship, so it can't be deleted. Close it instead to stop new applications and keep their records.`);
    await tx`DELETE FROM scholarships WHERE id = ${id}`;
    await audit("scholarship.deleted", { userId: user.id, ...meta, detail: { scholarshipId: id, name: s.name } }, tx);
  });
  return { deleted: true };
}
