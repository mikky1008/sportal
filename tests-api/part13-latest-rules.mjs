// Covers the newest rules end to end over HTTP: Coach-Verified-only rankings, end conversation + 30-day cooldown,
// reporting a coach, removed/suspended coaches losing access, and the scholarship proposal flow.
// Run against a THROWAWAY Postgres only (edits roles/rows by SQL). API on :8799 started with ADMIN_EMAIL / ADMIN_PASSWORD.
import { execSync } from "node:child_process";
import { approvedRep, adminToken } from "./_rep.mjs";
const B = "http://localhost:8799";
const j = async (m, p, t, b) => { const r = await fetch(B + p, { method: m, headers: { ...(t ? { authorization: "Bearer " + t } : {}), ...(b ? { "content-type": "application/json" } : {}) }, body: b ? JSON.stringify(b) : undefined }); let d = null; try { d = await r.json(); } catch { /* none */ } return { s: r.status, d }; };
const sql = (q) => execSync(`su postgres -c "psql -h /tmp -p 5544 -d sportal -tA -c \\"${q}\\""`).toString().trim();
let pass = 0, fail = 0; const t = (n, c, x) => { c ? (pass++, console.log("PASS", n)) : (fail++, console.log("FAIL", n, JSON.stringify(x)?.slice(0, 300))); };
sql("DELETE FROM signup_attempts");
const ts = Date.now(); const pw = { password: "Passw0rd!long1", confirmPassword: "Passw0rd!long1" };
const SCHOOL = "Rules University " + ts;

const rep = await approvedRep(j, { ...pw, accountType: "university_representative", firstName: "Rex", lastName: "Rules", email: `rex${ts}@t.ph`, university: SCHOOL, designation: "Athletics Director" });
t("rep is approved and signed in", !!rep.d?.token, rep);
const adm = await adminToken(j);

const athlete = async (first) => {
  const r = await j("POST", "/api/auth/register", null, { ...pw, accountType: "student_athlete", firstName: first, lastName: "Rules" + ts, email: `${first.toLowerCase()}${ts}@t.ph` });
  await j("PUT", "/api/athletes/me/profile", r.d.token, { firstName: first, lastName: "Rules" + ts, sport: "Basketball", position: "Guard", school: "Some High", municipality: "Tubod", year: "Grade 12", heightCm: "180", weightKg: "70", bio: "Quick guard" });
  return { id: r.d.user.id, tok: r.d.token };
};
const coach = async (first) => {
  const r = await j("POST", "/api/auth/register", null, { ...pw, accountType: "coach", firstName: first, lastName: "Rules" + ts, email: `${first.toLowerCase()}${ts}@t.ph`, organization: SCHOOL, position: "Head coach", sport: "Basketball" });
  const tok = r.d?.token; const id = r.d?.user?.id;
  const prof = (await j("GET", "/api/coach/profile", tok)).d?.profile;
  await j("PUT", "/api/coach/profile", tok, { ...prof, organizationType: "University" });
  await j("POST", "/api/coach/verification/request", tok);
  const dec = await j("POST", `/api/rep/coach-requests/${id}/decision`, rep.d.token, { decision: "approve" });
  const l = await j("POST", "/api/auth/login", null, { identifier: `${first.toLowerCase()}${ts}@t.ph`, password: pw.password, remember: false });
  return { id, tok: l.d?.token, approved: dec.d?.ok };
};
const Ana = await athlete("Ana"), Ben = await athlete("Ben");
const Cora = await coach("Cora"), Cleo = await coach("Cleo");
t("coaches are verified by the rep", Cora.approved && Cleo.approved, [Cora, Cleo]);

