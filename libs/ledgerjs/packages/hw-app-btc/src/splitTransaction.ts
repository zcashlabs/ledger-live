import { log } from "@ledgerhq/logs";
import type {
  Transaction,
  TransactionInput,
  TransactionOutput,
  SaplingData,
  SaplingSpendDescriptionV5,
  SaplingOutputDescriptionV5,
  OrchardAction,
  OrchardData,
} from "./types";
import { getVarint } from "./varint";
import { formatTransactionDebug } from "./debug";
import {
  zCashOutCiphertextSize,
  zCashEncCiphertextSize,
  zCashProofsSaplingSize,
  zCashV6Version,
  zCashV6VersionGroupId,
  zCashV7Version,
  zCashV7VersionGroupId,
} from "./constants";

export function splitTransaction(
  transactionHex: string,
  isSegwitSupported: boolean | null | undefined = false,
  hasExtraData = false,
  additionals: Array<string> = [],
): Transaction {
  const inputs: TransactionInput[] = [];
  const outputs: TransactionOutput[] = [];
  let witness = false;
  let offset = 0;
  const timestamp = Buffer.alloc(0);
  let nExpiryHeight = Buffer.alloc(0);
  let nVersionGroupId = Buffer.alloc(0);
  let extraData = Buffer.alloc(0);
  let witnessScript, locktime;
  const isDecred = additionals.includes("decred");
  const isZcash = additionals.includes("zcash");
  const transaction = Buffer.from(transactionHex, "hex");
  const version = transaction.slice(offset, offset + 4);
  const isZcashv5 = isZcash && version.equals(Buffer.from([0x05, 0x00, 0x00, 0x80]));
  const isZcashv6 = isZcash && version.equals(zCashV6Version);
  const isZcashv7 = isZcash && version.equals(zCashV7Version);
  if (isZcashv7) {
    const t = splitZcashV7Transaction(transaction, version);
    log("btc", `splitTransaction ${transactionHex}:\n${formatTransactionDebug(t)}`);
    return t;
  }
  const overwinter =
    version.equals(Buffer.from([0x03, 0x00, 0x00, 0x80])) ||
    version.equals(Buffer.from([0x04, 0x00, 0x00, 0x80])) ||
    version.equals(Buffer.from([0x05, 0x00, 0x00, 0x80])) ||
    // v3/v4/v5 match on the version word alone because the other overwinter-style
    // chains share those layouts under their own currency id. v6 is Zcash's alone,
    // so it is gated on isZcash: otherwise a v6 hex carrying non-Zcash additionals
    // would take this branch but not the isZcashv5Plus one below, consume only 8
    // header bytes, and read the input count off the consensus branch id.
    isZcashv6;
  // A v6 (ZIP-229) reuses the v5 header and transparent layout, so the two are read
  // the same way. Their shielded sections differ, and only a v5 one is parsed below.
  const isZcashv5Plus = isZcashv5 || isZcashv6;
  offset += 4;
  if (isSegwitSupported && transaction[offset] === 0 && transaction[offset + 1] !== 0) {
    offset += 2;
    witness = true;
  }

  if (overwinter) {
    nVersionGroupId = transaction.slice(offset, 4 + offset);
    offset += 4;
  }
  // ZIP-229 pins the v6 version group id. Refuse anything else before the fixed-offset
  // header read below commits to the v6 layout: a variant format sharing the version
  // word would be misframed rather than rejected.
  if (isZcashv6 && !nVersionGroupId.equals(zCashV6VersionGroupId)) {
    throw new Error(
      `splitTransaction: unexpected Zcash v6 version group id ${nVersionGroupId.toString("hex")}`,
    );
  }
  if (isZcashv5Plus) {
    // ZIP-233 (zcash_unstable="nu7" + feature="zip-233") would add 8 bytes of
    // zip233Amount after expiryHeight; if that activates, offset += 12 under-reads
    // a v6 header and every field that follows lands at the wrong position.
    locktime = transaction.slice(offset + 4, offset + 8);
    nExpiryHeight = transaction.slice(offset + 8, offset + 12);
    offset += 12;
  }
  let varint = getVarint(transaction, offset);
  const numberInputs = varint[0];
  offset += varint[1];

  for (let i = 0; i < numberInputs; i++) {
    const prevout = transaction.slice(offset, offset + 36);
    offset += 36;
    let script = Buffer.alloc(0);
    let tree = Buffer.alloc(0);

    //No script for decred, it has a witness
    if (!isDecred) {
      varint = getVarint(transaction, offset);
      offset += varint[1];
      script = transaction.slice(offset, offset + varint[0]);
      offset += varint[0];
    } else {
      //Tree field
      tree = transaction.slice(offset, offset + 1);
      offset += 1;
    }

    const sequence = transaction.slice(offset, offset + 4);
    offset += 4;
    inputs.push({
      prevout,
      script,
      sequence,
      tree,
    });
  }
  varint = getVarint(transaction, offset);
  const numberOutputs = varint[0];
  offset += varint[1];
  for (let i = 0; i < numberOutputs; i++) {
    const amount = transaction.slice(offset, offset + 8);
    offset += 8;

    if (isDecred) {
      //Script version
      offset += 2;
    }

    varint = getVarint(transaction, offset);
    offset += varint[1];
    const script = transaction.slice(offset, offset + varint[0]);
    offset += varint[0];
    outputs.push({
      amount,
      script,
    });
  }

  let sapling: SaplingData | undefined;
  let orchard: OrchardData | undefined;
  if (hasExtraData) {
    // A v6 is deliberately excluded: ZIP-229 adds an Ironwood pool this parser does
    // not model, so reading its shielded section as a v5 one would misreport it.
    // Callers that need it work from the raw bytes instead.
    if (isZcashv5) {
      ({ sapling, offset } = splitSaplingPart(transaction, offset));

      ({ orchard, offset } = splitOrchardPart(transaction, offset));

      extraData = transaction.subarray(offset);
    }
  }

  if (witness) {
    witnessScript = transaction.slice(offset, -4);
    locktime = transaction.slice(transaction.length - 4);
  } else if (!isZcashv5Plus) {
    locktime = transaction.slice(offset, offset + 4);
  }

  offset += 4;

  if ((overwinter || isDecred) && !isZcashv5Plus) {
    nExpiryHeight = transaction.slice(offset, offset + 4);
    offset += 4;
  }

  if (hasExtraData) {
    if (!isZcashv5Plus) {
      extraData = transaction.slice(offset);
    }
  }

  //Get witnesses for Decred
  if (isDecred) {
    varint = getVarint(transaction, offset);
    offset += varint[1];

    if (varint[0] !== numberInputs) {
      throw new Error("splitTransaction: incoherent number of witnesses");
    }

    for (let i = 0; i < numberInputs; i++) {
      //amount
      offset += 8;
      //block height
      offset += 4;
      //block index
      offset += 4;
      //Script size
      varint = getVarint(transaction, offset);
      offset += varint[1];
      const script = transaction.slice(offset, offset + varint[0]);
      offset += varint[0];
      inputs[i].script = script;
    }
  }

  const t: Transaction = {
    version,
    inputs,
    outputs,
    locktime,
    witness: witnessScript,
    timestamp,
    nVersionGroupId,
    nExpiryHeight,
    extraData,
    sapling,
    orchard,
  };
  log("btc", `splitTransaction ${transactionHex}:\n${formatTransactionDebug(t)}`);
  return t;
}

