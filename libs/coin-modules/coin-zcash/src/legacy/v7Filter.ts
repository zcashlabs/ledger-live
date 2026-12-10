import BigNumber from "bignumber.js";
import type { Account as WalletAccount } from "@ledgerhq/wallet-btc/index";
import type { Output, TX } from "@ledgerhq/wallet-btc/storage/types";
import type { Transaction } from "../types/bridge";
import type { Outpoint } from "./fixedSelection";

// Zcash v7 (ZIP-248) transaction header: fOverwintered (0x80000000) | version (7) = 0x80000007 LE.
const ZCASH_V7_HEADER_HEX = "07000080";
const ZCASH_V7_VERSION = 7;
const ZCASH_V7_OVERWINTERED_VERSION = 0x80000007;

type StoredTxWithOptionalVersion = TX & { version?: unknown };

export type V7UtxoScanResult = {
  excludedUtxos: Outpoint[];
  v7Hashes: Set<string>;
  totalBalance: BigNumber;
  v7Balance: BigNumber;
  spendableBalance: BigNumber;
};

/**
 * True when a raw Zcash transaction hex starts with the ZIP-248 v7 header
 * (`0x80000007` little-endian = `07000080`, case-insensitive).
 */
export function isZcashV7TxHex(txHex: string | undefined | null): boolean {
  if (typeof txHex !== "string") return false;
  const normalized = txHex.trim().replace(/^0x/i, "");
  return normalized.length >= 8 && normalized.slice(0, 8).toLowerCase() === ZCASH_V7_HEADER_HEX;
}

/**
 * True when an explorer/storage transaction version field identifies Zcash v7
 * (plain `7` or overwintered `0x80000007`).
 */
export function isZcashV7Version(version: unknown): boolean {
  return version === ZCASH_V7_VERSION || version === ZCASH_V7_OVERWINTERED_VERSION;
}

/**
 * Deduplicates `{ hash, outputIndex }` exclusion lists while preserving order.
 */
