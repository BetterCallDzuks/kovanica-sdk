/**
 * KVP-103 / RFC-003 — Client-Side Dual-Key Stealth Addresses on Ed25519.
 *
 * Works natively on Kovanica L1 (Mainnet & Testnet) with zero consensus changes:
 * every derived one-time address is a standard Ed25519 Kovanica account
 * (`kvnc…dag` / `tknc…dag`), and spends sign standard L1 sighashes with the
 * derived one-time scalar (`p = (b + t) mod L`) using RFC 8032 Ed25519 verification.
 *
 * Wire-compatible and cryptographically bit-for-bit identical to
 * `kovanica-web/src/lib/protocol/stealth.ts`.
 *
 * Privacy invariants:
 * - Scan private key (`v`) and spend private key (`b`) NEVER leave the client.
 * - Watch-only scanning uses ONLY `(v, B)` — `b` is never needed until spending.
 * - Announcements contain only public data `(R, viewTag, stealthAddress)`.
 * - Browser-safe: zero Node.js built-in dependencies.
 */

import { ed25519 } from "@noble/curves/ed25519.js";
import { blake3 } from "@noble/hashes/blake3.js";
import { sha512 } from "@noble/hashes/sha2.js";
import {
  ADDRESS_LEN,
  ADDRESS_PREFIX,
  ADDRESS_SUFFIX,
  TESTNET_ADDRESS_PREFIX,
  decodeAddress,
  encodeAddress,
  parseLegacyAddress,
} from "./address";
import { bytesToHex, concatBytes, hexToBytes } from "./contracts";

// --- Protocol Constants & Domain Separators -----------------------------------

export const STEALTH_META_ADDRESS_PREFIX = "st:kvnc:";
export const STEALTH_DOMAIN_TWEAK = "KVNC/stealth/tweak/v1";
export const STEALTH_DOMAIN_TAG = "KVNC/stealth/tag/v1";
export const STEALTH_DOMAIN_NONCE = "KVNC/stealth/nonce/v1";
export const STEALTH_DOMAIN_SCAN_KEY = "KVNC/stealth/scan/v1";
export const STEALTH_DOMAIN_SPEND_KEY = "KVNC/stealth/spend/v1";

const TEXT_ENCODER = new TextEncoder();
const DOMAIN_TWEAK = TEXT_ENCODER.encode(STEALTH_DOMAIN_TWEAK);
const DOMAIN_TAG = TEXT_ENCODER.encode(STEALTH_DOMAIN_TAG);
const DOMAIN_NONCE = TEXT_ENCODER.encode(STEALTH_DOMAIN_NONCE);
const DOMAIN_SCAN_KEY = TEXT_ENCODER.encode(STEALTH_DOMAIN_SCAN_KEY);
const DOMAIN_SPEND_KEY = TEXT_ENCODER.encode(STEALTH_DOMAIN_SPEND_KEY);

// --- Public Types -------------------------------------------------------------

export interface StealthKeypair {
  scanPrivkeyHex: string;
  scanPubkeyHex: string;
  spendPrivkeyHex: string;
  spendPubkeyHex: string;
  metaAddress: string;
}

export interface StealthMetaAddress {
  scanPubkeyHex: string;
  spendPubkeyHex: string;
  metaAddress: string;
}

export interface StealthOnetime {
  /** Canonical `kvnc…dag` (or configured prefix) one-time L1 address. */
  address: string;
  /** 64-char lowercase hex Ed25519 public key of the one-time L1 address. */
  addressHex: string;
  /** 64-char lowercase hex ephemeral public key `R = r·G` published by the sender. */
  ephemeralPubkeyHex: string;
  /** 4-char lowercase hex (2-byte) fast-filter view tag. */
  viewTag: string;
}

export interface DeriveOnetimeAddressOptions {
  /** Optional deterministic ephemeral scalar override (testing / deterministic vectors). */
  ephemeralScalar?: bigint;
  /** Address prefix for the derived PRO-21 address (defaults to `kvnc`). */
  addressPrefix?: string;
}

