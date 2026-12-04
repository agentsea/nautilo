import { createHash } from "node:crypto";
import { REFLECTION_RECORD_BYTE_LIMITS } from "@nautilo/db";
import type { AuthorityProjectionCommitmentPort } from "./authority-contracts";

export class InvalidColdProofCell extends Error {}

const MAX_BYTES = REFLECTION_RECORD_BYTE_LIMITS.sealedCheckpoint;
// Half the ciphertext budget leaves room for base64, the authenticated
// 64-character cell binding, an ordinal and the AES-GCM envelope.
const CHUNK_BYTES = Math.floor(MAX_BYTES / 2);
type Codec = Pick<AuthorityProjectionCommitmentPort, "sealCheckpoint" | "openSealedCheckpoint">;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function sealColdProofCell(codec: Codec, binding: string, value: unknown) {
  const exact = JSON.stringify([binding, "value", value]);
  const bytes = Buffer.from(exact, "utf8");
  // The authority checkpoint codec adds one version byte, 12 nonce bytes
  // and 16 tag bytes. Verify the actual sealed length at the storage edge too.
  if (bytes.length + 29 <= MAX_BYTES) return { head: codec.sealCheckpoint(exact), chunks: [] };
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
    const body = bytes.subarray(offset, offset + CHUNK_BYTES).toString("base64");
    chunks.push(codec.sealCheckpoint(JSON.stringify([binding, "part", chunks.length, body])));
  }
  return { head: codec.sealCheckpoint(JSON.stringify([binding, "chunks", chunks.length, digest(bytes)])), chunks };
}

export async function openColdProofCell(codec: Codec, binding: string, head: Uint8Array, part: (i: number) => Promise<Uint8Array | null>) {
  const decode = (sealed: Uint8Array) => {
    try {
      const row: unknown = JSON.parse(codec.openSealedCheckpoint(sealed));
      if (Array.isArray(row) && row[0] === binding) return row as unknown[];
    } catch { /* Normalize all invalid encrypted-state failures. */ }
    throw new InvalidColdProofCell();
  };
  const header = decode(head);
  if (header[1] === "value") return header[2];
  if (header[1] !== "chunks" || typeof header[2] !== "number" || !Number.isSafeInteger(header[2]) || header[2] < 1) throw new InvalidColdProofCell();
  const buffers: Buffer[] = [];
  for (let i = 0; i < header[2]; i++) {
    const sealed = await part(i);
    if (!sealed) throw new InvalidColdProofCell();
    const row = decode(sealed);
    if (row[1] !== "part" || row[2] !== i || typeof row[3] !== "string") throw new InvalidColdProofCell();
    buffers.push(Buffer.from(row[3], "base64"));
  }
  const joined = Buffer.concat(buffers);
  if (digest(joined) !== header[3]) throw new InvalidColdProofCell();
  const original: unknown = JSON.parse(joined.toString("utf8"));
  if (!Array.isArray(original) || original[0] !== binding || original[1] !== "value") throw new InvalidColdProofCell();
  return original[2] as unknown;
}
