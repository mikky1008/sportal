import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { GraduationCap } from "lucide-react";
import { btn } from "@/components/common";
import { StatusPill, Terms, prettyDate } from "@/components/proposal-parts";
import { fetchInvitations, respondToInvitation, type Proposal } from "@/lib/proposalsApi";

/**
 * Personal scholarship invitations for the signed-in athlete. A coach proposed it, the school's representative
 * approved it, and the coach sent it. It is an invitation, not a guaranteed award: the school decides.
 * Accepting an invitation for a posted scholarship also files the application for it.
 */
export function Invitations({ onChanged }: { onChanged?: () => void }) {
  const [items, setItems] = useState<Proposal[]>([]);
  const [busy, setBusy] = useState("");

  const load = useCallback(async (signal?: AbortSignal) => {
    const r = await fetchInvitations(signal);
    if (!signal?.aborted && r.ok) setItems(r.data.items);
  }, []);
  useEffect(() => { const c = new AbortController(); void load(c.signal); return () => c.abort(); }, [load]);

  const respond = async (p: Proposal, decision: "accept" | "decline") => {
    if (busy) return;
    setBusy(p.id);
    const r = await respondToInvitation(p.id, decision);
    setBusy("");
    if (!r.ok) { toast.error(r.message || "Could not save your answer."); void load(); return; }
    toast.success(decision === "accept" ? "Invitation accepted" : "Invitation declined", decision === "accept" ? { description: `${p.university} was told.` } : {});
    void load();
    onChanged?.();
  };

  if (items.length === 0) return null;
  return (
    <section aria-label="Scholarship invitations" className="mb-6 flex flex-col gap-3">
      <h2 className="flex items-center gap-2 text-lg font-bold"><GraduationCap className="h-5 w-5" /> Invitations for you</h2>
      <ul className="grid gap-3 md:grid-cols-2">
        {items.map((p) => (
          <li key={p.id} className="flex flex-col gap-3 rounded-2xl border bg-card p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <p className="font-semibold">Scholarship invitation from {p.university}</p>
                <p className="text-xs text-muted-foreground">Coach {p.coach.name}{p.sentAt ? ` · ${prettyDate(p.sentAt)}` : ""}</p>
              </div>
              {p.status !== "sent" && <StatusPill status={p.status} label={p.status === "accepted" ? "You accepted" : "You declined"} />}
            </div>
            <Terms p={p} />
            {p.coachMessage && <p className="whitespace-pre-line rounded-xl border p-3 text-sm">“{p.coachMessage}”</p>}
            {p.status === "sent" && (
              <>
                <div className="flex flex-wrap gap-2">
                  <button onClick={() => void respond(p, "accept")} disabled={!!busy} className={btn.primary}>Accept</button>
                  <button onClick={() => void respond(p, "decline")} disabled={!!busy} className={btn.secondary}>Decline</button>
                </div>
                <p className="text-xs text-muted-foreground">This is an invitation, not a guaranteed award. {p.university} makes the final decision. Answer by {prettyDate(p.expiresAt)}.</p>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