// ---- rankings: only Coach-Verified sessions count
const sess = (tok, result, extra = {}) => j("POST", "/api/athletes/me/sessions", tok, { skill: "shooting", result, consistency: 80, source: "ai", ...extra });
for (const r of [80, 90, 85]) await sess(Ana.tok, r);
let rk = await j("GET", "/api/rankings?sport=Basketball&metric=Shooting%20Accuracy", Ana.tok);
t("three AI-assessed sessions do not rank an athlete", rk.d?.ok === true && !(rk.d?.rows ?? []).some((x) => x.athleteId === Ana.id) && (rk.d?.me?.row?.position ?? null) === null, rk.d?.me);
sql(`UPDATE practice_sessions SET status='coach_verified', verified_at=now() WHERE athlete_id='${Ana.id}'`);
rk = await j("GET", "/api/rankings?sport=Basketball&metric=Shooting%20Accuracy", Ana.tok);
t("the same sessions rank once a coach verified them", rk.d?.ok === true && rk.d?.me?.row?.position === 1, rk.d?.me);

// ---- inquiry -> accept -> messages -> end conversation -> cooldown
let r = await j("POST", "/api/recruiting/inquiries", Cora.tok, { athleteId: Ana.id, organization: SCHOOL, message: "We'd like to talk" });
t("verified coach sends an inquiry", r.s === 201, r);
const inq = r.d?.inquiry?.id;
r = await j("POST", `/api/recruiting/inquiries/${inq}/messages`, Cora.tok, { body: "hi" });
t("no messaging before the athlete accepts", r.s === 409, r);
await j("POST", `/api/recruiting/inquiries/${inq}/respond`, Ana.tok, { decision: "accepted" });
r = await j("POST", `/api/recruiting/inquiries/${inq}/messages`, Cora.tok, { body: "welcome" });
t("messaging works after accept", r.s === 201, r);
r = await j("POST", `/api/recruiting/inquiries/${inq}/end`, Cora.tok);
t("a coach cannot end the conversation (athlete only)", r.s >= 400, r);
r = await j("POST", `/api/reports`, Ana.tok, { athleteId: Cora.id, contentType: "coach_conduct", reason: "harassment", details: "too pushy" });
t("athlete reports the coach", r.s === 201 || r.s === 200, r);
r = await j("POST", `/api/reports`, Ana.tok, { athleteId: Cleo.id, contentType: "coach_conduct", reason: "spam" });
t("cannot report a coach who never contacted you", r.s === 404, r);
r = await j("POST", `/api/reports`, Cora.tok, { athleteId: Ana.id, contentType: "coach_conduct", reason: "spam" });
t("a coach cannot file a coach-conduct report", r.s === 403, r);
const list = await j("GET", "/api/admin/reports?type=coach_conduct", adm);
const rid = list.d?.items?.[0]?.id;
t("admin sees the coach report", !!rid, list.d);
const det = await j("GET", `/api/admin/reports/${rid}`, adm);
t("report carries the conversation", /welcome/.test(det.d?.report?.snapshot ?? ""), det.d?.report?.snapshot);
r = await j("POST", `/api/admin/reports/${rid}/resolve`, adm, { actions: ["remove_content"] });
t("remove_content is refused for a coach report", r.s === 400, r);
r = await j("POST", `/api/recruiting/inquiries/${inq}/end`, Ana.tok);
t("athlete ends the conversation", r.s === 200 && r.d?.inquiry?.status === "Declined", r);
r = await j("POST", `/api/recruiting/inquiries/${inq}/messages`, Cora.tok, { body: "still there?" });
t("coach cannot message after it ended", r.s === 409, r);
r = await j("POST", "/api/recruiting/inquiries", Cora.tok, { athleteId: Ana.id, organization: SCHOOL, message: "again" });
t("30-day cooldown before the coach can re-inquire", r.s === 409 && r.d?.code === "declined_recently", r);
sql(`UPDATE recruitment_inquiries SET updated_at = now() - interval '31 days'`);
r = await j("POST", "/api/recruiting/inquiries", Cora.tok, { athleteId: Ana.id, organization: SCHOOL, message: "again" });
t("after 30 days the coach can reach out again", r.s === 201, r);

