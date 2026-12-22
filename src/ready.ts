/**
 * Which cards wait on Greg. No Node imports: the page's browser code uses it.
 *
 * A card waits while it is open, and again when its PR is checked and ready to
 * merge (D35). One piece of work has one card, so the card that started the
 * work comes back; there is no second card for the merge.
 */
import type { QueueItem } from "./queue";

type Card = Pick<QueueItem, "status"> & Partial<Pick<QueueItem, "ready" | "readySha" | "landed" | "verified" | "dropped">>;

export function isReady(q: Card): boolean {
  return !!q.ready && !!q.readySha && !q.landed && !q.verified && !q.dropped && (q.status === "open" || q.status === "approved" || q.status === "redirected");
}

export const waitsOnGreg = (q: Card): boolean => q.status === "open" || isReady(q);

/** Since when it has waited on Greg: a returned card waits from its check, not from the day it was filed. */
export const waitingSince = (q: Card & Pick<QueueItem, "created">): string => (isReady(q) ? q.ready!.split(" ")[0]! : q.created);
