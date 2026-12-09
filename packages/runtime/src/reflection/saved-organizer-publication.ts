import { createPostgresJsCanonicalBridgeExecutor, type DirectDatabase, type PostgresJsCanonicalTransaction } from "@nautilo/db";
import { DurableSleepOrganizationUnavailableError, type DurableSleepClaim } from "@nautilo/reflection";
import {
  PostgresSemanticWorkStore,
  verifyRecordProductPostgresHandle,
  type RecordProductPostgresHandle,
  type RecordSemanticCommitmentPort,
} from "@nautilo/reflection-bridge/server";
import type { MemoryOperationBinding } from "@nautilo/types";

/** The current lease, retained answer, source owner locks and publication share one transaction. */
export function withSavedOrganizerPublication<Result>(input: Readonly<{
  db: Pick<DirectDatabase, "transaction">;
  claim: DurableSleepClaim;
  sealed: Uint8Array;
  commitments: RecordSemanticCommitmentPort;
  signal?: AbortSignal;
  assertEvidence(tx: PostgresJsCanonicalTransaction, binding: MemoryOperationBinding): Promise<void>;
  publish(held: RecordProductPostgresHandle, assertCurrent: () => Promise<void>): Promise<Result>;
}>): Promise<Result> {
  return input.db.transaction(async tx => {
    const executor = createPostgresJsCanonicalBridgeExecutor(tx);
    const held = await verifyRecordProductPostgresHandle({
      query: executor.query.bind(executor),
      transaction: use => use(executor),
    });
    const work = new PostgresSemanticWorkStore({handle: held, commitments: input.commitments});
    const saved = await work.readOrganizerProposalCheckpoint(input.claim, true);
    if (!saved || !Buffer.from(saved.sealed).equals(input.sealed)) throw new DurableSleepOrganizationUnavailableError();
    await input.assertEvidence(tx, saved.binding);
    const assertCurrent = async () => {
      input.signal?.throwIfAborted();
      if (!await work.isClaimCurrent(input.claim)) throw new DurableSleepOrganizationUnavailableError();
    };
    await assertCurrent();
    return input.publish(held, assertCurrent);
  }, {isolationLevel: "serializable"});
}