/**
 * Splits the Sapling part of a Zcash v5 transaction buffer according to https://zips.z.cash/zip-0225
 */
function splitSaplingPart(
  transaction: Buffer,
  offset: number,
): { sapling?: SaplingData; offset: number } {
  let varint = getVarint(transaction, offset);
  const nSpendsSapling = varint[0];
  offset += varint[1];

  const vSpendsSapling: SaplingSpendDescriptionV5[] = [];
  for (let i = 0; i < nSpendsSapling; i++) {
    const cv = transaction.slice(offset, offset + 32);
    offset += 32;
    const nullifier = transaction.slice(offset, offset + 32);
    offset += 32;
    const rk = transaction.slice(offset, offset + 32);
    offset += 32;

    vSpendsSapling.push({
      cv,
      nullifier,
      rk,
    } as SaplingSpendDescriptionV5);
  }

  varint = getVarint(transaction, offset);
  const nOutputsSapling = varint[0];
  offset += varint[1];
  const vOutputSapling: SaplingOutputDescriptionV5[] = [];

  for (let i = 0; i < nOutputsSapling; i++) {
    const cv = transaction.slice(offset, offset + 32);

    offset += 32;
    const cmu = transaction.slice(offset, offset + 32);

    offset += 32;
    const ephemeralKey = transaction.slice(offset, offset + 32);
    offset += 32;

    const encCiphertext = transaction.slice(offset, offset + zCashEncCiphertextSize);
    offset += zCashEncCiphertextSize;

    const outCiphertext = transaction.slice(offset, offset + zCashOutCiphertextSize);
    offset += zCashOutCiphertextSize;

    vOutputSapling.push({
      cv,
      cmu,
      ephemeralKey,
      encCiphertext,
      outCiphertext,
    } as SaplingOutputDescriptionV5);
  }

  let valueBalanceSapling = Buffer.alloc(0);
  if (nSpendsSapling + nOutputsSapling > 0) {
    valueBalanceSapling = transaction.slice(offset, offset + 8);
    offset += 8;
  }

  let anchorSapling = Buffer.alloc(0);
  if (nSpendsSapling > 0) {
    anchorSapling = transaction.slice(offset, offset + 32);
    offset += 32;
  }

  let vSpendProofsSapling = Buffer.alloc(0);
  let vSpendAuthSigsSapling = Buffer.alloc(0);
  if (nSpendsSapling > 0) {
    vSpendProofsSapling = transaction.slice(
      offset,
      offset + zCashProofsSaplingSize * nSpendsSapling,
    );
    offset += zCashProofsSaplingSize * nSpendsSapling;

    vSpendAuthSigsSapling = transaction.slice(offset, offset + 64 * nSpendsSapling);
    offset += 64 * nSpendsSapling;
  }

  let vOutputProofsSapling = Buffer.alloc(0);
  if (nOutputsSapling > 0) {
    vOutputProofsSapling = transaction.slice(
      offset,
      offset + zCashProofsSaplingSize * nOutputsSapling,
    );
    offset += zCashProofsSaplingSize * nOutputsSapling;
  }

  let bindingSigSapling = Buffer.alloc(0);
  if (nSpendsSapling + nOutputsSapling > 0) {
    bindingSigSapling = transaction.slice(offset, offset + 64);
    offset += 64;
  }

  let sapling: SaplingData | undefined;
  if (nSpendsSapling + nOutputsSapling > 0) {
    sapling = {
      nSpendsSapling,
      vSpendsSapling,
      nOutputsSapling,
      vOutputSapling,
      valueBalanceSapling,
      anchorSapling,
      vSpendProofsSapling,
      vSpendAuthSigsSapling,
      vOutputProofsSapling,
      bindingSigSapling,
    } as SaplingData;
  }

  return { sapling, offset };
}