export interface StealthAnnouncementInput {
  ephemeralPubkeyHex: string;
  viewTag?: string;
  stealthAddress?: string;
  stealthAddressHex?: string;
  txHash?: string;
  createdAt?: string;
}

export type StealthAnnouncementMatch =
  | {
      matched: true;
      address: string;
      addressHex: string;
      viewTag: string;
    }
  | {
      matched: false;
    };

export interface StealthMatchedAnnouncement {
  address: string;
  addressHex: string;
  ephemeralPubkeyHex: string;
  viewTag: string;
  txHash?: string;
  createdAt?: string;
}

export interface ScanStealthAnnouncementsParams {
  scanPrivkeyHex: string;
  spendPubkeyHex: string;
  announcements: readonly StealthAnnouncementInput[];
  /** Address prefix for matched PRO-21 addresses (defaults to `kvnc`). */
  addressPrefix?: string;
}

export interface DeriveOnetimeSpendKeyParams {
  scanPrivkeyHex: string;
  spendPrivkeyHex: string;
  ephemeralPubkeyHex: string;
  /** Address prefix for the recovered PRO-21 address (defaults to `kvnc`). */
  addressPrefix?: string;
}

export interface StealthSpendKey {
  oneTimeScalarHex: string;
  address: string;
  addressHex: string;
  viewTag: string;
}

export interface StealthSignature {
  signatureHex: string;
  publicKeyHex: string;
}

// --- Ed25519 Curve Arithmetic (constant-time via @noble/curves) ---------------

const ED_L = ed25519.Point.Fn.ORDER;
const ED_B = ed25519.Point.BASE;
type ExtendedPoint = typeof ed25519.Point.BASE;

function mod(a: bigint, m: bigint): bigint {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function pointAdd(p1: ExtendedPoint, p2: ExtendedPoint): ExtendedPoint {
  return p1.add(p2);
}

function scalarMult(k: bigint, pt: ExtendedPoint): ExtendedPoint {
  return pt.multiply(k);
}

function pointToBytes(pt: ExtendedPoint): Uint8Array {
  return pt.toBytes();
}

function pointToHex(pt: ExtendedPoint): string {
  return bytesToHex(pt.toBytes());
}

// --- Low-level Byte & Scalar Helpers ------------------------------------------

function bytesToBigintLE(bytes: Uint8Array): bigint {
  let acc = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) {
    acc = (acc << 8n) | BigInt(bytes[i]!);
  }
  return acc;
}

