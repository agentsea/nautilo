import { expect, test } from "bun:test";
import { freshForegroundActivationState, routedRoomJournalEligible } from "../../src/executors/langgraph-executor";
import { freshForkActivationState } from "../../src/executors/fork-langgraph-executor";

const routed = {
  roomId: "room", agentId: "agent", causalHumanUserId: "human", currentMessageId: 10,
  humanAlreadyPersisted: true, explicitlySelected: false,
};

test("a routed group message can refresh its Journal without direct Human privileges", () => {
  expect(routedRoomJournalEligible(routed)).toBe(true);
  expect(freshForegroundActivationState(routed).trustedExecutionEntrypoint).toBeNull();
  expect(freshForkActivationState(routed).trustedExecutionEntrypoint).toBeNull();
});

test("Journal recovery requires a persisted Human trigger in a conversational Room", () => {
  for (const change of [
    { currentMessageId: undefined }, { currentMessageId: 0 }, { currentMessageId: 1.5 },
    { roomId: "" }, { causalHumanUserId: "" }, { explicitlySelected: undefined },
    { explicitlySelected: true }, { humanAlreadyPersisted: false },
    { scopeId: "other" }, { taskRun: true }, { subagentRun: true },
    { metadata: { originatedBy: "task" } }, { metadata: { originatedBy: "connected_web_operation" } },
  ]) expect(routedRoomJournalEligible({ ...routed, ...change })).toBe(false);
});