export function mergeExcludedUtxos(...lists: ReadonlyArray<ReadonlyArray<Outpoint>>): Outpoint[] {
  const seen = new Set<string>();
  const merged: Outpoint[] = [];
  for (const list of lists) {
    for (const item of list) {
      const key = `${item.hash}-${item.outputIndex}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

async function resolveV7TxHashes(
  walletAccount: WalletAccount,
  candidates: ReadonlyArray<{ hash: string; address?: string | null | undefined }>,
): Promise<Set<string>> {
  const v7Hashes = new Set<string>();
  const xpub = walletAccount?.xpub;
  if (!xpub || candidates.length === 0) return v7Hashes;

  const addressesByHash = new Map<string, Set<string>>();
  for (const { hash, address } of candidates) {
    let set = addressesByHash.get(hash);
    if (!set) {
      set = new Set<string>();
      addressesByHash.set(hash, set);
    }
    if (address) set.add(address);
  }

  const hashesToFetch: string[] = [];
  const getTx =
    typeof xpub.storage?.getTx === "function" ? xpub.storage.getTx.bind(xpub.storage) : null;

  for (const [hash, addresses] of addressesByHash.entries()) {
    let resolvedVersion: number | undefined;
    if (getTx) {
      for (const address of addresses) {
        const stored = getTx(address, hash) as StoredTxWithOptionalVersion | undefined;
        if (typeof stored?.version === "number" && Number.isFinite(stored.version)) {
          resolvedVersion = stored.version;
          break;
        }
      }
    }

    if (resolvedVersion !== undefined) {
      if (isZcashV7Version(resolvedVersion)) {
        v7Hashes.add(hash);
      }
      continue;
    }

    hashesToFetch.push(hash);
  }

  if (hashesToFetch.length === 0 || typeof xpub.explorer?.getTxHex !== "function") {
    return v7Hashes;
  }

  const results = await Promise.allSettled(hashesToFetch.map(hash => xpub.explorer.getTxHex(hash)));
  results.forEach((result, index) => {
    if (result.status === "fulfilled" && isZcashV7TxHex(result.value)) {
      v7Hashes.add(hashesToFetch[index]);
    }
  });

  return v7Hashes;
}

const EMPTY_SCAN: V7UtxoScanResult = {
  excludedUtxos: [],
  v7Hashes: new Set<string>(),
  totalBalance: new BigNumber(0),
  v7Balance: new BigNumber(0),
  spendableBalance: new BigNumber(0),
};

/**
 * Scans the wallet-btc account's unspent UTXOs for outputs funded by Zcash v7
 * transactions so the legacy transparent path can exclude them before coin
 * selection (`Merge`) and max-spendable estimation.
 *
 * Legacy signing (`hw-app-btc` / Nano S) cannot compute trusted inputs for
 * ZIP-248 v7 funding transactions. Excluding v7-funded UTXOs on the legacy path
 * ensures a single v7 dust UTXO does not brick spending the user's v4/v5/v6
 * UTXOs. Desktop PCZT mode must NEVER call this filter because PCZT spends
 * v7-funded transparent UTXOs cleanly.
 */
export async function scanLegacyV7Utxos(walletAccount: WalletAccount): Promise<V7UtxoScanResult> {
  const xpub = walletAccount?.xpub;
  if (
    typeof xpub?.getXpubAddresses !== "function" ||
    typeof xpub?.storage?.getAddressUnspentUtxos !== "function"
  ) {
    return {
      ...EMPTY_SCAN,
      excludedUtxos: [],
      v7Hashes: new Set<string>(),
    };
  }

  const addresses = await xpub.getXpubAddresses();
  const allUnspentUtxos: Output[] = (
    await Promise.all(
      addresses.map(address => Promise.resolve(xpub.storage.getAddressUnspentUtxos(address) || [])),
    )
  ).flat();

  if (allUnspentUtxos.length === 0) {
    return {
      ...EMPTY_SCAN,
      excludedUtxos: [],
      v7Hashes: new Set<string>(),
    };
  }

  const v7Hashes = await resolveV7TxHashes(
    walletAccount,
    allUnspentUtxos.map(utxo => ({ hash: utxo.output_hash, address: utxo.address })),
  );

  let totalBalance = new BigNumber(0);
  let v7Balance = new BigNumber(0);
  const excludedUtxos: Outpoint[] = [];

  for (const utxo of allUnspentUtxos) {
    const value = new BigNumber(utxo.value);
    totalBalance = totalBalance.plus(value);
    if (v7Hashes.has(utxo.output_hash)) {
      v7Balance = v7Balance.plus(value);
      excludedUtxos.push({ hash: utxo.output_hash, outputIndex: utxo.output_index });
    }
  }

  return {
    excludedUtxos: mergeExcludedUtxos(excludedUtxos),
    v7Hashes,
    totalBalance,
    v7Balance,
    spendableBalance: totalBalance.minus(v7Balance),
  };
}

/**
 * Returns the subset of `utxos` whose funding transaction is Zcash v7.
 * Used by `buildPreparedLegacyTransaction` (Nano S legacy signing).
 */
export async function findV7Outpoints(
  walletAccount: WalletAccount,
  utxos: ReadonlyArray<{ hash: string; outputIndex: number; address?: string | null | undefined }>,
): Promise<Outpoint[]> {
  if (utxos.length === 0) return [];
  const v7Hashes = await resolveV7TxHashes(walletAccount, utxos);
  if (v7Hashes.size === 0) return [];
  return mergeExcludedUtxos(
    utxos
      .filter(utxo => v7Hashes.has(utxo.hash))
      .map(utxo => ({ hash: utxo.hash, outputIndex: utxo.outputIndex })),
  );
}

/**
 * True when a `NotEnoughBalance` failure on the legacy path was caused by
 * excluding v7-funded UTXOs rather than a genuine lack of transparent balance.
 */
export function isV7ExclusionShortfall(
  v7Scan: V7UtxoScanResult,
  transaction: Pick<Transaction, "amount" | "useAllAmount">,
): boolean {
  if (v7Scan.excludedUtxos.length === 0 || v7Scan.v7Balance.lte(0)) return false;
  if (transaction.useAllAmount) return true;
  return transaction.amount.gt(0) && v7Scan.totalBalance.gte(transaction.amount);
}
