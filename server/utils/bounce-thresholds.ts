/**
 * Soft-bounce escalation thresholds — single source of truth.
 *
 * Audit Wave-7 finding F10 (2026-05-05): mailgun/sendgrid/ses webhooks
 * literally hard-coded `>= 3` while brain-queue-worker used a constant of 5,
 * causing inconsistent suppression behavior between webhook-driven and
 * worker-driven escalation paths. Importing the same constant everywhere
 * prevents that drift.
 *
 * 5 is the chosen value — three transient 4xx failures are too few in
 * practice (greylisting + ESP throttling regularly produce 3-4 transients
 * for a healthy address). The brain-side path settled on 5 after live
 * tuning; we converge the webhook handlers onto the same number.
 */
export const SOFT_BOUNCE_ESCALATION_THRESHOLD = 5;
