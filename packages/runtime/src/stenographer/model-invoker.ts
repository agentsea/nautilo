import { HumanMessage, type BaseMessage } from "@langchain/core/messages";
import {
  invokeChatModelWithFallback,
  isPreparedContextExceededError,
  MemoryProviderOutcomeUnknownError,
  SurplusOutcomeUnknownError,
  type UsageCallType,
  type ForegroundChatFundingSession,
} from "@nautilo/agent";

function extractText(message: BaseMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((part) =>
      typeof part === "string"
        ? part
        : part && typeof part === "object" && "text" in part
          ? String((part as { text: unknown }).text)
          : "",
    )
    .join("");
}

export interface RoomSideModelInvocationPolicy {
  readonly maximumElapsedMs?: number;
  readonly modelFallbackMode: "agent_chain" | "none";
  readonly sameModelRetryMode: "none" | "short";
}

export { runBackgroundModelWithDeadline as runRoomSideModelWithDeadline } from "../background-processing/model-invocation";
import { runBackgroundModelInvocation } from "../background-processing/model-invocation";

export function classifyRoomSideInvocationFailure(
  error: unknown,
): unknown {
  return error;
}

/** Exact Stenographer input still exists but its Human authority is disabled. */
export class StenographerInputAuthorityUnavailableError extends Error {
  constructor() {
    super("Stenographer input authority is unavailable");
  }
}

export function createRoomSideModelInvoker(opts: {
  modelId: string;
  userId?: string;
  roomId: string;
  laneKey: string;
  callType: Extract<
    UsageCallType,
    "room_stenographer" | "room_reflection" | "room_event_compaction"
  >;
  operationId: string;
  invocationPolicy?: RoomSideModelInvocationPolicy;
  fundingSession?: ForegroundChatFundingSession;
  /** Trusted admission for one same-model marketplace retry without a provider pin. */
  allowUnpinnedSurplusRetry?: true;
  /** Injectable Surplus transport for hermetic wire acceptance. */
  surplusFetchImpl?: typeof fetch;
  /** Final live fence at the direct or marketplace provider-attempt seam. */
  beforeProviderDispatch?: (signal?: AbortSignal) => Promise<void>;
  assertCurrent?: () => Promise<void>;
}): (prompt: string, signal?: AbortSignal, onDispatch?: () => void) => Promise<string> {
  return async (prompt, signal, onDispatch) => {
    if (signal?.aborted) throw new Error("room_side_model_aborted");
    await opts.assertCurrent?.();
    const beforeProviderDispatch = onDispatch === undefined ? opts.beforeProviderDispatch : async (wireSignal?: AbortSignal) => {
      // Routing can wait past the original authorization. Recheck before a
      // recovery guard spends its one approved attempt.
      await opts.assertCurrent?.();
      await opts.beforeProviderDispatch?.(wireSignal);
      onDispatch();
    };
    try {
      const { response } = await runBackgroundModelInvocation({
        usage: {
          callType: opts.callType,
          // Maintenance has no inferred causal Human; Room ownership is not attribution.
          userId: opts.fundingSession === undefined ? null : opts.userId ?? null,
          roomId: opts.roomId,
          metadata: { operationId: opts.operationId },
        },
        ...(signal === undefined ? {} : { signal }),
        ...(opts.invocationPolicy === undefined ? {} : { maximumElapsedMs: opts.invocationPolicy.maximumElapsedMs }),
        invoke: (invocationSignal) => {
          return invokeChatModelWithFallback(
            [new HumanMessage(prompt)],
            [],
            opts.modelId,
            opts.userId ?? "",
            null,
            opts.laneKey,
            invocationSignal === undefined ? undefined : { signal: invocationSignal },
            {
              ...(opts.fundingSession === undefined
                ? { serverFundedService: "shared_memory_maintenance" as const }
                : { fundingSession: opts.fundingSession }),
              reasoningOutput: false,
              ...(opts.allowUnpinnedSurplusRetry === true
                ? { allowUnpinnedSurplusRetry: true as const }
                : {}),
              ...(beforeProviderDispatch === undefined ? {} : { beforeProviderDispatch }),
              ...(opts.surplusFetchImpl === undefined ? {} : {
                surplusFetchImpl: opts.surplusFetchImpl,
              }),
              modelFallbackMode: opts.fundingSession === undefined ? opts.invocationPolicy?.modelFallbackMode ?? "agent_chain" : "none",
              ...(opts.invocationPolicy === undefined ? {} : {
                sameModelRetryMode: opts.invocationPolicy.sameModelRetryMode,
                ...(opts.invocationPolicy.maximumElapsedMs === undefined ? {} : {
                  providerTimeoutMs: opts.invocationPolicy.maximumElapsedMs,
                }),
              }),
            },
          );
        },
      });
      return extractText(response);
    } catch (error) {
      throw classifyRoomSideInvocationFailure(error);
    }
  };
}

export function mapModelFailure(
  error: unknown,
): "provider" | "provider_outcome_unknown" | "input_authority_unavailable" | "input_too_large" | "timeout" | "unknown" {
  if (error instanceof StenographerInputAuthorityUnavailableError) {
    return "input_authority_unavailable";
  }
  if (error instanceof SurplusOutcomeUnknownError || error instanceof MemoryProviderOutcomeUnknownError) {
    return "provider_outcome_unknown";
  }
  if (isPreparedContextExceededError(error)) return "input_too_large";
  const text = error instanceof Error
    ? error.message.toLowerCase()
    : String(error).toLowerCase();
  if (
    text.includes("deadline_exceeded")
    || text.includes("timeout")
    || text.includes("timed out")
    || text.includes("abort")
  ) {
    return "timeout";
  }
  if (
    text.includes("provider")
    || text.includes("model")
    || text.includes("api key")
    || text.includes("rate limit")
  ) {
    return "provider";
  }
  return "unknown";
}
