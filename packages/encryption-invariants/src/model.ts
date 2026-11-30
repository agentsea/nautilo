export const COVERAGE_SURFACES = [
  "db",
  "file",
  "wire",
  "cache",
  "processor",
  "log",
  "notification",
  "backup",
  "export",
] as const;

export type CoverageSurface = (typeof COVERAGE_SURFACES)[number];

export const KEY_FAMILIES = [
  "namespace_ai",
  "namespace_human",
  "namespace_ai_or_human",
  "agent_runtime",
  "agent_management",
] as const;

export type KeyFamily = (typeof KEY_FAMILIES)[number];

export const MIGRATION_STATES = [
  "not_started",
  "shadow",
  "verified",
  "ciphertext_reading",
  "ciphertext_only",
  "not_applicable",
] as const;

export type MigrationState = (typeof MIGRATION_STATES)[number];

export const REMEDIATION_STATES = ["untriaged", "planned", "deferred"] as const;
export type RemediationState = (typeof REMEDIATION_STATES)[number];

export const RELEASE_IMPACTS = [
  "blocks_enabled_scope",
  "blocks_whole_product_claim",
] as const;
export type ReleaseImpact = (typeof RELEASE_IMPACTS)[number];

type CoverageCommon = {
  readonly id: string;
  readonly surface: CoverageSurface;
  readonly locator: string;
  readonly owner: string;
  readonly readers: readonly string[];
  readonly writers: readonly string[];
  readonly migrationState: MigrationState;
  readonly retention: string;
  readonly testEvidence: readonly string[];
};

export type ProtectedCoverageEntry = CoverageCommon & {
  readonly classification: "protected";
  readonly keyFamily: KeyFamily;
  readonly bridgeRepository: string;
  readonly negativeTestEvidence: readonly string[];
};

export type BoundedMetadataCoverageEntry = CoverageCommon & {
  readonly classification: "bounded_metadata";
  readonly metadataAllowlist: readonly string[];
  readonly plaintextReason: string;
};

export type PublicCoverageEntry = CoverageCommon & {
  readonly classification: "public";
  readonly plaintextReason: string;
};

export type OperatorSecretCoverageEntry = CoverageCommon & {
  readonly classification: "operator_secret";
  readonly secretStoreLocation: string;
  readonly backupProcedure: string;
  readonly excludedFromAgentGrants: true;
};

export type DeviceLocalCoverageEntry = CoverageCommon & {
  readonly classification: "device_local";
  readonly deviceStorage: string;
  readonly cleanupContract: string;
};

/** Durable ciphertext owned by the ordinary server runtime, not Namespace/Agent protection. */
export type ServerEncryptedDatabaseCoverageEntry = CoverageCommon & {
  readonly classification: "server_encrypted";
  readonly surface: "db";
  readonly representationScope: "ordinary_only";
  readonly supportsEncryptedMode: false;
  readonly keyCustody: "server_instance_commitment_key";
  readonly keyDerivation: string;
  readonly algorithm: "AES-256-GCM";
  readonly envelopeVersion: 1;
  readonly nonceBytes: 12;
  readonly authenticationTagBytes: 16;
  readonly additionalAuthenticatedData: string;
  readonly maximumStoredBytes: number;
  readonly plaintextContents: string;
  readonly lifecycle: string;
  readonly clearConditions: readonly string[];
};

/** Reviewed transient disclosure; this is never an encryption classification. */
export type AuthorizedPlaintextCoverageEntry = CoverageCommon & {
  readonly classification: "authorized_plaintext";
  readonly surface: "processor" | "wire";
  readonly mode: "plaintext_only";
  readonly transientOnly: true;
  readonly modeGate: string;
  readonly recipientAuthority: string;
  readonly cleanupContract: string;
  readonly noRetentionTestEvidence: readonly string[];
  readonly releaseImpact: "blocks_whole_product_claim";
};

