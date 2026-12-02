/**
 * Offline Signed Call Transaction Decoder & RFC 8032 Ed25519 Signature Verifier
 *
 * Parses the canonical Bincode 1.x wire format produced by `signCallContractTransaction`
 * and verifies the 64-byte Ed25519 signature over the recomputed domain-tagged BLAKE3
 * signing hash without any network or Node-only dependencies.
 */

import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeAddress } from "./address";
import { CHAIN_IDS } from "./chains";
import {
  type CallTxKind,
  bytesToHex,
  computeCallTransactionSigningHash,
  hexToBytes,
} from "./contracts";
import { BincodeReader, KovanicaDecodeError } from "./decoders";

const CALL_TX_VARIANT_INDEX = 6;
const MAX_METHOD_BYTES = 1024;
const MAX_ARGS_BYTES = 16 * 1024 * 1024;

export interface DecodeSignedCallTransactionOptions {
  /**
   * Chain ID used when recomputing the domain-tagged BLAKE3 signing hash.
   * Defaults to `CHAIN_IDS.MAINNET` (`1`).
   */
  chainId?: number;
}

export interface DecodedSignedCallTransaction {
  senderBytes: Uint8Array;
  senderHex: string;
  senderAddress: string;
  nonce: bigint;
  fee: bigint;
  contractBytes: Uint8Array;
  contractHex: string;
  contractAddress: string;
  method: string;
  callValue: bigint;
  args: Uint8Array;
  argsHex: string;
  gasLimit: bigint;
  signature: Uint8Array;
  signatureHex: string;
  signingHash: Uint8Array;
  signingHashHex: string;
  wireHash: Uint8Array;
  wireHashHex: string;
  chainId: number;
  wireSizeBytes: number;
}

// --- RFC 8032 Ed25519 Verification (via @noble/curves) ---

/**
 * RFC 8032 Ed25519 signature verification backed by `@noble/curves`.
 * Never throws on malformed keys or signatures; returns `false` on any invalid input.
 */
export function verifyEd25519(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  try {
    if (
      !(signature instanceof Uint8Array) ||
      !(message instanceof Uint8Array) ||
      !(publicKey instanceof Uint8Array)
    ) {
      return false;
    }
    if (signature.length !== 64 || publicKey.length !== 32) {
      return false;
    }
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}

// --- Input Normalization ---

function normalizeRawTxBytes(rawTx: string | Uint8Array): Uint8Array {
  if (rawTx instanceof Uint8Array) {
    return rawTx;
  }
  if (typeof rawTx === "string") {
    const trimmed = rawTx.trim();
    const hex = trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed.slice(2) : trimmed;
    if (hex.length === 0) {
      return new Uint8Array(0);
    }
    if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw new KovanicaDecodeError(
        "INVALID_INPUT",
        "decodeSignedCallTransaction: invalid hex string",
      );
    }
    return hexToBytes(hex);
  }
  throw new KovanicaDecodeError(
    "INVALID_INPUT",
    "decodeSignedCallTransaction: expected Uint8Array or hex string",
  );
}

// --- Offline Signed Call Transaction Decoder & Verifier ---

/**
 * Decodes a signed Call contract transaction from its canonical Bincode 1.x wire representation
 * (as produced by `signCallContractTransaction`).
 *
 * Fails closed with `KovanicaDecodeError` on invalid hex, truncated bytes, unexpected
 * `TransactionKind` discriminant, invalid UTF-8 method name, wrong signature length, or trailing bytes.
 */
