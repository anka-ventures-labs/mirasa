import { randomUUID } from "node:crypto";
import { isValidUuid } from "@/lib/uploads";
import {
  buildFrozenIntakeBundle,
  IntakeBundleValidationError,
  type FrozenIntakeBundle,
} from "./bundle";
import {
  evaluateDraftChecklist,
  IntakeDraftPatchSchema,
  mergeDraftPayload,
  normalizeDraftPayload,
  resolveDefaultUnitPrecision,
  type DraftChecklistStatus,
  type IntakeDraftPatch,
  type IntakeDraftPayload,
  type TourJobStatus,
} from "./schema";
import {
  createPgIntakeStore,
  type IntakeAccountRecord,
  type IntakeDraftRecord,
  type IntakeMediaAssetRecord,
  type IntakeStore,
  type TourJobSummaryRecord,
} from "./store";

/**
 * Broker/landlord intake workflow service (PR3 Slice C2).
 *
 * Operates 100% deterministically with zero LLM / AI dependency (§5.4).
 */
export class IntakeServiceError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "IntakeServiceError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface IntakeServiceDeps {
  readonly store?: IntakeStore;
  readonly now?: () => Date;
  readonly generateJobId?: () => string;
}

export interface DraftDetailView {
  readonly draft: IntakeDraftRecord & {
    readonly payload: IntakeDraftPayload;
  };
  readonly assets: readonly IntakeMediaAssetRecord[];
  readonly checklist: DraftChecklistStatus;
}

export interface SubmitDraftJobResult {
  readonly outcome: "submitted" | "replayed";
  readonly replayed: boolean;
  readonly job: {
    readonly id: string;
    readonly draftId: string;
    readonly status: TourJobStatus;
    readonly revision: number;
    readonly entitlementHoldId: string;
  };
  readonly availableCredits: number;
  readonly bundleSha256: string;
  readonly bundle?: FrozenIntakeBundle;
}

function resolveStore(deps: IntakeServiceDeps): IntakeStore {
  return deps.store ?? createPgIntakeStore();
}

async function requireVerifiedAccount(
  accountId: string,
  store: IntakeStore,
): Promise<IntakeAccountRecord> {
  if (!isValidUuid(accountId)) {
    throw new IntakeServiceError(
      401,
      "unauthenticated",
      "Authentication is required.",
    );
  }
  const account = await store.findAccountById(accountId);
  if (!account) {
    throw new IntakeServiceError(
      401,
      "unauthenticated",
      "Account not found.",
    );
  }
  if (account.status !== "verified") {
    throw new IntakeServiceError(
      403,
      "account_not_verified",
      "A verified account is required to create or submit a listing.",
    );
  }
  return account;
}

function toDraftDetailView(
  draft: IntakeDraftRecord,
  assets: readonly IntakeMediaAssetRecord[],
  account: IntakeAccountRecord,
): DraftDetailView {
  const payload = normalizeDraftPayload(draft.payloadJson, account.listerKind);
  const checklist = evaluateDraftChecklist(payload, assets);
  return {
    draft: {
      ...draft,
      payload,
    },
    assets,
    checklist,
  };
}

/**
 * Get the verified account's single open draft, or create one with broker-safe
 * defaults (`unit_precision: 'floor_band'`).
 */
export async function getOrCreateOpenDraft(
  input: { readonly accountId: string },
  deps: IntakeServiceDeps = {},
): Promise<DraftDetailView> {
  const store = resolveStore(deps);
  const account = await requireVerifiedAccount(input.accountId, store);

  const defaultPayload: IntakeDraftPayload = {
    publication: {
      unit_precision: resolveDefaultUnitPrecision(account.listerKind),
    },
  };

  const draft = await store.getOrCreateOpenDraft(
    account.id,
    defaultPayload as Record<string, unknown>,
  );
  const loaded = await store.getDraftWithAssets(draft.id);
  return toDraftDetailView(
    loaded?.draft ?? draft,
    loaded?.assets ?? [],
    account,
  );
}

/**
 * Read a single draft belonging to the authenticated account along with its
 * uploaded media assets and structured checklist status.
 */
export async function getDraftDetail(
  input: { readonly accountId: string; readonly draftId: string },
  deps: IntakeServiceDeps = {},
): Promise<DraftDetailView> {
  if (!isValidUuid(input.draftId)) {
    throw new IntakeServiceError(
      400,
      "invalid_draft_id",
      "draftId must be a valid UUID.",
    );
  }
  if (!isValidUuid(input.accountId)) {
    throw new IntakeServiceError(401, "unauthenticated", "Authentication is required.");
  }
  const store = resolveStore(deps);
  const [account, loaded] = await Promise.all([
    requireVerifiedAccount(input.accountId, store),
    store.getDraftWithAssets(input.draftId),
  ]);
  if (!loaded) {
    throw new IntakeServiceError(404, "draft_not_found", "Draft not found.");
  }
  if (loaded.draft.accountId !== account.id) {
    throw new IntakeServiceError(
      403,
      "forbidden",
      "You do not have access to this draft.",
    );
  }
  if (loaded.draft.status === "abandoned") {
    throw new IntakeServiceError(
      410,
      "draft_expired",
      "This draft expired and its contents were deleted.",
    );
  }

  return toDraftDetailView(loaded.draft, loaded.assets, account);
}