/** Existing data intentionally readable by the server under explicit product authority. */
export type ServerReadableCoverageEntry = CoverageCommon & {
  readonly classification: "server_readable";
  readonly surface: "db" | "wire";
  readonly migrationState: "not_applicable";
  readonly accessAuthority: string;
  readonly plaintextReason: string;
  readonly accessTestEvidence: readonly string[];
  readonly releaseImpact: "blocks_whole_product_claim";
};

export type EncryptionCoverageEntry =
  | ProtectedCoverageEntry
  | BoundedMetadataCoverageEntry
  | PublicCoverageEntry
  | OperatorSecretCoverageEntry
  | DeviceLocalCoverageEntry
  | ServerEncryptedDatabaseCoverageEntry
  | AuthorizedPlaintextCoverageEntry
  | ServerReadableCoverageEntry;

export type EncryptionClassification = EncryptionCoverageEntry["classification"];

export type EncryptionBaselineDebt = {
  readonly id: string;
  readonly surface: CoverageSurface;
  readonly locator: string;
  readonly owner: string;
  readonly reason: string;
  readonly remediationState: RemediationState;
  readonly releaseImpact: ReleaseImpact;
  readonly evidenceGap: string;
};

export type CoverageException = {
  readonly id: string;
  readonly owner: string;
  readonly scope: readonly string[];
  readonly reason: string;
  readonly compensatingControls: readonly string[];
  readonly testEvidence: readonly string[];
  readonly reviewBy: string;
  readonly releaseImpact: ReleaseImpact;
};

export type ValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly errors: readonly string[] };

type CandidateObject = Record<string, unknown> & {
  id?: unknown;
  surface?: unknown;
  locator?: unknown;
  owner?: unknown;
  readers?: unknown;
  writers?: unknown;
  migrationState?: unknown;
  retention?: unknown;
  testEvidence?: unknown;
  classification?: unknown;
  keyFamily?: unknown;
  bridgeRepository?: unknown;
  negativeTestEvidence?: unknown;
  metadataAllowlist?: unknown;
  plaintextReason?: unknown;
  secretStoreLocation?: unknown;
  backupProcedure?: unknown;
  excludedFromAgentGrants?: unknown;
  deviceStorage?: unknown;
  cleanupContract?: unknown;
  representationScope?: unknown;
  supportsEncryptedMode?: unknown;
  keyCustody?: unknown;
  keyDerivation?: unknown;
  algorithm?: unknown;
  envelopeVersion?: unknown;
  nonceBytes?: unknown;
  authenticationTagBytes?: unknown;
  additionalAuthenticatedData?: unknown;
  maximumStoredBytes?: unknown;
  plaintextContents?: unknown;
  lifecycle?: unknown;
  clearConditions?: unknown;
  mode?: unknown;
  transientOnly?: unknown;
  modeGate?: unknown;
  recipientAuthority?: unknown;
  noRetentionTestEvidence?: unknown;
  accessAuthority?: unknown;
  accessTestEvidence?: unknown;
  reason?: unknown;
  remediationState?: unknown;
  releaseImpact?: unknown;
  evidenceGap?: unknown;
  scope?: unknown;
  compensatingControls?: unknown;
  reviewBy?: unknown;
};

function isRecord(value: unknown): value is CandidateObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isDescriptive(value: unknown): value is string {
  return typeof value === "string" && value.trim().length >= 12;
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function isNonEmptyStringArray(value: unknown): value is readonly string[] {
  return isStringArray(value) && value.length > 0;
}

function isStableId(value: unknown): value is string {
  return typeof value === "string"
    && /^[a-z0-9]+(?:[._-][a-z0-9]+)+$/.test(value);
}

function isRepositoryRelativePath(value: string): boolean {
  return value.trim() === value
    && !/^[A-Za-z]:[\\/]/.test(value)
    && !value.includes("\\")
    && value.split("/").every((segment) =>
      segment.length > 0 && segment !== "." && segment !== ".."
    );
}

function isTestPath(value: string): boolean {
  return isRepositoryRelativePath(value)
    && /\.test\.(?:ts|tsx|js|jsx)$/.test(value);
}

function isTestPathArray(value: unknown): value is readonly string[] {
  return isNonEmptyStringArray(value) && value.every(isTestPath);
}

function isExactLocatorPart(value: string): boolean {
  return value !== "*" && !value.endsWith(".*") && value.trim() === value;
}

function isIsoCalendarDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000) return false;
  if (month < 1 || month > 12) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day >= 1 && day <= daysInMonth;
}

