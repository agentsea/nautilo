import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  reflectionAdminStatusSchema,
  type ReflectionAdminStatus,
  type ReflectionProtectedAuthorityStatus,
} from "@nautilo/types";
import { getUserCapabilities } from "@nautilo/trust";
import { error as logError } from "@nautilo/logger";

export const REFLECTION_STATUS_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface ReflectionStatusQueryInput {
  now: Date;
  since: Date;
  until: Date;
  includeRecovery?: boolean;
}

export type QueryReflectionStatus = (
  input: ReflectionStatusQueryInput,
) => Promise<ReflectionAdminStatus>;

export interface ReflectionStatusRoutesDeps {
  queryStatus: QueryReflectionStatus;
  queryRecoveryStatus?: (
    input: ReflectionStatusQueryInput,
  ) => Promise<Pick<ReflectionAdminStatus, "providerSucceededResultMissing" | "resumedFromSavedProposal" | "quarantinedByReason">>;
  queryAssessmentReasons?: () => Promise<NonNullable<ReflectionAdminStatus["assessmentReasons"]>>;
  queryAuthorityStatus?: (
    input: ReflectionStatusQueryInput,
  ) => Promise<ReflectionProtectedAuthorityStatus>;
  hasCapability?: ((userId: string) => Promise<boolean>) | undefined;
  now?: (() => Date) | undefined;
}

async function requireServerSettingsRead(
  request: FastifyRequest,
  reply: FastifyReply,
  hasCapability: (userId: string) => Promise<boolean>,
): Promise<boolean> {
  const userId = request.sessionUserId;
  if (!userId) {
    reply.code(401).send({ error: "Authentication required" });
    return false;
  }
  if (!(await hasCapability(userId))) {
    reply.code(403).send({ error: "read_server_settings capability required" });
    return false;
  }
  return true;
}

/** Content-free Reflection/Sleep diagnostics for server operators. */
export function reflectionStatusRoutes(
  app: FastifyInstance,
  deps: ReflectionStatusRoutesDeps,
): void {
  const hasCapability = deps.hasCapability ?? (async (userId: string) => {
    try {
      return (await getUserCapabilities(userId)).includes("read_server_settings");
    } catch {
      return false;
    }
  });
  const now = deps.now ?? (() => new Date());

  app.get<{ Querystring: { recovery?: string; retired?: string; assessment?: string; embeddings?: string; ownerHolds?: string; journalCapacity?: string } }>("/api/admin/reflection-status", async (request, reply) => {
    if (!(await requireServerSettingsRead(request, reply, hasCapability))) return;
    const includeRecovery = request.query.recovery === "1";
    const until = now();
    const since = new Date(until.getTime() - REFLECTION_STATUS_WINDOW_MS);
    let status: ReflectionAdminStatus;
    try {
      const input = { now: until, since, until };
      const [ordinaryStatus, protectedAuthority, recoveryStatus, assessmentReasons] = await Promise.all([
        deps.queryStatus({ ...input, ...(includeRecovery ? { includeRecovery } : {}) }),
        deps.queryAuthorityStatus?.(input),
        includeRecovery ? recoveryDetails(deps.queryRecoveryStatus, input) : undefined,
        includeRecovery && request.query.assessment === "1" && deps.queryAssessmentReasons
          ? assessmentDetails(deps.queryAssessmentReasons) : undefined,
      ]);
      // Existing clients validate a strict schema. New clients explicitly
      // advertise support for the optional historical count on the wire.
      const { retiredProviderOutcomes, assessmentReasons: _unused, ...compatibleStatus } = ordinaryStatus;
      if (recoveryStatus?.quarantinedByReason && request.query.embeddings !== "1") {
        delete recoveryStatus.quarantinedByReason.embeddingUnavailable;
      }
      if (recoveryStatus?.quarantinedByReason && request.query.journalCapacity !== "1") {
        delete recoveryStatus.quarantinedByReason.journalCapacity;
      }
      const { disabledOwnerHolds: _held, ...current } = ordinaryStatus.current;
      const { pendingDisabledOwner: _heldProjection, ...projections } = ordinaryStatus.projections;
      const includeOwnerHolds = includeRecovery && request.query.ownerHolds === "1";
      status = {
        ...compatibleStatus,
        current: includeOwnerHolds ? ordinaryStatus.current : current,
        projections: includeOwnerHolds ? ordinaryStatus.projections : projections,
        ...(includeRecovery && request.query.retired === "1" && retiredProviderOutcomes !== undefined
          ? { retiredProviderOutcomes } : {}),
        ...(recoveryStatus ?? {}),
        ...(assessmentReasons === undefined ? {} : { assessmentReasons }),
        ...(protectedAuthority === undefined ? {} : { protectedAuthority }),
      };
    } catch (error) {
      logError("[reflection-status] query failed", {
        failureCode: "reflection_status_query_failed",
        errorCode: typeof error === "object" && error !== null && "code" in error
          && typeof error.code === "string"
          ? error.code
          : null,
      });
      return reply.code(500).send({ error: "Reflection status unavailable" });
    }

    const parsed = reflectionAdminStatusSchema.safeParse(status);
    if (!parsed.success) {
      logError("[reflection-status] projection invalid", {
        failureCode: "reflection_status_projection_invalid",
        issues: parsed.error.issues.map((issue) => ({
          code: issue.code,
          path: issue.path.join("."),
        })),
      });
      return reply.code(500).send({ error: "Reflection status unavailable" });
    }
    return reply.send(parsed.data);
  });
}

const recoverySchema = reflectionAdminStatusSchema.pick({
  providerSucceededResultMissing: true, resumedFromSavedProposal: true, quarantinedByReason: true,
}).strict();
async function recoveryDetails(
  query: ReflectionStatusRoutesDeps["queryRecoveryStatus"], input: ReflectionStatusQueryInput,
) {
  if (!query) return undefined;
  try {
    return recoverySchema.parse(await query(input));
  } catch {
    logError("[reflection-status] supplemental recovery details unavailable", {
      failureCode: "reflection_recovery_diagnostics_unavailable",
    });
    return undefined;
  }
}

async function assessmentDetails(query: NonNullable<ReflectionStatusRoutesDeps["queryAssessmentReasons"]>) {
  try {
    return reflectionAdminStatusSchema.shape.assessmentReasons.unwrap().parse(await query());
  } catch {
    logError("[reflection-status] assessment reasons unavailable", {
      failureCode: "reflection_assessment_reasons_unavailable",
    });
    return undefined;
  }
}
