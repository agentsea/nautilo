import type { EncryptionCoverageEntry } from "../src/model";
import { TRUSTED_WRITER_SESSION_LOCATOR, WRITER_LINK_LOCATOR } from "./reviewed-writer-session-dto";

const APP_BRIDGE = "apps/workbench/src/apps/app-bridge.ts";
const APP_LINK_NAVIGATION = "apps/workbench/src/apps/app-link-navigation.ts";
const SESSION_CONTEXT = "packages/server/src/messaging/live-mini-app-session-context.ts";
const SESSION_TEST = "packages/server/src/messaging/live-mini-app-session-context.test.ts";
const APP_TOOL_REGISTRATION = "packages/server/src/apps/app-tool-registration.ts";
const INVENTORY_TEST =
  "packages/encryption-invariants/tests/integration/reviewed-writer-session-coverage.test.ts";

export const REVIEWED_WRITER_SESSION_COVERAGE: readonly EncryptionCoverageEntry[] = [
  {
    id: "wire.writer.app-link-open",
    surface: "wire",
    locator: WRITER_LINK_LOCATOR,
    owner: "apps/workbench",
    readers: [APP_BRIDGE, APP_LINK_NAVIGATION],
    writers: ["apps/workbench/src/apps/app-bridge-client.ts"],
    migrationState: "not_applicable",
    retention: "The app-to-host frame exists for one navigation request and is not stored by the bridge.",
    testEvidence: [
      "apps/workbench/tests/unit/app-bridge-client.test.ts",
      "apps/workbench/tests/unit-isolated/app-bridge.test.ts",
      INVENTORY_TEST,
    ],
    classification: "device_local",
    deviceStorage: "Transient frame data in the local Workbench tab or Desktop renderer.",
    cleanupContract: "The host accepts navigation only from the bound Writer frame with active user input, validates the scheme, and delegates the selected URL to the browser or operating system. The destination and browser history are outside this frame's retention boundary.",
  },
  {
    id: "wire.writer.trusted-live-session",
    surface: "wire",
    locator: TRUSTED_WRITER_SESSION_LOCATOR,
    owner: "packages/server",
    readers: ["packages/server/src/messaging/dispatch.ts", APP_TOOL_REGISTRATION],
    writers: [SESSION_CONTEXT],
    migrationState: "not_applicable",
    retention: "The trusted app context is assembled for the current chat or tool invocation from a finite-lived, version-bound live review session.",
    testEvidence: [SESSION_TEST, INVENTORY_TEST],
    classification: "operator_secret",
    secretStoreLocation: "The server resolves the opaque bearer against the live mini-app session registry for the authenticated Human, installed app, and exact document version. Installed manifest instructions and selection coordinates share the envelope, which is classified at the bearer sensitivity.",
    backupProcedure: "The session context is constructed in process memory. The resolver creates no durable session or backup record.",
    excludedFromAgentGrants: true,
  },
  {
    id: "wire.writer.trusted-live-session-selection",
    surface: "wire",
    locator: `${TRUSTED_WRITER_SESSION_LOCATOR}#writerSelection`,
    owner: "packages/server",
    readers: [APP_TOOL_REGISTRATION],
    writers: [SESSION_CONTEXT],
    migrationState: "not_applicable",
    retention: "Selection coordinates accompany the exact live document version during the current session and tool invocation.",
    testEvidence: [SESSION_TEST, INVENTORY_TEST],
    classification: "bounded_metadata",
    metadataAllowlist: ["anchor", "focus", "tableCellRange"],
    plaintextReason: "The server projects editor coordinates only after app, session, and version checks. The parser drops other fields and does not forward selected document text or arbitrary iframe metadata.",
  },
];
