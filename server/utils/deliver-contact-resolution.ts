/**
 * Deliver-intake contact resolution (Brain fix request 2026-07-01, Bug 1).
 *
 * Pre-fix, /api/v1/deliver and /api/v1/deliver/batch enqueued directly with
 * Brain's contactId. When the Brain→MailForge contact sync lagged a brand-new
 * signup (STEP0 welcome fires the instant a user registers), the contactId
 * did not exist yet, storage.createQueueItem threw its orphan-row guard, and
 * the outer catch converted that into a generic 500 {"error":"Delivery
 * failed"}. Bursts of these 500s tripped Brain's provider circuit breaker
 * (15 failures → total stop), blocking thousands of good emails per day and
 * producing whole-day outages (2026-06-25: zero send_queue rows).
 *
 * The fix — auto-upsert with a suppression guard, in this exact order:
 *   1. contactId exists            → use it (behavior unchanged from pre-fix).
 *   2. suppression list hit        → REJECT (409, permanent). Without this
 *      check first, auto-create would resurrect an unsubscribed/suppressed
 *      address as a fresh "active" contact and mail it — a GDPR/CAN-SPAM
 *      violation, not a bug fix.
 *   3. another contact already has → remap to that contact's id, unless its
 *      this email                    status/marketingStatus is unsendable
 *                                    (unsubscribed/blacklisted/complained/
 *                                    bounced/Blocked) → REJECT (409, permanent).
 *   4. genuinely new               → create a minimal contact row stamped
 *                                    sourceFile='brain_auto' (+ metadata
 *                                    autoCreatedBy/brainContactId for GDPR
 *                                    traceability) → enqueue normally.
 *
 * The pure decision function is separated from the storage orchestration so
 * the policy is unit-testable without a DB (script/test-deliver-auto-upsert.ts).
 */
import type { Contact, InsertContact, Suppression } from "@shared/schema";

/** Contact statuses that must never be re-enqueued via auto-resolution. */
export const UNSENDABLE_CONTACT_STATUSES = new Set([
  "unsubscribed",
  "blacklisted",
  "complained",
  "bounced",
]);

/** marketing_status values that must never be re-enqueued via auto-resolution. */
export const UNSENDABLE_MARKETING_STATUSES = new Set(["Blocked", "Unsubscribed"]);

export type ContactResolutionDecision =
  | { action: "use_existing"; contactId: number; remapped: boolean }
  | { action: "reject_suppressed"; reason: string }
  | { action: "reject_unsendable"; contactId: number; status: string }
  | { action: "create" };

/**
 * Pure policy: given lookup results, decide what the intake path must do.
 * MUST check suppression BEFORE considering creation — see module doc.
 */
export function decideContactResolution(input: {
  requestedContactId: number;
  contactById: Pick<Contact, "id"> | undefined;
  suppressionHit: Pick<Suppression, "reason"> | undefined;
  contactByEmail: Pick<Contact, "id" | "status" | "marketingStatus"> | undefined;
}): ContactResolutionDecision {
  const { requestedContactId, contactById, suppressionHit, contactByEmail } = input;

  if (contactById) {
    return { action: "use_existing", contactId: requestedContactId, remapped: false };
  }

  // Suppression guard runs before ANY create/remap path.
  if (suppressionHit) {
    return {
      action: "reject_suppressed",
      reason: suppressionHit.reason || "suppressed",
    };
  }

  if (contactByEmail) {
    if (
      UNSENDABLE_CONTACT_STATUSES.has((contactByEmail.status || "").toLowerCase()) ||
      UNSENDABLE_MARKETING_STATUSES.has(contactByEmail.marketingStatus || "")
    ) {
      return {
        action: "reject_unsendable",
        contactId: contactByEmail.id,
        status: contactByEmail.status,
      };
    }
    return { action: "use_existing", contactId: contactByEmail.id, remapped: true };
  }

  return { action: "create" };
}

/** Minimal slice of IStorage this module needs (keeps it unit-testable). */
export interface ContactResolutionStorage {
  getContact(id: number): Promise<Contact | undefined>;
  getSuppression(email: string): Promise<Suppression | undefined>;
  getContactByEmail(email: string): Promise<Contact | undefined>;
  createContact(contact: InsertContact): Promise<Contact>;
}

export type ResolveDeliverContactResult =
  | {
      ok: true;
      contactId: number;
      created: boolean;
      remapped: boolean;
      // Timezone of the resolved contact when it was already in hand during
      // resolution (audit 2026-08-08: lets the predictive scheduler avoid a
      // second getContact on the /deliver hot path). null = unknown/no tz.
      contactTimezone: string | null;
    }
  | {
      ok: false;
      httpStatus: 409;
      errorCode: "contact_suppressed" | "contact_not_sendable";
      permanent: true;
      retryable: false;
      detail: string;
    };