export function decodeSignedCallTransaction(
  rawTx: string | Uint8Array,
  options?: DecodeSignedCallTransactionOptions,
): DecodedSignedCallTransaction {
  const bytes = normalizeRawTxBytes(rawTx);
  const reader = new BincodeReader(bytes);

  const senderBytes = reader.readFixedBytes(32, "SignedCallTransaction.sender");
  const nonce = reader.readU64("SignedCallTransaction.nonce");

  const variantOffset = reader.offset;
  const variant = reader.readU32("SignedCallTransaction.kind.variant");
  if (variant !== CALL_TX_VARIANT_INDEX) {
    throw new KovanicaDecodeError(
      "INVALID_VARIANT",
      `Expected TransactionKind::Call variant ${CALL_TX_VARIANT_INDEX}, got ${variant} at offset ${variantOffset}`,
      { offset: variantOffset, field: "SignedCallTransaction.kind.variant" },
    );
  }

  const contractBytes = reader.readFixedBytes(32, "SignedCallTransaction.kind.contract");
  const callValue = reader.readU64("SignedCallTransaction.kind.call_value");
  const method = reader.readString(MAX_METHOD_BYTES, "SignedCallTransaction.kind.method");
  const args = reader.readBytes(MAX_ARGS_BYTES, "SignedCallTransaction.kind.args");
  const gasLimit = reader.readU64("SignedCallTransaction.kind.gas_limit");
  const fee = reader.readU64("SignedCallTransaction.fee");

  const sigOffset = reader.offset;
  const signature = reader.readBytes(64, "SignedCallTransaction.signature");
  if (signature.length !== 64) {
    throw new KovanicaDecodeError(
      "INVALID_INPUT",
      `Expected 64-byte Ed25519 signature, got ${signature.length} byte(s) at offset ${sigOffset}`,
      { offset: sigOffset, field: "SignedCallTransaction.signature" },
    );
  }

  const wireHash = reader.readFixedBytes(32, "SignedCallTransaction.wireHash");
  reader.assertEof("SignedCallTransaction");

  const chainId = options?.chainId ?? CHAIN_IDS.MAINNET;
  const callKind: CallTxKind = {
    type: "call",
    contract: contractBytes,
    method,
    args,
    call_value: callValue,
    value: callValue,
    gas_limit: gasLimit,
    gasLimit,
  };

  const signingHash = computeCallTransactionSigningHash(
    {
      sender: senderBytes,
      nonce,
      call: callKind,
      fee,
    },
    chainId,
  );

  return {
    senderBytes,
    senderHex: `0x${bytesToHex(senderBytes)}`,
    senderAddress: encodeAddress(senderBytes),
    nonce,
    fee,
    contractBytes,
    contractHex: `0x${bytesToHex(contractBytes)}`,
    contractAddress: encodeAddress(contractBytes),
    method,
    callValue,
    args,
    argsHex: `0x${bytesToHex(args)}`,
    gasLimit,
    signature,
    signatureHex: `0x${bytesToHex(signature)}`,
    signingHash,
    signingHashHex: `0x${bytesToHex(signingHash)}`,
    wireHash,
    wireHashHex: `0x${bytesToHex(wireHash)}`,
    chainId,
    wireSizeBytes: bytes.length,
  };
}

/**
 * Verifies the 64-byte Ed25519 signature on a decoded Call transaction against `decoded.signingHash`.
 *
 * Uses `publicKey` when supplied, otherwise verifies against `decoded.senderBytes` (which holds
 * the signer's 32-byte Ed25519 public key in canonical Kovanica transactions).
 *
 * Never throws on invalid keys or signature bytes; returns `false`.
 */
export function verifyCallTransactionSignature(
  decoded: DecodedSignedCallTransaction,
  publicKey?: Uint8Array,
): boolean {
  try {
    if (!decoded || typeof decoded !== "object") {
      return false;
    }
    const pubkey = publicKey ?? decoded.senderBytes;
    if (
      !(pubkey instanceof Uint8Array) ||
      !(decoded.signature instanceof Uint8Array) ||
      !(decoded.signingHash instanceof Uint8Array)
    ) {
      return false;
    }
    if (
      pubkey.length !== 32 ||
      decoded.signature.length !== 64 ||
      decoded.signingHash.length !== 32
    ) {
      return false;
    }
    return verifyEd25519(decoded.signature, decoded.signingHash, pubkey);
  } catch {
    return false;
  }
}
