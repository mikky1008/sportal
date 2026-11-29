// Browser client for scholarship proposals (server/scholarship-proposals.server.ts).
// Every function resolves to an ApiResult and never throws. Routes used:
//   POST /api/scholarship-proposals                      coach proposes
//   GET  /api/scholarship-proposals/mine                 coach's proposals
//   GET  /api/scholarship-proposals/athlete/:id          coach's live proposal for one athlete
//   POST /api/scholarship-proposals/:id/cancel | send    coach
//   GET  /api/rep/scholarship-proposals                  school representative's list
//   POST /api/rep/scholarship-proposals/:id/decision     school representative approves / declines
//   GET  /api/athletes/me/invitations                    athlete's invitations
//   POST /api/athletes/me/invitations/:id/respond        athlete accepts / declines

import { apiRequest } from "@/auth/authClient";

export type ProposalStatus = "pending" | "approved" | "declined" | "sent" | "accepted" | "athlete_declined" | "cancelled" | "expired";

export interface Proposal {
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

export interface ProposalDraft {
  athleteId: string;
  scholarshipId?: string;
  name?: string;
  sport?: string;
  coverage?: string;
  details?: string;
  reason: string;
}

export const createProposal = (b: ProposalDraft) => apiRequest<{ proposal: Proposal }>("/api/scholarship-proposals", { method: "POST", body: b });
export const fetchMyProposals = (signal?: AbortSignal) => apiRequest<{ items: Proposal[] }>("/api/scholarship-proposals/mine", signal ? { signal } : {});
export const fetchLiveProposal = (athleteId: string, signal?: AbortSignal) =>
  apiRequest<{ proposal: Proposal | null }>(`/api/scholarship-proposals/athlete/${encodeURIComponent(athleteId)}`, signal ? { signal } : {});
export const cancelProposal = (id: string) => apiRequest<{ status: ProposalStatus }>(`/api/scholarship-proposals/${encodeURIComponent(id)}/cancel`, { method: "POST", body: {} });
export const sendProposal = (id: string, message: string) => apiRequest<{ proposal: Proposal }>(`/api/scholarship-proposals/${encodeURIComponent(id)}/send`, { method: "POST", body: { message } });

export const fetchRepProposals = (status: ProposalStatus | "all", signal?: AbortSignal) =>
  apiRequest<{ items: Proposal[]; counts: Record<string, number> }>(`/api/rep/scholarship-proposals?status=${status}`, signal ? { signal } : {});
export const decideProposal = (id: string, b: { decision: "approve" | "decline"; note?: string; coverage?: string }) =>
  apiRequest<{ proposal: Proposal }>(`/api/rep/scholarship-proposals/${encodeURIComponent(id)}/decision`, { method: "POST", body: b });

export const fetchInvitations = (signal?: AbortSignal) => apiRequest<{ items: Proposal[] }>("/api/athletes/me/invitations", signal ? { signal } : {});
export const respondToInvitation = (id: string, decision: "accept" | "decline") =>
  apiRequest<{ status: ProposalStatus; applied: boolean }>(`/api/athletes/me/invitations/${encodeURIComponent(id)}/respond`, { method: "POST", body: { decision } });

/** What each status means, in the words the person reading it needs. */
export const STATUS_LABEL: Record<ProposalStatus, string> = {
  pending: "Waiting for your school",
  approved: "Approved: ready to send",
  declined: "Declined by your school",
  sent: "Sent to the student",
  accepted: "Student accepted",
  athlete_declined: "Student declined",
  cancelled: "Cancelled",
  expired: "Expired",
};

export const STATUS_TONE: Record<ProposalStatus, "default" | "primary" | "gold" | "success" | "warning"> = {
  pending: "warning", approved: "success", declined: "default", sent: "primary", accepted: "success", athlete_declined: "default", cancelled: "default", expired: "default",
};
