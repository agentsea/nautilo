import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { DTO_BASELINE_DECLARATIONS } from "../../baseline/dto-declarations";
import { BASELINE_REGISTRY } from "../../baseline/existing-debt";
import {
  REVIEWED_ENROLLMENT_RESUME_COVERAGE,
  REVIEWED_ENROLLMENT_RESUME_DTO_DECLARATIONS,
  REVIEWED_ENROLLMENT_RESUME_SOURCE_ALARMS,
} from "../../baseline/reviewed-enrollment-resume";
import { auditDtoDeclarations, discoverHttpDtoInventory } from "../../src/node/dto-inventory";
import { inspectSourceAlarmReviews } from "../../src/node/source-alarm-review";
import { scanSourceAlarms } from "../../src/node/source-inventory";

const repoRoot = resolve(import.meta.dir, "../../../..");
const route = "packages/server/src/routes/enrollment-resume.ts";
const auditLocator = "http:request_response:GET /api/security/audit-log";

test("the approved enrollment wire contract separates credential completion from lookup and audit", async () => {
  const resumeLocators = REVIEWED_ENROLLMENT_RESUME_DTO_DECLARATIONS.map((entry) => entry.locator);
  const scope = new Set([...resumeLocators, auditLocator]);
  const observations = (await discoverHttpDtoInventory(repoRoot)).filter((entry) => scope.has(entry.locator));
  const declarations = DTO_BASELINE_DECLARATIONS.filter((entry) => scope.has(entry.locator));
  expect(observations).toHaveLength(3);
  expect(auditDtoDeclarations({ observations, declarations }).ok).toBe(true);
  expect(declarations.filter((entry) => resumeLocators.includes(entry.locator)))
    .toEqual([...REVIEWED_ENROLLMENT_RESUME_DTO_DECLARATIONS]);

  const lookup = observations.find((entry) => entry.contract === "GET /api/enrollment/resume");
  const completion = observations.find((entry) => entry.contract === "POST /api/enrollment/resume");
  const audit = observations.find((entry) => entry.locator === auditLocator);
  expect(lookup?.structuralSignatures.join(" ")).not.toMatch(/pin:|recoveryCodes:|token:/);
  expect(completion?.structuralSignatures).toContain("request.body:{displayName:string;inviteId:string;pin:string}");
  expect(completion?.structuralSignatures).toContain("response.body:{landingRoomId:string;ok:boolean;recoveryCodes:string[]}");
  expect(audit?.structuralSignatures.join(" ")).toContain(
    '{actorId:string;ip:string;ts:string;userAgent:string}&{inviteId:string;kind:"invite_enrollment_resumed";landingRoomId:string;newUserId:string}',
  );
  for (const entry of REVIEWED_ENROLLMENT_RESUME_COVERAGE) {
    expect(BASELINE_REGISTRY.entries).toContainEqual(entry);
    expect(entry.classification).toBe("server_readable");
    expect(entry.releaseImpact).toBe("blocks_whole_product_claim");
  }
}, 120_000);

test("the enrollment observer warnings are two exact credential-free exclusions", async () => {
  const { alarms, errors } = await scanSourceAlarms({ repoRoot });
  expect(errors).toEqual([]);
  const routeAlarms = alarms.filter((alarm) => alarm.locator.startsWith(`${route}#`));
  expect(routeAlarms.map((alarm) => alarm.locator))
    .toEqual(REVIEWED_ENROLLMENT_RESUME_SOURCE_ALARMS.map((review) => review.locator));
  const inspection = inspectSourceAlarmReviews(routeAlarms, REVIEWED_ENROLLMENT_RESUME_SOURCE_ALARMS);
  expect(inspection.errors).toEqual([]);
  expect(inspection.counts.reviewedExclusion).toBe(2);

  const source = await readFile(resolve(repoRoot, route), "utf8");
  expect(source.match(/\bwarn\([^\n]*\)/gu)).toEqual([
    'warn("[enrollment-resume] failed to write completion audit")',
    'warn("[enrollment-resume] failed to refresh Room subscriptions")',
  ]);
}, 120_000);