/**
 * Autosave structured checklist fields on an open draft.
 */
export async function saveDraftPatch(
  input: {
    readonly accountId: string;
    readonly draftId: string;
    readonly patch: IntakeDraftPatch | unknown;
  },
  deps: IntakeServiceDeps = {},
): Promise<DraftDetailView> {
  if (!isValidUuid(input.draftId)) {
    throw new IntakeServiceError(
      400,
      "invalid_draft_id",
      "draftId must be a valid UUID.",
    );
  }

  const parsedPatch = IntakeDraftPatchSchema.safeParse(input.patch);
  if (!parsedPatch.success) {
    throw new IntakeServiceError(
      400,
      "invalid_draft_patch",
      "Draft update payload failed validation.",
      { issues: parsedPatch.error.issues },
    );
  }

  if (!isValidUuid(input.accountId)) {
    throw new IntakeServiceError(401, "unauthenticated", "Authentication is required.");
  }
  const store = resolveStore(deps);
  const [account, loaded] = await Promise.all([
    requireVerifiedAccount(input.accountId, store),
    store.getDraftWithAssets(input.draftId),
  ]);
  if (!loaded) {
    throw new IntakeServiceError(404, "draft_not_found", "Draft not found.");
  }
  if (loaded.draft.accountId !== account.id) {
    throw new IntakeServiceError(
      403,
      "forbidden",
      "You do not have access to this draft.",
    );
  }
  if (loaded.draft.status !== "open") {
    throw new IntakeServiceError(
      409,
      "draft_not_open",
      `Draft is already '${loaded.draft.status}' and can no longer be edited.`,
    );
  }

  const existingPayload = normalizeDraftPayload(
    loaded.draft.payloadJson,
    account.listerKind,
  );
  const nextPayload = mergeDraftPayload(
    existingPayload,
    parsedPatch.data,
    account.listerKind,
  );

  const updated = await store.updateDraftPayload({
    draftId: loaded.draft.id,
    accountId: account.id,
    payloadJson: nextPayload as Record<string, unknown>,
  });
  if (!updated) {
    throw new IntakeServiceError(
      409,
      "draft_not_open",
      "Draft could not be updated because it is no longer open.",
    );
  }

  return toDraftDetailView(updated, loaded.assets, account);
}

/**
 * Validate complete checklist + >=1 uploaded photo + rights attestation, build
 * the frozen `mirasa.intake/1` bundle, and atomically reserve 1 `tour_credit`
 * via `tour_job_submit`. Works 100% with the LLM model disabled.
 */