function bigintToBytes32LE(n: bigint): Uint8Array {
  let v = mod(n, ED_L);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function reduceScalarModL(bytes: Uint8Array): bigint {
  const s = bytesToBigintLE(bytes) % ED_L;
  return s === 0n ? 1n : s;
}

function parseScalarHex(hex: string, label: string): bigint {
  const clean = hex.trim().replace(/^0x/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error(`${label} must be 64 hex characters (32 bytes)`);
  }
  const raw = hexToBytes(clean);
  const s = bytesToBigintLE(raw) % ED_L;
  raw.fill(0);
  if (s === 0n) {
    throw new Error(`${label} scalar cannot be zero`);
  }
  return s;
}

function parseValidPoint(hex: string, label: string): ExtendedPoint {
  const clean = hex.trim().replace(/^0x/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error(`${label} must be a 64-char hex Ed25519 public key`);
  }
  let pt: ExtendedPoint;
  try {
    // Strict RFC 8032 canonical point decoding (zip215 = false).
    pt = ed25519.Point.fromBytes(hexToBytes(clean), false);
  } catch {
    throw new Error(`${label} is an invalid or small-order curve point`);
  }
  if (pt.is0() || pt.isSmallOrder()) {
    throw new Error(`${label} is an invalid or small-order curve point`);
  }
  if (!pt.isTorsionFree()) {
    throw new Error(`${label} is a mixed-order curve point`);
  }
  return pt;
}

interface NodeProcessLike {
  versions?: { node?: string };
  getBuiltinModule?: (id: string) => unknown;
}

interface NodeCryptoLike {
  randomBytes?: (size: number) => Uint8Array;
  webcrypto?: {
    getRandomValues: <T extends ArrayBufferView>(array: T) => T;
  };
}

function getNodeProcess(): NodeProcessLike | undefined {
  return (globalThis as unknown as { process?: NodeProcessLike }).process;
}

let cachedNodeCrypto: NodeCryptoLike | null = null;

// Pre-load `node:crypto` on Node 18 runtimes where `globalThis.crypto` is not exposed globally.
// Uses a computed specifier so browser bundlers do not statically resolve `node:crypto`.
const nodeProcessAtLoad = getNodeProcess();
if (
  typeof globalThis.crypto?.getRandomValues !== "function" &&
  typeof nodeProcessAtLoad?.versions?.node === "string"
) {
  const nodeCryptoSpecifier = `node:${"crypto"}`;
  void import(/* @vite-ignore */ nodeCryptoSpecifier)
    .then((mod: unknown) => {
      if (mod && typeof mod === "object") {
        cachedNodeCrypto = mod as NodeCryptoLike;
      }
    })
    .catch(() => {
      // Ignore; randomBytes() will fall back to synchronous loaders or throw cleanly.
    });
}

function getNodeCryptoSync(): NodeCryptoLike | null {
  if (cachedNodeCrypto) {
    return cachedNodeCrypto;
  }
  const proc = getNodeProcess();
  if (typeof proc?.getBuiltinModule === "function") {
    const mod = proc.getBuiltinModule(`node:${"crypto"}`);
    if (mod && typeof mod === "object") {
      cachedNodeCrypto = mod as NodeCryptoLike;
      return cachedNodeCrypto;
    }
  }
  try {
    const dynamicRequire = Function(
      "return typeof require === 'function' ? require : null;",
    )() as ((id: string) => unknown) | null;
    if (dynamicRequire) {
      const mod = dynamicRequire(`node:${"crypto"}`);
      if (mod && typeof mod === "object") {
        cachedNodeCrypto = mod as NodeCryptoLike;
        return cachedNodeCrypto;
      }
    }
  } catch {
    // Not in a CommonJS environment.
  }
  return null;
}

function randomBytes(length: number): Uint8Array {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const out = new Uint8Array(length);
    cryptoObj.getRandomValues(out);
    return out;
  }

  const nodeCrypto = getNodeCryptoSync();
  if (nodeCrypto?.webcrypto && typeof nodeCrypto.webcrypto.getRandomValues === "function") {
    const out = new Uint8Array(length);
    nodeCrypto.webcrypto.getRandomValues(out);
    return out;
  }
  if (typeof nodeCrypto?.randomBytes === "function") {
    const buf = nodeCrypto.randomBytes(length);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  throw new Error(
    "Web Crypto API (crypto.getRandomValues) is unavailable in this runtime",
  );
}

function randomScalar(): bigint {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const rnd = randomBytes(64);
    const s = bytesToBigintLE(rnd) % ED_L;
    rnd.fill(0);
    if (s !== 0n) return s;
  }
  throw new Error("Failed to sample non-zero Ed25519 scalar");
}

function sharedSecretTweakAndTag(sharedPointBytes: Uint8Array): {
  tweak: bigint;
  viewTag: string;
} {
  const tweakInput = concatBytes([DOMAIN_TWEAK, sharedPointBytes]);
  const tagInput = concatBytes([DOMAIN_TAG, sharedPointBytes]);
  const tweakDigest = blake3(tweakInput);
  const tagDigest = blake3(tagInput);
  try {
    return {
      tweak: reduceScalarModL(tweakDigest),
      viewTag: bytesToHex(tagDigest.subarray(0, 2)),
    };
  } finally {
    tweakInput.fill(0);
    tagInput.fill(0);
    tweakDigest.fill(0);
    tagDigest.fill(0);
  }
}

