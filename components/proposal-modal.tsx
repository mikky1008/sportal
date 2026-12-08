import { useEffect, useState } from "react";
import { Modal } from "@/components/listings";
import { btn } from "@/components/common";
import { sports } from "@/lib/sports";
import { listScholarships, type ScholarshipView } from "@/lib/scholarshipsApi";
import { createProposal, type Proposal } from "@/lib/proposalsApi";
import { cn } from "@/lib/utils";

const field = "w-full rounded-xl border bg-card px-3 py-2.5 text-sm outline-none focus:border-primary";

/**
 * A coach recommends one student for a scholarship. Nothing reaches the student at this point: the school's
 * representative reviews it first, and the coach presses Send only after it is approved.
 */
export function ProposalModal({ open, onClose, athleteId, athleteName, school, onCreated }: {
  open: boolean; onClose: () => void; athleteId: string; athleteName: string; school: string; onCreated: (p: Proposal) => void;
}) {
  const [mode, setMode] = useState<"posted" | "custom">("posted");
  const [posted, setPosted] = useState<ScholarshipView[]>([]);
  const [scholarshipId, setScholarshipId] = useState("");
  const [name, setName] = useState("");
  const [sport, setSport] = useState(sports[0]?.name ?? "");
  const [coverage, setCoverage] = useState("");
  const [details, setDetails] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setError(""); setReason("");
    let live = true;
    void listScholarships().then((r) => {
      if (!live || !r.ok) return;
      const mine = r.data.items.filter((s) => s.isOpen && s.university.trim().toLowerCase() === school.trim().toLowerCase());
      setPosted(mine);
      setScholarshipId(mine[0]?.id ?? "");
      setMode(mine.length ? "posted" : "custom");
    });
    return () => { live = false; };
  }, [open, school]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    const body = mode === "posted"
      ? { athleteId, scholarshipId, reason }
      : { athleteId, name, sport, coverage, details, reason };
    const r = await createProposal(body);
    setBusy(false);
    if (!r.ok) { setError(r.message || "Could not send the proposal."); return; }
    onCreated(r.data.proposal);
  };

  return (
    <Modal open={open} onClose={onClose} title="Recommend for scholarship">
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          You are recommending <b className="text-foreground">{athleteName}</b> to {school}. Your school's representative reviews it first.
          {" "}<b className="text-foreground">The student sees nothing until it is approved and you press Send.</b>
        </p>

        <div role="tablist" aria-label="Kind of scholarship" className="flex gap-1 rounded-xl bg-muted p-1 text-sm font-semibold">
          {([["posted", "Posted scholarship"], ["custom", "Custom scholarship"]] as const).map(([v, label]) => (
            <button key={v} type="button" role="tab" aria-selected={mode === v} onClick={() => setMode(v)}
              className={cn("flex-1 rounded-lg px-3 py-2 transition", mode === v ? "bg-card shadow-sm" : "text-muted-foreground")}>{label}</button>
          ))}
        </div>

        {mode === "posted" ? (
          posted.length ? (
            <label className="flex flex-col gap-1.5 text-sm font-medium">
              Scholarship
              <select value={scholarshipId} onChange={(e) => setScholarshipId(e.target.value)} className={field}>
                {posted.map((s) => <option key={s.id} value={s.id}>{s.name}{s.coverage ? ` · ${s.coverage}` : ""}</option>)}
              </select>
            </label>
          ) : <p className="rounded-xl bg-muted p-3 text-sm text-muted-foreground">Your school has no open scholarships right now. Use a custom one.</p>
        ) : (
          <>
            <label className="flex flex-col gap-1.5 text-sm font-medium">Name
              <input required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Varsity Basketball Grant" className={field} /></label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5 text-sm font-medium">Sport
                <select value={sport} onChange={(e) => setSport(e.target.value)} className={field}>{sports.map((s) => <option key={s.id}>{s.name}</option>)}</select></label>
              <label className="flex flex-col gap-1.5 text-sm font-medium">Coverage
                <input maxLength={120} value={coverage} onChange={(e) => setCoverage(e.target.value)} placeholder="e.g. 50% tuition" className={field} /></label>
            </div>
            <label className="flex flex-col gap-1.5 text-sm font-medium">Details (optional)
              <textarea rows={3} maxLength={2000} value={details} onChange={(e) => setDetails(e.target.value)} className={field} /></label>
          </>
        )}

        <label className="flex flex-col gap-1.5 text-sm font-medium">Why this student?
          <textarea required minLength={10} maxLength={1000} rows={4} value={reason} onChange={(e) => setReason(e.target.value)}
            placeholder="What you saw: results, consistency, character. The representative reads this." className={field} />
        </label>

        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <button type="submit" disabled={busy || (mode === "posted" && !scholarshipId)} className={btn.primary}>{busy ? "Sending…" : "Send to my school for review"}</button>
      </form>
    </Modal>
  );
}
