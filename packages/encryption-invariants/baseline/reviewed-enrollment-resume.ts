import type { ServerReadableCoverageEntry } from "../src/model";
import type { DtoDeclaration } from "../src/node/dto-inventory";
import type { SourceAlarmReview } from "../src/node/source-alarm-review";

const INVENTORY_EVIDENCE =
  "packages/encryption-invariants/tests/integration/reviewed-enrollment-resume.test.ts";
const HTTP_EVIDENCE =
  "packages/server/tests/unit/enrollment-resume-route.test.ts";
const AUTHORITY_EVIDENCE =
  "packages/server/tests/integration/resume-approved-enrollment.integration.test.ts";
const ROUTE = "packages/server/src/routes/enrollment-resume.ts";
const REDEMPTION = "packages/server/src/lib/redeem-invite.ts";

export const REVIEWED_ENROLLMENT_RESUME_DTO_DECLARATIONS: readonly DtoDeclaration[] = [
  {
    observationId: "wire.http.request.response.get.api.enrollment.resume.16yvfio",
    locator: "http:request_response:GET /api/enrollment/resume",
    structuralSignatures: [
      'response.body:{error:"invalid_token"}|{error:"missing_bearer"}|{error:"rate_limited"}',
      "response.body:{error:string}",
      "response.body:{handle:string;inviteId:string}",
    ],
    arbitraryPayloads: [],
  },
  {
    observationId: "wire.http.request.response.post.api.enrollment.resume.11zy30e",
    locator: "http:request_response:POST /api/enrollment/resume",
    structuralSignatures: [
      "request.body:{displayName:string;inviteId:string;pin:string}",
      "response.body:{code:string;error:string}",
      'response.body:{error:"invalid_token"}|{error:"missing_bearer"}|{error:"rate_limited"}',
      "response.body:{landingRoomId:string;ok:boolean;recoveryCodes:string[]}",
    ],
    arbitraryPayloads: [],
  },
];

export const REVIEWED_ENROLLMENT_RESUME_COVERAGE: readonly ServerReadableCoverageEntry[] = [
  {
    id: "admission.server-readable.enrollment-resume-lookup",
    surface: "wire",
    locator: "http:request_response:GET /api/enrollment/resume",
    owner: "packages/server",
    readers: [ROUTE, "packages/api-client/src/client.ts"],
    writers: [ROUTE, REDEMPTION],
    migrationState: "not_applicable",
    retention: "The no-store response contains a projection of the durable redemption and Human handle.",
    testEvidence: [INVENTORY_EVIDENCE, HTTP_EVIDENCE, AUTHORITY_EVIDENCE],
    classification: "server_readable",
    accessAuthority: "A verified server-issued Logto bearer can locate only the subject's one eligible approved unfinished server-invite binding.",
    plaintextReason: "The applicant needs their bound handle to identify the profile and their Invite row ID to address completion. The row ID has no bearer authority. The response carries no shared Invite token, PIN, or recovery codes.",
    accessTestEvidence: [HTTP_EVIDENCE, AUTHORITY_EVIDENCE],
    releaseImpact: "blocks_whole_product_claim",
  },
  {
    id: "admission.server-readable.enrollment-resume-completion",
    surface: "wire",
    locator: "http:request_response:POST /api/enrollment/resume",
    owner: "packages/server",
    readers: [ROUTE, REDEMPTION, "packages/api-client/src/client.ts"],
    writers: [ROUTE, REDEMPTION, "packages/trust/src/recovery-codes.ts"],
    migrationState: "not_applicable",
    retention: "The display name becomes profile state. When PIN and recovery codes are created, the server persists only their hashes. The applicant receives the plaintext recovery codes once in the no-store success response.",
    testEvidence: [INVENTORY_EVIDENCE, HTTP_EVIDENCE, AUTHORITY_EVIDENCE],
    classification: "server_readable",
    accessAuthority: "A verified server-issued Logto bearer must own the sole eligible approved redemption named by Invite row ID. Completion rechecks admission and enrollment policy in the publication transaction.",
    plaintextReason: "The server reads the submitted PIN to validate its format and hash a new PIN credential where required. It returns new recoveryCodes only to the same completing applicant for later account recovery. The audit entry records identifiers and request metadata only.",
    accessTestEvidence: [HTTP_EVIDENCE, AUTHORITY_EVIDENCE],
    releaseImpact: "blocks_whole_product_claim",
  },
];

export const REVIEWED_ENROLLMENT_RESUME_SOURCE_ALARMS: readonly SourceAlarmReview[] = [
  {
    locator: `${ROUTE}#log_emitter:89b81c36ea23316a:1`,
    owner: "packages/server",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.enrollment-resume.audit-observer-warning",
    reason: "The post-commit audit failure warning emits a fixed string. It receives no error object, request, identity, PIN, recovery codes, or shared Invite token.",
  },
  {
    locator: `${ROUTE}#log_emitter:89b81c36ea23316a:2`,
    owner: "packages/server",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.enrollment-resume.subscription-observer-warning",
    reason: "The post-commit subscription refresh failure warning emits a fixed string. It receives no error object, request, identity, PIN, recovery codes, or shared Invite token.",
  },
];
