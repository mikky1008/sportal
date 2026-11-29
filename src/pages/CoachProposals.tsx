import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Send } from "lucide-react";
import { CoachLayout } from "@/layouts/CoachLayout";
import { Link } from "@/router-compat";
import { Card, EmptyState, PageHeader, btn } from "@/components/common";
import { Modal } from "@/components/listings";
import { StatusPill, Terms, prettyDate } from "@/components/proposal-parts";
import { cancelProposal, fetchMyProposals, sendProposal, type Proposal } from "@/lib/proposalsApi";
import { cn } from "@/lib/utils";

/**
 * The coach's scholarship proposals and where each one stands. When the school's representative approves one,
 * it shows here with a Send button: nothing reaches the student until the coach presses it.
 */
function SendDialog({ p, onClose, onSent }: { p: Proposal | null; onClose: () => void; onSent: () => void }) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { setMessage(""); setError(""); }, [p?.id]);
  const send = async () => {
    if (!p || busy) return;
    setBusy(true); setError("");
    const r = await sendProposal(p.id, message);
    setBusy(false);
    if (!r.ok) { setError(r.message || "Could not send."); return; }
    toast.success("Invitation sent", { description: `${p.athlete.name} will see it under Scholarships.` });
    onSent();
  };
  return (
    <Modal open={!!p} onClose={onClose} title="Send scholarship invitation">
      {p && (
        <div className="flex flex-col gap-4">
          <p className="text-sm text-muted-foreground">Your school approved this for <b className="text-foreground">{p.athlete.name}</b>. The terms are fixed; you can add a personal message.</p>
          <Terms p={p} />
          {p.decisionNote && <p className="rounded-xl bg-muted/60 p-3 text-sm"><b>Note from the school:</b> {p.decisionNote}</p>}
          <label className="flex flex-col gap-1.5 text-sm font-medium">Personal message (optional)
            <textarea rows={4} maxLength={1000} value={message} onChange={(e) => setMessage(e.target.value)} placeholder={`Hi ${p.athlete.name.split(" ")[0]}, I'd like to invite you…`}
              className="w-full rounded-xl border bg-card px-3 py-2.5 text-sm font-normal outline-none focus:border-primary" />
          </label>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <button onClick={() => void send()} disabled={busy} className={btn.primary}><Send className="h-4 w-4" /> {busy ? "Sending…" : "Send to student"}</button>
        </div>
      )}
    </Modal>
  );
}

function CoachProposals() {
  const [items, setItems] = useState<Proposal[] | null>(null);
  const [error, setError] = useState("");
  const [sending, setSending] = useState<Proposal | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    const r = await fetchMyProposals(signal);
    if (signal?.aborted) return;
    if (r.ok) { setItems(r.data.items); setError(""); } else setError(r.message);
  }, []);
  useEffect(() => { const c = new AbortController(); void load(c.signal); return () => c.abort(); }, [load]);

  const cancel = async (p: Proposal) => {
    const r = await cancelProposal(p.id);
    if (!r.ok) return void toast.error(r.message || "Could not cancel.");
    void load();
  };

  const active = (items ?? []).filter((p) => ["approved", "pending", "sent"].includes(p.status));
  const past = (items ?? []).filter((p) => !["approved", "pending", "sent"].includes(p.status));
  const ordered = [...active.filter((p) => p.status === "approved"), ...active.filter((p) => p.status !== "approved")];

  const row = (p: Proposal) => (
    <li key={p.id} className={cn("flex flex-col gap-3 rounded-2xl border bg-card p-4", p.status === "approved" && "border-success/50 ring-1 ring-success/20")}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <Link to="/recruiting/$athleteId" params={{ athleteId: p.athlete.id }} search={{ tab: undefined, thread: undefined }} className="font-semibold hover:underline">{p.athlete.name}</Link>
          <p className="text-xs text-muted-foreground">{[p.athlete.sport, p.athlete.school].filter(Boolean).join(" · ")} · proposed {prettyDate(p.createdAt)}</p>
        </div>
        <StatusPill status={p.status} />
      </div>
      <Terms p={p} />
      {p.status === "declined" && p.decisionNote && <p className="text-sm text-muted-foreground"><b>School's reason:</b> {p.decisionNote}</p>}
      {p.status === "approved" && p.decisionNote && <p className="text-sm text-muted-foreground"><b>School's note:</b> {p.decisionNote}</p>}
      {p.status === "sent" && <p className="text-xs text-muted-foreground">Sent {prettyDate(p.sentAt)}. It expires {prettyDate(p.expiresAt)} if the student doesn't answer.</p>}
      <div className="flex flex-wrap gap-2">
        {p.status === "approved" && <button onClick={() => setSending(p)} className={btn.primary}><Send className="h-4 w-4" /> Send to student</button>}
        {(p.status === "pending" || p.status === "approved") && <button onClick={() => void cancel(p)} className={btn.secondary}>Cancel</button>}
      </div>
    </li>
  );

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Scholarship proposals" subtitle="Recommend a student you scouted. Your school approves first, then you send it." />
      {error && <p className="text-sm text-destructive">{error}</p>}
      {items === null && !error && <p className="py-8 text-center text-sm text-muted-foreground">Loading…</p>}
      {items && items.length === 0 && <EmptyState message="No proposals yet. Open an athlete in Discovery and choose “Recommend for scholarship”." />}
      {ordered.length > 0 && <Card title="In progress"><ul className="flex flex-col gap-3">{ordered.map(row)}</ul></Card>}
      {past.length > 0 && <Card title="Past"><ul className="flex flex-col gap-3">{past.map(row)}</ul></Card>}
      <SendDialog p={sending} onClose={() => setSending(null)} onSent={() => { setSending(null); void load(); }} />
    </div>
  );
}

export default function CoachProposalsPage() {
  return <CoachLayout><CoachProposals /></CoachLayout>;
}