/**
 * Orchestrates the decision against real storage, including the
 * concurrent-create race: two simultaneous STEP0 deliveries for the same new
 * email both decide "create"; the loser's insert hits the contacts.email
 * UNIQUE constraint (Postgres 23505) and we recover by re-reading the row the
 * winner created.
 */
export async function resolveDeliverContact(
  storage: ContactResolutionStorage,
  params: { contactId: number; recipientEmail: string; brandId: number | null },
): Promise<ResolveDeliverContactResult> {
  const email = params.recipientEmail.trim().toLowerCase();

  const contactById = await storage.getContact(params.contactId);
  if (contactById) {
    return { ok: true, contactId: params.contactId, created: false, remapped: false, contactTimezone: contactById.timezone ?? null };
  }

  const [suppressionHit, contactByEmail] = await Promise.all([
    storage.getSuppression(email),
    storage.getContactByEmail(email),
  ]);

  const decision = decideContactResolution({
    requestedContactId: params.contactId,
    contactById,
    suppressionHit,
    contactByEmail,
  });

  switch (decision.action) {
    case "use_existing":
      return {
        ok: true,
        contactId: decision.contactId,
        created: false,
        remapped: decision.remapped,
        contactTimezone: contactByEmail?.id === decision.contactId ? (contactByEmail.timezone ?? null) : null,
      };
    case "reject_suppressed":
      return {
        ok: false,
        httpStatus: 409,
        errorCode: "contact_suppressed",
        permanent: true,
        retryable: false,
        detail: `recipient is on the suppression list (${decision.reason}) — will not auto-create or enqueue`,
      };
    case "reject_unsendable":
      return {
        ok: false,
        httpStatus: 409,
        errorCode: "contact_not_sendable",
        permanent: true,
        retryable: false,
        detail: `existing contact ${decision.contactId} has unsendable status '${decision.status}' — will not remap or enqueue`,
      };
    case "create": {
      try {
        const created = await storage.createContact({
          email,
          brandId: params.brandId,
          status: "active",
          sourceFile: "brain_auto",
          metadata: {
            autoCreatedBy: "brain_deliver",
            brainContactId: params.contactId,
            autoCreatedAt: new Date().toISOString(),
          },
        } as InsertContact);
        return { ok: true, contactId: created.id, created: true, remapped: created.id !== params.contactId, contactTimezone: created.timezone ?? null };
      } catch (err: any) {
        // 23505 = unique_violation on contacts.email: a concurrent request
        // created the contact between our read and our insert. Recover by
        // re-reading — but re-run the FULL decision (suppression could also
        // have landed concurrently; never enqueue past a suppression row).
        if (err?.code === "23505" || /duplicate key value/i.test(err?.message || "")) {
          const [raceSuppression, raceContact] = await Promise.all([
            storage.getSuppression(email),
            storage.getContactByEmail(email),
          ]);
          const raceDecision = decideContactResolution({
            requestedContactId: params.contactId,
            contactById: undefined,
            suppressionHit: raceSuppression,
            contactByEmail: raceContact,
          });
          if (raceDecision.action === "use_existing") {
            return {
              ok: true,
              contactId: raceDecision.contactId,
              created: false,
              remapped: raceDecision.remapped,
              contactTimezone: raceContact?.id === raceDecision.contactId ? (raceContact.timezone ?? null) : null,
            };
          }
          if (raceDecision.action === "reject_suppressed") {
            return {
              ok: false,
              httpStatus: 409,
              errorCode: "contact_suppressed",
              permanent: true,
              retryable: false,
              detail: `recipient is on the suppression list (${raceDecision.reason}) — will not auto-create or enqueue`,
            };
          }
          if (raceDecision.action === "reject_unsendable") {
            return {
              ok: false,
              httpStatus: 409,
              errorCode: "contact_not_sendable",
              permanent: true,
              retryable: false,
              detail: `existing contact ${raceDecision.contactId} has unsendable status '${raceDecision.status}' — will not remap or enqueue`,
            };
          }
        }
        throw err;
      }
    }
  }
}

/**
 * Matches the storage-layer orphan-row guard thrown by createQueueItem when a
 * contact vanishes between resolution and enqueue (e.g. concurrent GDPR
 * purge). The outer catch in routes.ts maps this to 409 contact_not_synced
 * instead of a generic 500, so a residual race can never trip Brain's
 * circuit breaker again.
 */
export function isOrphanContactQueueError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("does not exist (would have created an orphan send_queue row)");
}
