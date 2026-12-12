import { expect, test } from "bun:test";
import { LatticeCrypto, seededRng } from "../../src/crypto/index.ts";
import {
  DeviceProviderStateVaultV2,
  restoreSealedProviderStateV2,
} from "../../src/device/v2-state-vault.ts";
import { OpenMlsV2GroupProvider } from "../../src/group/v2-openmls.ts";
import { cryptoDeviceId, cryptoDomainId, domainEpoch } from "../../src/v2-types/ids.ts";
import { utf8 } from "../../src/util/bytes.ts";
import fixture from "../fixtures/openmls-existing-state.json";

test("the rebuilt OpenMLS reads encrypted provider state and content from the previous WASM", async () => {
  // The prior WASM created a synthetic device, committed once, then sealed its
  // state and encrypted a message with the resulting Human domain root.
  const saved = fixture.snapshot;
  const deviceId = cryptoDeviceId(saved.deviceId);
  const crypto = new LatticeCrypto(seededRng(961));
  const vault = DeviceProviderStateVaultV2.fromKey(crypto, deviceId, new Uint8Array(32).fill(0x5a));
  const provider = new OpenMlsV2GroupProvider(crypto, vault);
  const active = restoreSealedProviderStateV2({
    providerId: saved.providerId,
    domainId: cryptoDomainId(saved.domainId),
    deviceId,
    revision: domainEpoch(saved.revision),
    snapshotKind: "active",
    ciphertext: Buffer.from(saved.ciphertext, "base64"),
  });
  await provider.initialize();
  expect(provider.publicHead(active).epoch).toBe(domainEpoch(saved.revision));

  const roots = await provider.exportDomainRoots(active);
  const plaintext = crypto.aeadOpen(
    roots.human,
    Buffer.from(fixture.message, "base64"),
    utf8("openmls-compatibility-fixture"),
  );
  expect(plaintext).toEqual(utf8("A message encrypted before the OpenMLS rebuild."));

  const next = await provider.prepareCommit({ active });
  const applied = provider.applyCandidate({ active, candidate: next.localCandidate });
  expect(applied.status).toBe("applied");
  expect(provider.publicHead(applied.active).epoch).toBe(domainEpoch(saved.revision + 1));
  expect((await provider.exportDomainRoots(applied.active)).human).not.toEqual(roots.human);
});