function parseStealthAddressToHex(address: string): string | null {
  const trimmed = address.trim();
  try {
    if (
      trimmed.length === ADDRESS_LEN &&
      (trimmed.startsWith(ADDRESS_PREFIX) || trimmed.startsWith(TESTNET_ADDRESS_PREFIX)) &&
      trimmed.endsWith(ADDRESS_SUFFIX)
    ) {
      return bytesToHex(decodeAddress(trimmed));
    }
    return bytesToHex(parseLegacyAddress(trimmed));
  } catch {
    return null;
  }
}

// --- Meta-Address & Keypair Helpers -------------------------------------------

/**
 * Formats a validated KVP-103 stealth meta-address:
 * `st:kvnc:<64-hex-scan-pubkey>:<64-hex-spend-pubkey>`.
 */
export function formatStealthMetaAddress(scanPubkeyHex: string, spendPubkeyHex: string): string {
  const scan = pointToHex(parseValidPoint(scanPubkeyHex, "Scan pubkey"));
  const spend = pointToHex(parseValidPoint(spendPubkeyHex, "Spend pubkey"));
  return `${STEALTH_META_ADDRESS_PREFIX}${scan}:${spend}`;
}

/**
 * Parses and cryptographically validates a KVP-103 stealth meta-address.
 * Rejects malformed strings, non-canonical encodings, identity, and small-order points.
 */
export function parseStealthMetaAddress(metaAddress: string): StealthMetaAddress {
  const trimmed = metaAddress.trim();
  const match = /^st:kvnc:([0-9a-fA-F]{64}):([0-9a-fA-F]{64})$/.exec(trimmed);
  if (!match) {
    throw new Error(
      "Invalid stealth meta-address: expected st:kvnc:<64-hex-scan>:<64-hex-spend>",
    );
  }
  const scanPubkeyHex = pointToHex(parseValidPoint(match[1]!, "Scan pubkey"));
  const spendPubkeyHex = pointToHex(parseValidPoint(match[2]!, "Spend pubkey"));
  return {
    scanPubkeyHex,
    spendPubkeyHex,
    metaAddress: `${STEALTH_META_ADDRESS_PREFIX}${scanPubkeyHex}:${spendPubkeyHex}`,
  };
}

/** Construct a validated stealth meta-address from scan and spend public keys. */
export function createStealthMeta(
  scanPubkeyHex: string,
  spendPubkeyHex: string,
): StealthMetaAddress {
  const metaAddress = formatStealthMetaAddress(scanPubkeyHex, spendPubkeyHex);
  return parseStealthMetaAddress(metaAddress);
}

/** Returns `true` if `metaAddress` is a valid KVP-103 stealth meta-address. */
export function isValidStealthMetaAddress(metaAddress: string): boolean {
  try {
    parseStealthMetaAddress(metaAddress);
    return true;
  } catch {
    return false;
  }
}

/** Generate a fresh random KVP-103 dual-key stealth keypair locally on the client. */
export function generateStealthKeypair(): StealthKeypair {
  const scanScalar = randomScalar();
  const spendScalar = randomScalar();
  const scanPubkeyHex = pointToHex(scalarMult(scanScalar, ED_B));
  const spendPubkeyHex = pointToHex(scalarMult(spendScalar, ED_B));
  const scanBytes = bigintToBytes32LE(scanScalar);
  const spendBytes = bigintToBytes32LE(spendScalar);
  try {
    return {
      scanPrivkeyHex: bytesToHex(scanBytes),
      scanPubkeyHex,
      spendPrivkeyHex: bytesToHex(spendBytes),
      spendPubkeyHex,
      metaAddress: `${STEALTH_META_ADDRESS_PREFIX}${scanPubkeyHex}:${spendPubkeyHex}`,
    };
  } finally {
    scanBytes.fill(0);
    spendBytes.fill(0);
  }
}

