import { createPostgresJsCanonicalBridgeExecutor, type DirectDatabase, type PostgresJsCanonicalTransaction } from "@nautilo/db";
import { DurableSleepOrganizationUnavailableError, type DurableSleepClaim } from "@nautilo/reflection";
import {
  PostgresSemanticWorkStore,
  verifyRecordProductPostgresHandle,
  type RecordProductPostgresHandle,
  type RecordSemanticCommitmentPort,
} from "@nautilo/reflection-bridge/server";
import type { MemoryOperationBinding } from "@nautilo/types";

/** A narrowed answer may publish only after this lease saved or reopened its exact checkpoint. */
export class SavedOrganizerPublications {
  private readonly sealedByClaim = new WeakMap<DurableSleepClaim, Uint8Array>();

  constructor(
    private readonly db: Pick<DirectDatabase, "transaction">,
    private readonly work: PostgresSemanticWorkStore,
    private readonly commitments: RecordSemanticCommitmentPort,
  ) {}

  remember(claim: DurableSleepClaim, sealed: Uint8Array): void {
    if (this.work.hasNarrowedOrganizerQuestion(claim)) this.sealedByClaim.set(claim, sealed);
  }

  async save(claim: DurableSleepClaim, binding: MemoryOperationBinding, sealed: Uint8Array): Promise<void> {
    await this.work.saveOrganizerProposalCheckpoints([{claim, binding, sealed}]);
    this.remember(claim, sealed);
  }

  async publish<Result>(input: Readonly<{
    claim: DurableSleepClaim;
    signal?: AbortSignal;
    publishOrdinary(): Promise<Result>;
    assertEvidence(tx: PostgresJsCanonicalTransaction, binding: MemoryOperationBinding): Promise<void>;
    publishSaved(held: RecordProductPostgresHandle, assertCurrent: () => Promise<void>): Promise<Result>;
  }>): Promise<Result> {
    if (!this.work.hasNarrowedOrganizerQuestion(input.claim)) return input.publishOrdinary();
    const sealed = this.sealedByClaim.get(input.claim);
    if (!sealed) throw new DurableSleepOrganizationUnavailableError();
    return this.db.transaction(async tx => {
      const executor = createPostgresJsCanonicalBridgeExecutor(tx);
      const held = await verifyRecordProductPostgresHandle({
        query: executor.query.bind(executor),
        transaction: use => use(executor),
      });
      const work = new PostgresSemanticWorkStore({handle: held, commitments: this.commitments});
      const saved = await work.readOrganizerProposalCheckpoint(input.claim, true);
      if (!saved || !Buffer.from(saved.sealed).equals(sealed)) throw new DurableSleepOrganizationUnavailableError();
      await input.assertEvidence(tx, saved.binding);
      const assertCurrent = async () => {
        input.signal?.throwIfAborted();
        if (!await work.isClaimCurrent(input.claim)) throw new DurableSleepOrganizationUnavailableError();
      };
      await assertCurrent();
      return input.publishSaved(held, assertCurrent);
    }, {isolationLevel: "serializable"});
  }
}