export async function submitDraftAsJob(
  input: {
    readonly accountId: string;
    readonly draftId: string;
    readonly idempotencyKey?: string;
    readonly rightsAttested?: boolean;
    readonly rightsNoticeVersion?: string;
    readonly rightsNoticeDigest?: string;
  },
  deps: IntakeServiceDeps = {},
): Promise<SubmitDraftJobResult> {
  if (!isValidUuid(input.draftId)) {
    throw new IntakeServiceError(
      400,
      "invalid_draft_id",
      "draftId must be a valid UUID.",
    );
  }

  if (!isValidUuid(input.accountId)) {
    throw new IntakeServiceError(401, "unauthenticated", "Authentication is required.");
  }
  const store = resolveStore(deps);
  const [account, loaded] = await Promise.all([
    requireVerifiedAccount(input.accountId, store),
    store.getDraftWithAssets(input.draftId),
  ]);
  if (!loaded) {
    throw new IntakeServiceError(404, "draft_not_found", "Draft not found.");
  }
  if (loaded.draft.accountId !== account.id) {
    throw new IntakeServiceError(
      403,
      "forbidden",
      "You do not have access to this draft.",
    );
  }
  if (loaded.draft.status === "abandoned") {
    throw new IntakeServiceError(
      409,
      "draft_not_open",
      "Abandoned drafts cannot be submitted.",
    );
  }
  // A submission needs a photo, so a submitted draft without media was cleaned up by
  // retention. Its job is a tombstone: do not rebuild a bundle or report missing fields.
  if (loaded.draft.status === "submitted" && loaded.assets.length === 0) {
    throw new IntakeServiceError(
      410,
      "submission_expired",
      "This submission was closed and its media has been deleted.",
    );
  }

  const payload = normalizeDraftPayload(
    loaded.draft.payloadJson,
    account.listerKind,
  );
  const rightsAttested =
    input.rightsAttested === true ||
    payload.attestation?.rights_attested === true;

  const checklist = evaluateDraftChecklist(payload, loaded.assets, {
    rightsAttestedOverride: rightsAttested,
  });

  if (!checklist.readyToSubmit) {
    throw new IntakeServiceError(
      400,
      "checklist_incomplete",
      "Complete the required location, photo, and rights attestation items before submitting.",
      {
        step: checklist.step,
        missing: checklist.missing,
        missingLocationFields: checklist.missingLocationFields,
      },
    );
  }

  const submittedAt = (deps.now ? deps.now() : new Date()).toISOString();
  const jobId = deps.generateJobId ? deps.generateJobId() : randomUUID();

  let built;
  try {
    built = buildFrozenIntakeBundle({
      jobId,
      draftId: loaded.draft.id,
      submittedAt,
      accountId: account.id,
      listerKind: account.listerKind,
      payload,
      uploadedAssets: loaded.assets,
      rightsNoticeVersion: input.rightsNoticeVersion,
      rightsNoticeDigest: input.rightsNoticeDigest,
      attestedAt: payload.attestation?.attested_at ?? submittedAt,
    });
  } catch (error) {
    if (error instanceof IntakeBundleValidationError) {
      throw new IntakeServiceError(400, error.code, error.message, error.details);
    }
    throw error;
  }

  const idempotencyKey =
    input.idempotencyKey?.trim() || `draft-submit:${loaded.draft.id}`;

  const sqlResult = await store.submitTourJob({
    accountId: account.id,
    draftId: loaded.draft.id,
    idempotencyKey,
    frozenBundleJson: built.bundle as unknown as Record<string, unknown>,
    frozenBundleSha256: built.sha256,
    rightsAttested,
  });

  switch (sqlResult.outcome) {
    case "submitted":
    case "replayed":
      if (
        !sqlResult.jobId ||
        !sqlResult.jobStatus ||
        sqlResult.revision === null ||
        !sqlResult.entitlementHoldId
      ) {
        throw new IntakeServiceError(
          500,
          "submit_contract_error",
          "tour_job_submit succeeded without returning job identifiers.",
        );
      }
      return {
        outcome: sqlResult.outcome,
        replayed: sqlResult.replayed,
        job: {
          id: sqlResult.jobId,
          draftId: loaded.draft.id,
          status: sqlResult.jobStatus,
          revision: sqlResult.revision,
          entitlementHoldId: sqlResult.entitlementHoldId,
        },
        availableCredits: sqlResult.availableCredits ?? 0,
        bundleSha256: built.sha256,
        bundle: built.bundle,
      };
    case "insufficient_credits":
      throw new IntakeServiceError(
        402,
        "insufficient_credits",
        "You do not have an available 3D tour credit to submit this listing.",
        { availableCredits: sqlResult.availableCredits ?? 0 },
      );
    case "active_job_exists":
      throw new IntakeServiceError(
        409,
        "active_job_exists",
        "You already have an active 3D tour job in progress.",
      );
    case "idempotency_conflict":
      throw new IntakeServiceError(
        409,
        "idempotency_conflict",
        "This idempotency key was already used for a different draft.",
      );
    case "rights_not_attested":
      throw new IntakeServiceError(
        400,
        "rights_not_attested",
        "Rights attestation is required before submitting.",
      );
    case "account_ineligible":
      throw new IntakeServiceError(
        403,
        "account_ineligible",
        "Your account is not eligible to submit a listing.",
      );
    case "draft_not_found":
      throw new IntakeServiceError(404, "draft_not_found", "Draft not found.");
    case "forbidden":
      throw new IntakeServiceError(
        403,
        "forbidden",
        "You do not have access to this draft.",
      );
    case "draft_not_open":
      throw new IntakeServiceError(
        409,
        "draft_not_open",
        "Draft is no longer open for submission.",
      );
    case "credit_conflict":
    default:
      throw new IntakeServiceError(
        409,
        "credit_conflict",
        "Unable to reserve a tour credit for this draft.",
      );
  }
}

/**
 * List all submitted tour jobs owned by the authenticated account.
 */
export async function listAccountJobs(
  input: { readonly accountId: string },
  deps: IntakeServiceDeps = {},
): Promise<{ readonly jobs: readonly TourJobSummaryRecord[] }> {
  if (!isValidUuid(input.accountId)) {
    throw new IntakeServiceError(
      401,
      "unauthenticated",
      "Authentication is required.",
    );
  }
  const store = resolveStore(deps);
  const account = await store.findAccountById(input.accountId);
  if (!account) {
    throw new IntakeServiceError(401, "unauthenticated", "Account not found.");
  }
  const jobs = await store.listJobsByAccount(account.id);
  return { jobs };
}