/**
 * Splits the Orchard part of a Zcash v5 transaction buffer according to https://zips.z.cash/zip-0225
 */
function splitOrchardPart(
  transaction: Buffer,
  offset: number,
): { orchard?: OrchardData; offset: number } {
  // orchard
  let varint = getVarint(transaction, offset);
  const nActionsOrchard = varint[0];
  offset += varint[1];

  let orchard: OrchardData | undefined;
  if (nActionsOrchard > 0) {
    const actionsOrchard: OrchardAction[] = [];

    for (let i = 0; i < nActionsOrchard; i++) {
      const cv = transaction.subarray(offset, offset + 32);
      offset += 32;
      const nullifier = transaction.subarray(offset, offset + 32);
      offset += 32;
      const rk = transaction.subarray(offset, offset + 32);
      offset += 32;
      const cmx = transaction.subarray(offset, offset + 32);
      offset += 32;
      const ephemeralKey = transaction.subarray(offset, offset + 32);
      offset += 32;
      const encCiphertext = transaction.subarray(offset, offset + zCashEncCiphertextSize);
      offset += zCashEncCiphertextSize;
      const outCiphertext = transaction.subarray(offset, offset + zCashOutCiphertextSize);
      offset += zCashOutCiphertextSize;

      const action: OrchardAction = {
        cv,
        nullifier,
        rk,
        cmx,
        ephemeralKey,
        encCiphertext,
        outCiphertext,
      };

      actionsOrchard.push(action);
    }

    // flag field
    const flagsOrchard = transaction.subarray(offset, offset + 1);
    offset += 1;
    // value balance orchard
    const valueBalanceOrchard = transaction.subarray(offset, offset + 8);
    offset += 8;

    const anchorOrchard = transaction.subarray(offset, offset + 32);
    offset += 32;

    // read the size of proof
    varint = getVarint(transaction, offset);
    const sizeProofsOrchard = transaction.subarray(offset, offset + varint[1]);
    offset += varint[1];

    // proof field
    const proofsOrchard = transaction.subarray(offset, offset + varint[0]);
    offset += varint[0];

    // vSpendAuthSigsOrchard field
    const vSpendAuthSigsOrchard = transaction.subarray(offset, offset + nActionsOrchard * 64);
    offset += nActionsOrchard * 64;

    // bindingSigOrchard
    const bindingSigOrchard = transaction.subarray(offset, offset + 64);
    offset += 64;

    orchard = {
      vActions: actionsOrchard,
      flags: flagsOrchard,
      valueBalance: valueBalanceOrchard,
      anchor: anchorOrchard,
      sizeProofs: sizeProofsOrchard,
      proofs: proofsOrchard,
      vSpendsAuthSigs: vSpendAuthSigsOrchard,
      bindingSig: bindingSigOrchard,
    } as OrchardData;
  }

  return { orchard, offset };
}

