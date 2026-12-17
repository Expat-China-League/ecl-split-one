// Shared across a verified batch. Leave room for persistence and the route response.
export const VERIFIED_READ_BUDGET_MS = 90_000;

export type VerifiedReadOptions = {
  deadline?: number;
  signal?: AbortSignal;
  attempt?: { id: string; startedAt: Date; key: string };
};

export function verifiedDeadline() {
  return Date.now() + VERIFIED_READ_BUDGET_MS;
}

export function canStartVerifiedRead(deadline: number, signal?: AbortSignal) {
  return !signal?.aborted && deadline - Date.now() > 1_000;
}

export class DeferredVerifiedRead extends Error {
  constructor(readonly retryAt: Date) {
    super("Verified refresh is still pending.");
  }
}