/**
 * Deterministically derive KVP-103 stealth keys from a wallet mnemonic (and
 * optional BIP-39 passphrase) so users can recover their stealth identity from
 * their backup phrase while preserving passphrase isolation.
 */
export function deriveStealthKeypairFromMnemonic(
  mnemonic: string,
  passphrase?: string,
): StealthKeypair {
  const norm = mnemonic.trim().toLowerCase().replace(/\s+/g, " ");
  if (norm.split(" ").length < 12) {
    throw new Error("Mnemonic must contain at least 12 words");
  }
  const phraseBytes = TEXT_ENCODER.encode(norm);
  const passphraseBytes =
    passphrase && passphrase.length > 0 ? TEXT_ENCODER.encode(passphrase) : null;
  const keyMaterial = passphraseBytes
    ? concatBytes([phraseBytes, new Uint8Array([0]), passphraseBytes])
    : phraseBytes;
  const scanInput = concatBytes([DOMAIN_SCAN_KEY, keyMaterial]);
  const spendInput = concatBytes([DOMAIN_SPEND_KEY, keyMaterial]);
  const scanDigest = blake3(scanInput);
  const spendDigest = blake3(spendInput);
  const scanScalar = reduceScalarModL(scanDigest);
  const spendScalar = reduceScalarModL(spendDigest);
  const scanPubkeyHex = pointToHex(scalarMult(scanScalar, ED_B));
  const spendPubkeyHex = pointToHex(scalarMult(spendScalar, ED_B));
  const scanBytes = bigintToBytes32LE(scanScalar);
  const spendBytes = bigintToBytes32LE(spendScalar);
  try {
    return {
      scanPrivkeyHex: bytesToHex(scanBytes),
      scanPubkeyHex,
      spendPrivkeyHex: bytesToHex(spendBytes),
      spendPubkeyHex,
      metaAddress: `${STEALTH_META_ADDRESS_PREFIX}${scanPubkeyHex}:${spendPubkeyHex}`,
    };
  } finally {
    phraseBytes.fill(0);
    passphraseBytes?.fill(0);
    if (keyMaterial !== phraseBytes) keyMaterial.fill(0);
    scanInput.fill(0);
    spendInput.fill(0);
    scanDigest.fill(0);
    spendDigest.fill(0);
    scanBytes.fill(0);
    spendBytes.fill(0);
  }
}

// --- Sender: One-Time Stealth Address Derivation ------------------------------

/**
 * Derive a fresh, unlinkable one-time L1 address (`kvnc…dag`) for a recipient's
 * `st:kvnc:<scanPub>:<spendPub>` meta-address. Runs 100% client-side.
 *
 * Accepts either a `bigint` ephemeral scalar override (matching `kovanica-web`)
 * or a `DeriveOnetimeAddressOptions` object.
 */
export function deriveOnetimeAddress(
  metaAddress: string,
  optionsOrEphemeralScalar?: bigint | DeriveOnetimeAddressOptions,
): StealthOnetime {
  const { scanPubkeyHex, spendPubkeyHex } = parseStealthMetaAddress(metaAddress);
  const V = parseValidPoint(scanPubkeyHex, "Scan pubkey");
  const B = parseValidPoint(spendPubkeyHex, "Spend pubkey");

  const options: DeriveOnetimeAddressOptions =
    typeof optionsOrEphemeralScalar === "bigint"
      ? { ephemeralScalar: optionsOrEphemeralScalar }
      : (optionsOrEphemeralScalar ?? {});

  let r: bigint;
  if (options.ephemeralScalar !== undefined) {
    r = mod(options.ephemeralScalar, ED_L);
    if (r === 0n) {
      throw new Error("Ephemeral scalar cannot be zero");
    }
  } else {
    r = randomScalar();
  }

  const R = scalarMult(r, ED_B);
  const shared = pointToBytes(scalarMult(r, V));
  let tweak: bigint;
  let viewTag: string;
  try {
    ({ tweak, viewTag } = sharedSecretTweakAndTag(shared));
  } finally {
    shared.fill(0);
  }

  const P = pointAdd(B, scalarMult(tweak, ED_B));
  const pubBytes = pointToBytes(P);
  const prefix = options.addressPrefix ?? ADDRESS_PREFIX;
  return {
    address: encodeAddress(pubBytes, prefix),
    addressHex: bytesToHex(pubBytes),
    ephemeralPubkeyHex: pointToHex(R),
    viewTag,
  };
}