const V7_BUNDLE_TYPE_TRANSPARENT = 0;
const V7_BUNDLE_VARIANT_0 = 0;
const V7_PQ_INPUT_SIZE = 36 + 4; // outpoint (36) + nSequence (4)
const V7_PQ_OUTPUT_SIZE = 8 + 1 + 1 + 32; // value (8) + format (1) + scheme (1) + commitment (32)
// Matches `zcash_encoding::MAX_COMPACT_SIZE` (`CompactSize::read_t` upper bound).
const V7_MAX_COMPACT_SIZE = 0x02000000;

function ensureV7Range(buf: Buffer, offset: number, length: number): void {
  if (offset < 0 || length < 0 || offset + length > buf.length) {
    throw new Error("splitTransaction: truncated Zcash v7 transaction");
  }
}

/**
 * Reads a canonical unsigned CompactSize value for Zcash v7 transactions.
 *
 * Uses `readUInt16LE`/`readUInt32LE` directly instead of `getVarint` (whose
 * `<< 24` bit-shift yields negative signed 32-bit integers for values >= 2^31),
 * rejects non-canonical encodings, and enforces `CompactSize::read_t`'s
 * `0x02000000` maximum.
 */
function readV7CompactSize(buf: Buffer, offset: number): [number, number] {
  ensureV7Range(buf, offset, 1);
  const first = buf[offset];
  if (first < 0xfd) {
    return [first, 1];
  }
  if (first === 0xfd) {
    ensureV7Range(buf, offset, 3);
    const value = buf.readUInt16LE(offset + 1);
    if (value < 0xfd) {
      throw new Error("splitTransaction: non-canonical Zcash v7 CompactSize");
    }
    return [value, 3];
  }
  if (first === 0xfe) {
    ensureV7Range(buf, offset, 5);
    const value = buf.readUInt32LE(offset + 1);
    if (value <= 0xffff) {
      throw new Error("splitTransaction: non-canonical Zcash v7 CompactSize");
    }
    if (value > V7_MAX_COMPACT_SIZE) {
      throw new Error(
        `splitTransaction: Zcash v7 CompactSize ${value} exceeds maximum (0x02000000)`,
      );
    }
    return [value, 5];
  }
  ensureV7Range(buf, offset, 9);
  const hi = buf.readUInt32LE(offset + 5);
  if (hi === 0) {
    throw new Error("splitTransaction: non-canonical Zcash v7 CompactSize");
  }
  throw new Error("splitTransaction: Zcash v7 CompactSize exceeds maximum (0x02000000)");
}