// ---- a removed coach loses messaging and open inquiries
r = await j("POST", "/api/recruiting/inquiries", Cleo.tok, { athleteId: Ben.id, organization: SCHOOL, message: "hello Ben" });
const inq2 = r.d?.inquiry?.id;
await j("POST", `/api/recruiting/inquiries/${inq2}/respond`, Ben.tok, { decision: "accepted" });
r = await j("POST", `/api/rep/coaches/${Cleo.id}/affiliation`, rep.d.token, { action: "remove" });
t("rep removes the coach", r.d?.ok === true, r);
r = await j("POST", `/api/recruiting/inquiries/${inq2}/messages`, Cleo.tok, { body: "I'm still here" });
t("removed coach cannot message", r.s >= 400, r);
const inqs = await j("GET", "/api/recruiting/inquiries", Ben.tok);
t("their open conversation is closed for the athlete", inqs.d?.items?.find((x) => x.id === inq2)?.status === "Declined", inqs.d?.items);

// ---- scholarship proposals: coach -> rep -> coach sends -> athlete answers
r = await j("POST", "/api/scholarship-proposals", Cora.tok, { athleteId: Ben.id, name: "Coach's Pick", sport: "Basketball", coverage: "Half tuition", reason: "Great court vision at regionals" });
t("coach proposes a custom scholarship", r.s === 201, r);
const pid = r.d?.proposal?.id;
r = await j("POST", `/api/scholarship-proposals/${pid}/send`, Cora.tok, {});
t("cannot send before the rep approves", r.s === 409, r);
r = await j("GET", "/api/athletes/me/invitations", Ben.tok);
t("athlete sees nothing before it is sent", (r.d?.items ?? []).length === 0, r.d);
r = await j("POST", `/api/rep/scholarship-proposals/${pid}/decision`, rep.d.token, { decision: "decline" });
t("declining needs a note", r.s === 400, r);
r = await j("POST", `/api/rep/scholarship-proposals/${pid}/decision`, rep.d.token, { decision: "approve", coverage: "Full tuition" });
t("rep approves (and may edit coverage)", r.s === 200, r);
r = await j("POST", `/api/scholarship-proposals/${pid}/send`, Cora.tok, { message: "Welcome aboard" });
t("coach presses Send", r.s === 200, r);
r = await j("GET", "/api/athletes/me/invitations", Ben.tok);
t("athlete now sees the invitation with the rep's terms", r.d?.items?.[0]?.coverage === "Full tuition", r.d);
r = await j("POST", `/api/athletes/me/invitations/${pid}/respond`, Ben.tok, { decision: "accept" });
t("athlete accepts", r.s === 200, r);

// ---- suspending a coach cuts off their access
r = await j("POST", "/api/recruiting/inquiries", Cora.tok, { athleteId: Ben.id, organization: SCHOOL, message: "second chat" });
const inq3 = r.d?.inquiry?.id;
const found = await j("GET", `/api/admin/users?q=${encodeURIComponent(`cora${ts}@t.ph`)}`, adm);
r = await j("POST", `/api/admin/users/${Cora.id}/suspend`, adm, { reason: "test" });
t("admin suspends the coach", r.s === 200, r);
const after = await j("GET", "/api/recruiting/inquiries", Ben.tok);
t("the suspended coach's open inquiry is closed", after.d?.items?.find((x) => x.id === inq3)?.status === "Declined", after.d?.items);
const act = await j("GET", "/api/admin/monitoring/activity?limit=50", adm);
t("activity log describes new events in plain words", (act.d?.items ?? []).some((i) => /conversation with a coach/.test(i.description)) && !(act.d?.items ?? []).some((i) => /^recruiting\.|^scholarship_proposal/.test(i.description)), act.d?.items?.map((i) => i.description));

console.log(`\n${pass} passed, ${fail} failed`);