// --- Recipient: Client-Side ECDH Scanning -------------------------------------

/**
 * Test a single public announcement `(R, viewTag, stealthAddress)` locally using
 * ONLY `(scanPrivkeyHex, spendPubkeyHex)`. Never requires the spend private key.
 */
export function matchStealthAnnouncement(
  scanPrivkeyHex: string,
  spendPubkeyHex: string,
  announcement: StealthAnnouncementInput,
  options?: { addressPrefix?: string },
): StealthAnnouncementMatch {
  const v = parseScalarHex(scanPrivkeyHex, "Scan private key");
  const B = parseValidPoint(spendPubkeyHex, "Spend public key");

  let R: ExtendedPoint;
  try {
    R = parseValidPoint(announcement.ephemeralPubkeyHex, "Ephemeral pubkey");
  } catch {
    return { matched: false };
  }

  const shared = pointToBytes(scalarMult(v, R));
  let tweak: bigint;
  let viewTag: string;
  try {
    ({ tweak, viewTag } = sharedSecretTweakAndTag(shared));
  } finally {
    shared.fill(0);
  }

  if (announcement.viewTag && announcement.viewTag.trim().toLowerCase() !== viewTag) {
    return { matched: false };
  }

  const P = pointAdd(B, scalarMult(tweak, ED_B));
  const derivedBytes = pointToBytes(P);
  const derivedHex = bytesToHex(derivedBytes);

  if (announcement.stealthAddressHex !== undefined) {
    const expectedHex = announcement.stealthAddressHex.trim().replace(/^0x/i, "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expectedHex) || expectedHex !== derivedHex) {
      return { matched: false };
    }
  } else if (announcement.stealthAddress !== undefined) {
    const expectedHex = parseStealthAddressToHex(announcement.stealthAddress);
    if (!expectedHex || expectedHex !== derivedHex) {
      return { matched: false };
    }
  }

  const prefix = options?.addressPrefix ?? ADDRESS_PREFIX;
  return {
    matched: true,
    address: encodeAddress(derivedBytes, prefix),
    addressHex: derivedHex,
    viewTag,
  };
}

/**
 * Batch-scan a list of public stealth announcements offline using ONLY
 * `(scanPrivkeyHex, spendPubkeyHex)` (watch-only). Deduplicates by derived
 * one-time public key hex.
 */
export function scanStealthAnnouncements(
  params: ScanStealthAnnouncementsParams,
): StealthMatchedAnnouncement[] {
  // Validate keys once up front so invalid keys throw even on empty announcement lists.
  parseScalarHex(params.scanPrivkeyHex, "Scan private key");
  parseValidPoint(params.spendPubkeyHex, "Spend public key");

  const matched: StealthMatchedAnnouncement[] = [];
  const seenAddr = new Set<string>();

  for (const candidate of params.announcements) {
    const res = matchStealthAnnouncement(
      params.scanPrivkeyHex,
      params.spendPubkeyHex,
      candidate,
      { addressPrefix: params.addressPrefix },
    );
    if (res.matched && !seenAddr.has(res.addressHex)) {
      seenAddr.add(res.addressHex);
      matched.push({
        address: res.address,
        addressHex: res.addressHex,
        ephemeralPubkeyHex: candidate.ephemeralPubkeyHex.trim().replace(/^0x/i, "").toLowerCase(),
        viewTag: res.viewTag,
        ...(candidate.txHash !== undefined ? { txHash: candidate.txHash } : {}),
        ...(candidate.createdAt !== undefined ? { createdAt: candidate.createdAt } : {}),
      });
    }
  }

  return matched;
}