/**
 * Splits a ZIP-248 Zcash v7 transaction, validating the common 16-byte header
 * (no `nLockTime` in the header; non-zero `nConsensusBranchId`) and the three
 * TLV bundle maps (`mValuePoolDeltas`, `mEffectBundles`, `mAuthBundles`), and
 * extracting legacy transparent inputs (with `script` populated from
 * transparent auth bundle `(0, 0)`), legacy transparent outputs, and
 * transparent `lock_time`.
 *
 * The transparent `(0, 0)` bundle layout follows ZIP-248 together with
 * `librustzcash`/Zebra's proposed ZIP-248 PQ-transparent extension (matching
 * NU8 testnet vectors byte-for-byte). Non-transparent bundles (coinbase,
 * Sapling, Orchard, Ironwood, etc.) and PQ transparent entries are
 * structurally validated/skipped and left unparsed; unknown transparent
 * variants `(0, variant != 0)` are rejected rather than failing open.
 */
function splitZcashV7Transaction(transaction: Buffer, version: Buffer): Transaction {
  // Common header: header (4) + nVersionGroupId (4) + nConsensusBranchId (4) + nExpiryHeight (4)
  ensureV7Range(transaction, 0, 16);
  const nVersionGroupId = transaction.slice(4, 8);
  if (!nVersionGroupId.equals(zCashV7VersionGroupId)) {
    throw new Error(
      `splitTransaction: unexpected Zcash v7 version group id ${nVersionGroupId.toString("hex")}`,
    );
  }
  const consensusBranchId = transaction.slice(8, 12);
  if (consensusBranchId.readUInt32LE(0) === 0) {
    throw new Error("splitTransaction: Zcash v7 consensusBranchId must be non-zero");
  }
  const nExpiryHeight = transaction.slice(12, 16);

  let offset = 16;
  const variantsByType = new Map<number, number>();
  const effectTypes = new Set<number>();

  const recordBundleId = (bundleType: number, bundleVariant: number): void => {
    if (bundleType === V7_BUNDLE_TYPE_TRANSPARENT && bundleVariant !== V7_BUNDLE_VARIANT_0) {
      throw new Error(
        `splitTransaction: unsupported Zcash v7 transparent bundle variant ${bundleVariant}`,
      );
    }
    const existing = variantsByType.get(bundleType);
    if (existing !== undefined && existing !== bundleVariant) {
      throw new Error("splitTransaction: inconsistent Zcash v7 bundle variant across maps");
    }
    variantsByType.set(bundleType, bundleVariant);
  };

  // 1. mValuePoolDeltas
  const [deltaCount, deltaCountLen] = readV7CompactSize(transaction, offset);
  offset += deltaCountLen;
  let prevType: number | undefined;
  for (let i = 0; i < deltaCount; i++) {
    const [bundleType, typeLen] = readV7CompactSize(transaction, offset);
    offset += typeLen;
    const [bundleVariant, variantLen] = readV7CompactSize(transaction, offset);
    offset += variantLen;
    if (prevType !== undefined && bundleType <= prevType) {
      throw new Error("splitTransaction: Zcash v7 mValuePoolDeltas not strictly increasing");
    }
    prevType = bundleType;
    recordBundleId(bundleType, bundleVariant);
    ensureV7Range(transaction, offset, 8);
    const delta = transaction.subarray(offset, offset + 8);
    if (delta.every(b => b === 0)) {
      throw new Error("splitTransaction: Zcash v7 zero value pool delta must be omitted");
    }
    offset += 8;
  }

  // 2. mEffectBundles
  const inputs: TransactionInput[] = [];
  const outputs: TransactionOutput[] = [];
  let locktime = Buffer.alloc(4);
  let pqInputCount = 0;
  let hasTransparentInputs = false;

  const [effectCount, effectCountLen] = readV7CompactSize(transaction, offset);
  offset += effectCountLen;
  prevType = undefined;
  for (let i = 0; i < effectCount; i++) {
    const [bundleType, typeLen] = readV7CompactSize(transaction, offset);
    offset += typeLen;
    const [bundleVariant, variantLen] = readV7CompactSize(transaction, offset);
    offset += variantLen;
    if (prevType !== undefined && bundleType <= prevType) {
      throw new Error("splitTransaction: Zcash v7 mEffectBundles not strictly increasing");
    }
    prevType = bundleType;
    recordBundleId(bundleType, bundleVariant);
    effectTypes.add(bundleType);

    const [payloadLen, payloadLenSize] = readV7CompactSize(transaction, offset);
    offset += payloadLenSize;
    ensureV7Range(transaction, offset, payloadLen);
    const payload = transaction.subarray(offset, offset + payloadLen);
    offset += payloadLen;

    if (bundleType === V7_BUNDLE_TYPE_TRANSPARENT) {
      if (bundleVariant !== V7_BUNDLE_VARIANT_0) {
        throw new Error(
          `splitTransaction: unsupported Zcash v7 transparent bundle variant ${bundleVariant}`,
        );
      }
      let pos = 0;

      // Legacy transparent inputs (prevout + sequence; scriptSig lives in mAuthBundles).
      const [legacyInCount, legacyInCountLen] = readV7CompactSize(payload, pos);
      pos += legacyInCountLen;
      for (let j = 0; j < legacyInCount; j++) {
        ensureV7Range(payload, pos, 40);
        const prevout = Buffer.from(payload.subarray(pos, pos + 36));
        pos += 36;
        const sequence = Buffer.from(payload.subarray(pos, pos + 4));
        pos += 4;
        inputs.push({
          prevout,
          script: Buffer.alloc(0),
          sequence,
          tree: Buffer.alloc(0),
        });
      }

      // Legacy transparent outputs (value + scriptPubKey).
      const [legacyOutCount, legacyOutCountLen] = readV7CompactSize(payload, pos);
      pos += legacyOutCountLen;
      for (let j = 0; j < legacyOutCount; j++) {
        ensureV7Range(payload, pos, 8);
        const amount = Buffer.from(payload.subarray(pos, pos + 8));
        pos += 8;
        const [scriptLen, scriptLenSize] = readV7CompactSize(payload, pos);
        pos += scriptLenSize;
        ensureV7Range(payload, pos, scriptLen);
        const script = Buffer.from(payload.subarray(pos, pos + scriptLen));
        pos += scriptLen;
        outputs.push({ amount, script });
      }

      // PQ transparent inputs & outputs (`librustzcash`/Zebra proposed ZIP-248
      // PQ-transparent extension): structurally validated and skipped because
      // legacy transparent callers only consume legacy vin/vout.
      const [pqInCount, pqInCountLen] = readV7CompactSize(payload, pos);
      pos += pqInCountLen;
      ensureV7Range(payload, pos, pqInCount * V7_PQ_INPUT_SIZE);
      pos += pqInCount * V7_PQ_INPUT_SIZE;
      pqInputCount = pqInCount;

      const [pqOutCount, pqOutCountLen] = readV7CompactSize(payload, pos);
      pos += pqOutCountLen;
      ensureV7Range(payload, pos, pqOutCount * V7_PQ_OUTPUT_SIZE);
      pos += pqOutCount * V7_PQ_OUTPUT_SIZE;

      if (legacyInCount === 0 && legacyOutCount === 0 && pqInCount === 0 && pqOutCount === 0) {
        throw new Error("splitTransaction: empty Zcash v7 transparent bundle must be omitted");
      }

      hasTransparentInputs = legacyInCount > 0 || pqInCount > 0;
      if (hasTransparentInputs) {
        ensureV7Range(payload, pos, 4);
        locktime = Buffer.from(payload.subarray(pos, pos + 4));
        pos += 4;
      }

      if (pos !== payload.length) {
        throw new Error("splitTransaction: trailing bytes in Zcash v7 transparent effect bundle");
      }
    }
  }

  // 3. mAuthBundles
  const [authCount, authCountLen] = readV7CompactSize(transaction, offset);
  offset += authCountLen;
  prevType = undefined;
  let sawTransparentAuth = false;
  for (let i = 0; i < authCount; i++) {
    const [bundleType, typeLen] = readV7CompactSize(transaction, offset);
    offset += typeLen;
    const [bundleVariant, variantLen] = readV7CompactSize(transaction, offset);
    offset += variantLen;
    if (prevType !== undefined && bundleType <= prevType) {
      throw new Error("splitTransaction: Zcash v7 mAuthBundles not strictly increasing");
    }
    prevType = bundleType;
    recordBundleId(bundleType, bundleVariant);
    if (!effectTypes.has(bundleType)) {
      throw new Error("splitTransaction: Zcash v7 auth bundle without matching effect bundle");
    }

    const [payloadLen, payloadLenSize] = readV7CompactSize(transaction, offset);
    offset += payloadLenSize;
    ensureV7Range(transaction, offset, payloadLen);
    const payload = transaction.subarray(offset, offset + payloadLen);
    offset += payloadLen;

    if (bundleType === V7_BUNDLE_TYPE_TRANSPARENT) {
      if (bundleVariant !== V7_BUNDLE_VARIANT_0) {
        throw new Error(
          `splitTransaction: unsupported Zcash v7 transparent bundle variant ${bundleVariant}`,
        );
      }
      sawTransparentAuth = true;
      let pos = 0;
      for (let j = 0; j < inputs.length; j++) {
        const [sighashInfoLen, sighashInfoLenSize] = readV7CompactSize(payload, pos);
        pos += sighashInfoLenSize;
        if (sighashInfoLen === 0) {
          throw new Error("splitTransaction: empty Zcash v7 sighashInfo");
        }
        ensureV7Range(payload, pos, sighashInfoLen);
        pos += sighashInfoLen;

        const [scriptLen, scriptLenSize] = readV7CompactSize(payload, pos);
        pos += scriptLenSize;
        ensureV7Range(payload, pos, scriptLen);
        inputs[j].script = Buffer.from(payload.subarray(pos, pos + scriptLen));
        pos += scriptLen;
      }
      for (let j = 0; j < pqInputCount; j++) {
        const [sighashInfoLen, sighashInfoLenSize] = readV7CompactSize(payload, pos);
        pos += sighashInfoLenSize;
        if (sighashInfoLen === 0) {
          throw new Error("splitTransaction: empty Zcash v7 PQ sighashInfo");
        }
        ensureV7Range(payload, pos, sighashInfoLen);
        pos += sighashInfoLen;

        const [scriptLen, scriptLenSize] = readV7CompactSize(payload, pos);
        pos += scriptLenSize;
        ensureV7Range(payload, pos, scriptLen);
        pos += scriptLen;
      }
      if (pos !== payload.length) {
        throw new Error("splitTransaction: trailing bytes in Zcash v7 transparent auth bundle");
      }
    }
  }

  if (hasTransparentInputs && !sawTransparentAuth) {
    throw new Error("splitTransaction: Zcash v7 transparent inputs require auth bundle");
  }

  if (offset !== transaction.length) {
    throw new Error("splitTransaction: trailing bytes in Zcash v7 transaction");
  }

  return {
    version,
    inputs,
    outputs,
    locktime,
    witness: undefined,
    timestamp: Buffer.alloc(0),
    nVersionGroupId,
    nExpiryHeight,
    extraData: Buffer.alloc(0),
    consensusBranchId,
    sapling: undefined,
    orchard: undefined,
  };
}
