import { useCallback, useEffect, useState } from "react";
import { Redirect } from "react-router-dom";
import { toast } from "sonner";
import { Page } from "@/components/Page";
import { Card, EmptyState, PageHeader, btn } from "@/components/common";
import { Modal } from "@/components/listings";
import { StatusPill, Terms, prettyDate } from "@/components/proposal-parts";
import { useAuth } from "@/auth/AuthContext";
import { homePathFor, primaryRole } from "@/lib/roles";
import { decideProposal, fetchRepProposals, type Proposal, type ProposalStatus } from "@/lib/proposalsApi";
import { cn } from "@/lib/utils";

/**
 * SCHOOL REPRESENTATIVE: scholarship proposals from the school's coaches (route: /rep/proposals).
 * Approving can adjust the coverage; after that the terms are locked and the coach presses Send. Declining needs a reason.
 */
const TABS: { value: ProposalStatus | "all"; label: string }[] = [
  { value: "pending", label: "Waiting" },
  { value: "approved", label: "Approved" },
  { value: "sent", label: "Sent" },
  { value: "accepted", label: "Accepted" },
  { value: "declined", label: "Declined" },
  { value: "all", label: "All" },
];

const field = "w-full rounded-xl border bg-card px-3 py-2.5 text-sm font-normal outline-none focus:border-primary";

function DecideDialog({ p, onClose, onDone }: { p: Proposal | null; onClose: () => void; onDone: () => void }) {
  const [step, setStep] = useState<"view" | "decline">("view");
  const [coverage, setCoverage] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { setStep("view"); setCoverage(p?.coverage ?? ""); setNote(""); setError(""); }, [p?.id, p?.coverage]);

  const decide = async (decision: "approve" | "decline") => {
    if (!p || busy) return;
    if (decision === "decline" && !note.trim()) { setError("Give the coach a short reason."); return; }
    setBusy(true); setError("");
    const r = await decideProposal(p.id, decision === "approve" ? { decision, note, coverage } : { decision, note });
    setBusy(false);
    if (!r.ok) { setError(r.message || "Could not save the decision."); return; }
    toast.success(decision === "approve" ? "Approved. The coach can now send it." : "Declined. The coach was told why.");
    onDone();
  };

  return (
    <Modal open={!!p} onClose={onClose} title="Scholarship proposal">
      {p && (
        <div className="flex flex-col gap-4">
          <div>
            <p className="font-semibold">{p.athlete.name}</p>
            <p className="text-sm text-muted-foreground">{[p.athlete.sport, p.athlete.school].filter(Boolean).join(" · ") || "Profile not set up yet"} · proposed by {p.coach.name}</p>
          </div>
          <Terms p={p} />
          <div className="rounded-xl border p-3 text-sm"><p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Coach's reason</p><p className="mt-1 whitespace-pre-line">{p.reason}</p></div>
          {p.status === "pending" ? (
            step === "view" ? (
              <>
                <label className="flex flex-col gap-1.5 text-sm font-medium">Coverage (you can change it before approving)
                  <input maxLength={120} value={coverage} onChange={(e) => setCoverage(e.target.value)} className={field} /></label>
                <label className="flex flex-col gap-1.5 text-sm font-medium">Note to the coach (optional)
                  <textarea rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} className={field} /></label>
                {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
                <div className="flex flex-wrap gap-2">
                  <button onClick={() => void decide("approve")} disabled={busy} className={btn.primary}>{busy ? "Saving…" : "Approve"}</button>
                  <button onClick={() => { setStep("decline"); setNote(""); }} disabled={busy} className={btn.secondary}>Decline…</button>
                </div>
                <p className="text-xs text-muted-foreground">After you approve, the terms are locked. The student sees nothing until the coach presses Send.</p>
              </>
            ) : (
              <>
                <label className="flex flex-col gap-1.5 text-sm font-medium">Reason (the coach will read this)
                  <textarea rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} className={field} /></label>
                {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
                <div className="flex flex-wrap gap-2">
                  <button onClick={() => void decide("decline")} disabled={busy} className={btn.primary}>{busy ? "Saving…" : "Decline proposal"}</button>
                  <button onClick={() => setStep("view")} disabled={busy} className={btn.secondary}>Back</button>
                </div>
              </>
            )
          ) : (
            <p className="text-sm text-muted-foreground">{p.decisionNote ? `Your note: ${p.decisionNote}` : "No note."}</p>
          )}
        </div>
      )}
    </Modal>
  );
}

function RepProposals() {
  const [tab, setTab] = useState<ProposalStatus | "all">("pending");
  const [items, setItems] = useState<Proposal[] | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [error, setError] = useState("");
  const [open, setOpen] = useState<Proposal | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    const r = await fetchRepProposals(tab, signal);
    if (signal?.aborted) return;
    if (r.ok) { setItems(r.data.items); setCounts(r.data.counts); setError(""); } else setError(r.message);
  }, [tab]);
  useEffect(() => { setItems(null); const c = new AbortController(); void load(c.signal); return () => c.abort(); }, [load]);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Scholarship proposals" subtitle="Coaches at your school recommend students. Approve to let the coach send the invitation." />
      <div role="tablist" aria-label="Status" className="flex gap-2 overflow-x-auto pb-1">
        {TABS.map((t) => (
          <button key={t.value} role="tab" aria-selected={tab === t.value} onClick={() => setTab(t.value)}
            className={cn("whitespace-nowrap rounded-full border px-4 py-2 text-sm font-semibold", tab === t.value ? "border-primary bg-primary text-primary-foreground" : "bg-card text-muted-foreground hover:bg-muted")}>
            {t.label}{t.value !== "all" && counts[t.value] ? ` (${counts[t.value]})` : ""}
          </button>
        ))}
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {items === null && !error && <p className="py-8 text-center text-sm text-muted-foreground">Loading…</p>}
      {items && items.length === 0 && <EmptyState message={tab === "pending" ? "Nothing waiting for your decision." : "Nothing here."} />}
      {items && items.length > 0 && (
        <Card title="Proposals">
          <ul className="flex flex-col gap-3">
            {items.map((p) => (
              <li key={p.id}>
                <button onClick={() => setOpen(p)} className="flex w-full flex-col gap-1.5 rounded-2xl border bg-card p-4 text-left transition hover:border-primary">
                  <span className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">{p.athlete.name}</span>
                    <StatusPill status={p.status} label={{ pending: "Needs your decision", approved: "Approved", declined: "Declined", sent: "Sent to student", accepted: "Student accepted", athlete_declined: "Student declined", cancelled: "Cancelled", expired: "Expired" }[p.status]} />
                  </span>
                  <span className="text-sm text-muted-foreground">{p.name}{p.coverage ? ` · ${p.coverage}` : ""}</span>
                  <span className="text-xs text-muted-foreground">From {p.coach.name} · {prettyDate(p.createdAt)}</span>
                </button>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <DecideDialog p={open} onClose={() => setOpen(null)} onDone={() => { setOpen(null); void load(); }} />
    </div>
  );
}

export default function RepProposalsPage() {
  const { user } = useAuth();
  if (user && primaryRole(user.roles) !== "university_representative") return <Redirect to={homePathFor(user.roles)} />;
  return <Page title="Scholarship proposals"><RepProposals /></Page>;
}