// --- Recipient: One-Time Spend Key Derivation & RFC 8032 Scalar Signing -------

/**
 * Derive the one-time Ed25519 spend scalar `p = (b + t) mod L` and compute
 * its corresponding one-time L1 address.
 */
export function deriveOnetimeSpendKey(params: DeriveOnetimeSpendKeyParams): StealthSpendKey {
  const v = parseScalarHex(params.scanPrivkeyHex, "Scan private key");
  const b = parseScalarHex(params.spendPrivkeyHex, "Spend private key");
  const R = parseValidPoint(params.ephemeralPubkeyHex, "Ephemeral pubkey");

  const shared = pointToBytes(scalarMult(v, R));
  let tweak: bigint;
  let viewTag: string;
  try {
    ({ tweak, viewTag } = sharedSecretTweakAndTag(shared));
  } finally {
    shared.fill(0);
  }

  const p = (b + tweak) % ED_L;
  if (p === 0n) {
    throw new Error("Derived one-time scalar is zero");
  }
  const P = scalarMult(p, ED_B);
  const pubBytes = pointToBytes(P);
  const addressHex = bytesToHex(pubBytes);
  const prefix = params.addressPrefix ?? ADDRESS_PREFIX;
  const oneTimeScalarBytes = bigintToBytes32LE(p);
  try {
    return {
      oneTimeScalarHex: bytesToHex(oneTimeScalarBytes),
      address: encodeAddress(pubBytes, prefix),
      addressHex,
      viewTag,
    };
  } finally {
    oneTimeScalarBytes.fill(0);
  }
}

/**
 * Sign a 32-byte L1 transaction sighash hex directly with a derived one-time
 * Ed25519 scalar `p` (RFC 8032 compatible — verifies under standard Ed25519).
 */
export function signSighashWithStealthScalar(
  oneTimeScalarHex: string,
  sighashHex: string,
): StealthSignature {
  const p = parseScalarHex(oneTimeScalarHex, "One-time spend scalar");
  const cleanMsgHex = sighashHex.trim().replace(/^0x/i, "");
  if (cleanMsgHex.length === 0 || cleanMsgHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleanMsgHex)) {
    throw new Error("Invalid sighash hex string");
  }
  const msg = hexToBytes(cleanMsgHex);
  const P = scalarMult(p, ED_B);
  const pubBytes = pointToBytes(P);

  // Deterministic nonce derived from scalar + message (RFC 8032 style)
  const scalarBytes = bigintToBytes32LE(p);
  const nonceDomainInput = concatBytes([DOMAIN_NONCE, scalarBytes]);
  const noncePrefix = blake3(nonceDomainInput);
  const nonceMsgInput = concatBytes([noncePrefix, msg]);
  const rHash = sha512(nonceMsgInput);
  try {
    const r = reduceScalarModL(rHash);
    const R = pointToBytes(scalarMult(r, ED_B));

    const k = bytesToBigintLE(sha512(concatBytes([R, pubBytes, msg]))) % ED_L;
    const s = (r + k * p) % ED_L;

    const sig = concatBytes([R, bigintToBytes32LE(s)]);
    return {
      signatureHex: bytesToHex(sig),
      publicKeyHex: bytesToHex(pubBytes),
    };
  } finally {
    scalarBytes.fill(0);
    nonceDomainInput.fill(0);
    noncePrefix.fill(0);
    nonceMsgInput.fill(0);
    rHash.fill(0);
  }
}