function validateCommonEntry(input: CandidateObject): string[] {
  const errors: string[] = [];
  if (!isStableId(input.id)) errors.push("id must be a stable dotted identifier");
  if (!COVERAGE_SURFACES.includes(input.surface as CoverageSurface)) {
    errors.push("surface is invalid");
  }
  if (!isNonEmptyString(input.locator)) errors.push("locator must be non-empty");
  else if (input.locator.endsWith(".*")) {
    errors.push("locator must not end in an unbounded wildcard");
  }
  if (!isNonEmptyString(input.owner)) errors.push("owner must be non-empty");
  if (!isStringArray(input.readers)) errors.push("readers must be a string array");
  if (!isStringArray(input.writers)) errors.push("writers must be a string array");
  if (!MIGRATION_STATES.includes(input.migrationState as MigrationState)) {
    errors.push("migrationState is invalid");
  }
  if (!isDescriptive(input.retention)) errors.push("retention must be descriptive");
  if (!isTestPathArray(input.testEvidence)) {
    errors.push("testEvidence must contain at least one executable test path");
  }
  return errors;
}

export function validateCoverageEntry(input: unknown): ValidationResult {
  if (!isRecord(input)) {
    return { ok: false, errors: ["coverage entry must be an object"] };
  }

  const errors = validateCommonEntry(input);
  switch (input.classification) {
    case "protected":
      if (!KEY_FAMILIES.includes(input.keyFamily as KeyFamily)) {
        errors.push("keyFamily is invalid");
      }
      if (
        !isNonEmptyString(input.bridgeRepository)
        || input.bridgeRepository.startsWith("future:")
        || !input.bridgeRepository.includes("/")
        || !isRepositoryRelativePath(input.bridgeRepository)
      ) {
        errors.push("bridgeRepository must be a concrete repository path");
      }
      if (!isTestPathArray(input.negativeTestEvidence)) {
        errors.push("negativeTestEvidence must contain at least one executable test path");
      }
      break;
    case "bounded_metadata":
      if (
        !isNonEmptyStringArray(input.metadataAllowlist)
        || !input.metadataAllowlist.every(isExactLocatorPart)
      ) {
        errors.push("metadataAllowlist must contain exact field names");
      }
      if (!isDescriptive(input.plaintextReason)) {
        errors.push("plaintextReason must be descriptive");
      }
      break;
    case "public":
      if (!isDescriptive(input.plaintextReason)) {
        errors.push("plaintextReason must be descriptive");
      }
      break;
    case "operator_secret":
      if (!isDescriptive(input.secretStoreLocation)) {
        errors.push("secretStoreLocation must be descriptive");
      }
      if (!isDescriptive(input.backupProcedure)) {
        errors.push("backupProcedure must be descriptive");
      }
      if (input.excludedFromAgentGrants !== true) {
        errors.push("operator secrets must be excluded from Agent grants");
      }
      break;
    case "device_local":
      if (!isDescriptive(input.deviceStorage)) {
        errors.push("deviceStorage must be descriptive");
      }
      if (!isDescriptive(input.cleanupContract)) {
        errors.push("cleanupContract must be descriptive");
      }
      break;
    case "server_encrypted":
      if (input.surface !== "db") errors.push("server-encrypted coverage is limited to database fields");
      if (input.representationScope !== "ordinary_only") {
        errors.push("server-encrypted coverage must be ordinary-only");
      }
      if (input.supportsEncryptedMode !== false) {
        errors.push("server-encrypted coverage cannot claim encrypted-mode support");
      }
      if (input.keyCustody !== "server_instance_commitment_key") {
        errors.push("server-encrypted coverage requires server instance key custody");
      }
      if (!isDescriptive(input.keyDerivation)) errors.push("keyDerivation must be descriptive");
      if (input.algorithm !== "AES-256-GCM") errors.push("server-encrypted coverage requires AES-256-GCM");
      if (input.envelopeVersion !== 1) errors.push("server-encrypted envelopeVersion must be 1");
      if (input.nonceBytes !== 12) errors.push("server-encrypted nonceBytes must be 12");
      if (input.authenticationTagBytes !== 16) {
        errors.push("server-encrypted authenticationTagBytes must be 16");
      }
      if (!isDescriptive(input.additionalAuthenticatedData)) {
        errors.push("additionalAuthenticatedData must be descriptive");
      }
      if (!Number.isSafeInteger(input.maximumStoredBytes) || Number(input.maximumStoredBytes) <= 0) {
        errors.push("maximumStoredBytes must be a positive safe integer");
      }
      if (!isDescriptive(input.plaintextContents)) errors.push("plaintextContents must be descriptive");
      if (!isDescriptive(input.lifecycle)) errors.push("lifecycle must be descriptive");
      if (!isNonEmptyStringArray(input.clearConditions) || !input.clearConditions.every(isDescriptive)) {
        errors.push("clearConditions must contain descriptive lifecycle events");
      }
      if (input.migrationState !== "ciphertext_only") {
        errors.push("server-encrypted database fields must be ciphertext-only");
      }
      if (input.keyFamily !== undefined || input.bridgeRepository !== undefined) {
        errors.push("server-encrypted coverage cannot claim Namespace or Agent protection");
      }
      break;
    case "authorized_plaintext":
      if (input.surface !== "processor" && input.surface !== "wire") {
        errors.push("authorized plaintext is limited to transient processor or wire boundaries");
      }
      {
        const exactSource = typeof input.locator === "string" && !input.locator.includes("*")
          && /^[^#]+#[^#]+$/u.test(input.locator) && isRepositoryRelativePath(input.locator.split("#")[0]!);
        const exactHttp = input.surface === "wire" && typeof input.locator === "string"
          && /^http:request_response:(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/(?:[A-Za-z0-9_-]+|:[A-Za-z][A-Za-z0-9_]*)(?:\/(?:[A-Za-z0-9_-]+|:[A-Za-z][A-Za-z0-9_]*))*$/u.test(input.locator);
        if (!exactSource && !exactHttp) errors.push("authorized plaintext requires an exact repository source or HTTP route locator");
        if (exactHttp && (!isStringArray(input.writers) || input.writers.length === 0
          || !input.writers.every(path => !path.includes("*") && isRepositoryRelativePath(path) && /\.[cm]?[jt]sx?$/u.test(path)))) {
          errors.push("authorized plaintext HTTP routes require exact repository writer files");
        }
      }
      if (input.mode !== "plaintext_only") errors.push("authorized plaintext requires plaintext_only eligibility");
      if (input.transientOnly !== true) errors.push("authorized plaintext cannot cover durable body retention");
      if (!isDescriptive(input.modeGate)) errors.push("modeGate must describe the plaintext-only admission fence");
      if (!isDescriptive(input.recipientAuthority)) errors.push("recipientAuthority must describe the exact authorized recipient");
      if (!isDescriptive(input.cleanupContract)) errors.push("cleanupContract must describe transient body disposal");
      if (!isTestPathArray(input.noRetentionTestEvidence)) {
        errors.push("noRetentionTestEvidence must contain at least one executable test path");
      }
      if (input.releaseImpact !== "blocks_whole_product_claim") {
        errors.push("authorized plaintext must block the whole-product encryption claim");
      }
      if (input.migrationState !== "not_applicable") {
        errors.push("authorized plaintext is not an encryption migration state");
      }
      break;
    case "server_readable":
      if (input.surface !== "db" && input.surface !== "wire") {
        errors.push("server-readable coverage is limited to database or wire boundaries");
      }
      if (!isDescriptive(input.accessAuthority)) {
        errors.push("accessAuthority must describe the server access boundary");
      }
      if (!isDescriptive(input.plaintextReason)) {
        errors.push("plaintextReason must describe why server readability is required");
      }
      if (!isTestPathArray(input.accessTestEvidence)) {
        errors.push("accessTestEvidence must contain at least one executable test path");
      }
      if (input.releaseImpact !== "blocks_whole_product_claim") {
        errors.push("server-readable coverage must block the whole-product encryption claim");
      }
      if (input.migrationState !== "not_applicable") {
        errors.push("server-readable coverage is not an encryption migration state");
      }
      if (
        input.keyFamily !== undefined
        || input.bridgeRepository !== undefined
        || input.negativeTestEvidence !== undefined
        || input.representationScope !== undefined
        || input.supportsEncryptedMode !== undefined
        || input.keyCustody !== undefined
        || input.keyDerivation !== undefined
        || input.algorithm !== undefined
        || input.envelopeVersion !== undefined
        || input.nonceBytes !== undefined
        || input.authenticationTagBytes !== undefined
        || input.additionalAuthenticatedData !== undefined
        || input.maximumStoredBytes !== undefined
        || input.plaintextContents !== undefined
        || input.lifecycle !== undefined
        || input.clearConditions !== undefined
      ) {
        errors.push("server-readable coverage cannot assert encryption protection");
      }
      break;
    default:
      errors.push("classification is invalid");
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

export function validateBaselineDebt(input: unknown): ValidationResult {
  if (!isRecord(input)) {
    return { ok: false, errors: ["baseline debt must be an object"] };
  }
  const errors: string[] = [];
  if (!isStableId(input.id)) errors.push("id must be a stable dotted identifier");
  if (!COVERAGE_SURFACES.includes(input.surface as CoverageSurface)) {
    errors.push("surface is invalid");
  }
  if (!isNonEmptyString(input.locator)) errors.push("locator must be non-empty");
  if (!isNonEmptyString(input.owner)) errors.push("owner must be non-empty");
  if (!isDescriptive(input.reason)) errors.push("reason must be descriptive");
  if (!REMEDIATION_STATES.includes(input.remediationState as RemediationState)) {
    errors.push("remediationState is invalid");
  }
  if (!RELEASE_IMPACTS.includes(input.releaseImpact as ReleaseImpact)) {
    errors.push("releaseImpact is invalid");
  }
  if (!isDescriptive(input.evidenceGap)) errors.push("evidenceGap must be descriptive");
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

export function validateCoverageException(input: unknown): ValidationResult {
  if (!isRecord(input)) {
    return { ok: false, errors: ["coverage exception must be an object"] };
  }
  const errors: string[] = [];
  if (!isStableId(input.id)) errors.push("id must be a stable dotted identifier");
  if (!isNonEmptyString(input.owner)) errors.push("owner must be non-empty");
  if (
    !isNonEmptyStringArray(input.scope)
    || !input.scope.every(isExactLocatorPart)
  ) {
    errors.push("scope must contain at least one exact locator");
  }
  if (!isDescriptive(input.reason)) errors.push("reason must be descriptive");
  if (!isNonEmptyStringArray(input.compensatingControls)) {
    errors.push("compensatingControls must not be empty");
  }
  if (!isTestPathArray(input.testEvidence)) {
    errors.push("testEvidence must contain at least one executable test path");
  }
  if (!isIsoCalendarDate(input.reviewBy)) {
    errors.push("reviewBy must be an ISO calendar date");
  }
  if (!RELEASE_IMPACTS.includes(input.releaseImpact as ReleaseImpact)) {
    errors.push("releaseImpact is invalid");
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
