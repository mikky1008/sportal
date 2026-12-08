import { format, parseISO } from "date-fns";
import { Pill } from "@/components/common";
import { STATUS_LABEL, STATUS_TONE, type Proposal, type ProposalStatus } from "@/lib/proposalsApi";

export const prettyDate = (iso: string | null) => {
  if (!iso) return "";
  try { return format(parseISO(iso), "MMM d, yyyy"); } catch { return iso; }
};

export function StatusPill({ status, label }: { status: ProposalStatus; label?: string }) {
  return <Pill tone={STATUS_TONE[status]}>{label ?? STATUS_LABEL[status]}</Pill>;
}

/** The scholarship terms, as approved by the school. Shown the same way to everyone who sees them. */
export function Terms({ p }: { p: Pick<Proposal, "name" | "sport" | "coverage" | "details"> }) {
  return (
    <div className="rounded-xl bg-muted/60 p-3 text-sm">
      <p className="font-semibold">{p.name}</p>
      <p className="text-muted-foreground">{[p.sport, p.coverage].filter(Boolean).join(" · ")}</p>
      {p.details && <p className="mt-1.5 whitespace-pre-line text-muted-foreground">{p.details}</p>}
    </div>
  );
}
