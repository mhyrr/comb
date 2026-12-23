/**
 * Why Greg said Not now, when he taps a reason (D38). Optional: a blank says
 * nothing. No Node imports: the page's browser code uses it too.
 */
export const NO_REASONS = {
  overtaken: { label: "Overtaken", hint: "Already done, already in hand, or out of date" },
  direction: { label: "Not my direction", hint: "Fine work, but not where this is going" },
  bad: { label: "Bad idea", hint: "Should not be done, now or later" },
} as const;
export type NoReason = keyof typeof NO_REASONS;

export const isNoReason = (v: unknown): v is NoReason => typeof v === "string" && Object.hasOwn(NO_REASONS, v);

/** What an answer's reason reads as: the tapped reason, then what he typed. Null when he gave neither. */
export function reasonOf(a: { noWhy: NoReason | null; note: string | null }): string | null {
  return [a.noWhy && `${NO_REASONS[a.noWhy].label}.`, a.note].filter(Boolean).join(" ") || null;
}
