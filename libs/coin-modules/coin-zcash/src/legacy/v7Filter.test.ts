import BigNumber from "bignumber.js";
import { firstValueFrom, toArray } from "rxjs";
import { NotEnoughBalance } from "@ledgerhq/ledger-wallet-framework/errors";
import BitcoinLikeStorage from "@ledgerhq/wallet-btc/storage/index";
import Xpub from "@ledgerhq/wallet-btc/xpub";
import cryptoFactory from "@ledgerhq/wallet-btc/crypto/factory";
import { DerivationModes, Merge, type Account as WalletAccount } from "@ledgerhq/wallet-btc/index";
import type { IExplorer } from "@ledgerhq/wallet-btc/explorer/types";
import type { TX } from "@ledgerhq/wallet-btc/storage/types";
import type { BitcoinOutput, Transaction, ZcashAccount } from "../types/bridge";
import type { BitcoinSigner, SignerContext } from "../types/signer";
import { testContext } from "../test/coinConfig";
import { LEGACY_MARGINAL_FEE } from "../logic/coin-selection";
import { createBridges } from "../bridge";
import { buildPrepareTransaction } from "../bridge/prepareTransaction";
import { ZcashLegacyV7InputsNotSupported } from "../types/errors";
import { buildLegacyTransaction, buildPreparedLegacyTransaction } from "./buildTransaction";
import { buildLegacyEstimateMaxSpendable } from "./estimateMaxSpendable";
import { buildLegacyPrepareTransaction } from "./prepareTransaction";
import { buildLegacyGetTransactionStatus } from "./getTransactionStatus";
import { buildLegacySignOperation, buildPreparedLegacySignOperation } from "./signOperation";
import {
  findV7Outpoints,
  isV7ExclusionShortfall,
  isZcashV7TxHex,
  isZcashV7Version,
  mergeExcludedUtxos,
  scanLegacyV7Utxos,
} from "./v7Filter";

const mockSplitTransaction = jest.fn((..._args: unknown[]) => ({ parsed: true }));
jest.mock("@ledgerhq/hw-app-btc/splitTransaction", () => ({
  splitTransaction: (...args: unknown[]) => mockSplitTransaction(...args),
}));

const mockGetWalletAccount = jest.fn();
jest.mock("../bridge/getWalletAccount", () => ({
  getWalletAccount: (...args: unknown[]) => mockGetWalletAccount(...args),
}));
jest.mock("../bridge/explorer", () => ({
  bindExplorer: jest.fn((walletAccount: unknown) => walletAccount),
}));

// Real mainnet Zcash P2PKH addresses.
const RECIPIENT = "t1b1Rbw2shhJkP6MCnCyxCPuyFedHrwKty8";
const RECEIVE_ADDR = "t1g8s14mB4t3mA7b47q3P9y7sT1k2C6Q6p3";
const CHANGE_ADDR = "t1c9Q5K9Q7K9Q7K9Q7K9Q7K9Q7K9Q7K9Q7K";

// Valid Zcash mainnet xpub (standard BIP32 format, only used for change derivation mock).
const TX_V4_HEX = "0400008085202f89" + "00".repeat(40);
const TX_V5_HEX = "0500008026a7270a" + "00".repeat(40);
const TX_V6_HEX = "0600008000000000" + "00".repeat(40);
const TX_V7_HEX = "0700008007000000" + "00".repeat(40);
const TX_V7_UPPER_HEX = "07000080ABCDEF01" + "00".repeat(40);

const logger = jest.fn();

type FixtureUtxo = {
  hash: string;
  outputIndex?: number;
  value: number;
  txHex: string;
  version?: number;
  address?: string;
};

function createWalletFixture(utxos: FixtureUtxo[]): {
  walletAccount: WalletAccount;
  account: ZcashAccount;
  getTxHex: jest.Mock<Promise<string>, [string]>;
} {
  const storage = new BitcoinLikeStorage();
  const hexByHash = new Map<string, string>();
  const txs: Array<TX & { version?: number }> = [];

  const txByAddressAndHash = new Map<string, TX & { version?: number }>();

  for (const item of utxos) {
    const address = item.address ?? RECEIVE_ADDR;
    const outputIndex = item.outputIndex ?? 0;
    hexByHash.set(item.hash, item.txHex);
    const key = `${address}-${item.hash}`;
    let tx = txByAddressAndHash.get(key);
    if (!tx) {
      tx = {
        id: item.hash,
        account: 0,
        index: 0,
        received_at: "2026-12-01T00:00:00Z",
        block: { height: 3_400_000, hash: "bb".repeat(32), time: "2026-12-01T00:00:00Z" },
        address,
        inputs: [],
        outputs: [],
        ...(item.version !== undefined && { version: item.version }),
      };
      txByAddressAndHash.set(key, tx);
      txs.push(tx);
    }
    tx.outputs.push({
      value: String(item.value),
      address,
      output_hash: item.hash,
      output_index: outputIndex,
      block_height: 3_400_000,
      rbf: false,
    });
  }
  storage.appendTxs(logger, txs);

  const getTxHex = jest.fn(async (txId: string) => {
    const hex = hexByHash.get(txId);
    if (!hex) throw new Error(`tx not found: ${txId}`);
    return hex;
  });

  const explorer = { getTxHex } as unknown as IExplorer;
  const crypto = cryptoFactory("zcash");
  const xpub = new Xpub({
    storage,
    explorer,
    crypto,
    xpub: "xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8",
    derivationMode: DerivationModes.LEGACY,
  });
  xpub.currentBlockHeight = 3_500_000;
  // Deterministic change address so tests never depend on BIP32 key derivation.
  jest.spyOn(xpub, "getNewAddress").mockResolvedValue({
    account: 1,
    index: 0,
    address: RECIPIENT,
  });

  const walletAccount: WalletAccount = {
    params: {
      path: "44'/133'",
      index: 0,
      currency: "zcash",
      network: "mainnet",
      derivationMode: DerivationModes.LEGACY,
    },
    xpub,
  };

  const bitcoinUtxos: BitcoinOutput[] = utxos.map(item => ({
    hash: item.hash,
    outputIndex: item.outputIndex ?? 0,
    blockHeight: 3_400_000,
    address: item.address ?? RECEIVE_ADDR,
    value: new BigNumber(item.value),
    rbf: false,
    isChange: false,
  }));

  const account = {
    type: "Account",
    id: "js:2:zcash:xpub:",
    currency: { id: "zcash", name: "Zcash" },
    blockHeight: 3_500_000,
    balance: bitcoinUtxos.reduce((sum, u) => sum.plus(u.value), new BigNumber(0)),
    spendableBalance: bitcoinUtxos.reduce((sum, u) => sum.plus(u.value), new BigNumber(0)),
    bitcoinResources: { utxos: bitcoinUtxos, walletAccount },
    pendingOperations: [],
  } as unknown as ZcashAccount;

  mockGetWalletAccount.mockReturnValue(walletAccount);

  return { walletAccount, account, getTxHex };
}

const makeTx = (fields: Partial<Transaction> = {}): Transaction =>
  ({
    family: "zcash",
    amount: new BigNumber(50_000),
    recipient: RECIPIENT,
    transferType: "transparent",
    useAllAmount: false,
    ...fields,
  }) as Transaction;

beforeEach(() => {
  jest.clearAllMocks();
});

describe("v7 detection helpers", () => {
  it("recognises Zcash v7 raw tx hex headers case-insensitively", () => {
    expect(isZcashV7TxHex(TX_V7_HEX)).toBe(true);
    expect(isZcashV7TxHex(TX_V7_UPPER_HEX)).toBe(true);
    expect(isZcashV7TxHex("0x07000080deadbeef")).toBe(true);
    expect(isZcashV7TxHex("  07000080  ")).toBe(true);

    expect(isZcashV7TxHex(TX_V4_HEX)).toBe(false);
    expect(isZcashV7TxHex(TX_V5_HEX)).toBe(false);
    expect(isZcashV7TxHex(TX_V6_HEX)).toBe(false);
    expect(isZcashV7TxHex("070000")).toBe(false);
    expect(isZcashV7TxHex("")).toBe(false);
    expect(isZcashV7TxHex(null)).toBe(false);
    expect(isZcashV7TxHex(undefined)).toBe(false);
  });

  it("recognises Zcash v7 version numbers (7 and 0x80000007)", () => {
    expect(isZcashV7Version(7)).toBe(true);
    expect(isZcashV7Version(0x80000007)).toBe(true);
    expect(isZcashV7Version(4)).toBe(false);
    expect(isZcashV7Version(5)).toBe(false);
    expect(isZcashV7Version(6)).toBe(false);
    expect(isZcashV7Version(0x80000005)).toBe(false);
    expect(isZcashV7Version(0x80000006)).toBe(false);
    expect(isZcashV7Version("7")).toBe(false);
    expect(isZcashV7Version(undefined)).toBe(false);
  });

  it("deduplicates merged exclusion lists while preserving order", () => {
    expect(
      mergeExcludedUtxos(
        [
          { hash: "aa", outputIndex: 0 },
          { hash: "bb", outputIndex: 1 },
        ],
        [
          { hash: "bb", outputIndex: 1 },
          { hash: "cc", outputIndex: 0 },
        ],
      ),
    ).toEqual([
      { hash: "aa", outputIndex: 0 },
      { hash: "bb", outputIndex: 1 },
      { hash: "cc", outputIndex: 0 },
    ]);
  });

  it("uses stored tx.version when available without calling explorer.getTxHex", async () => {
    const { walletAccount, getTxHex } = createWalletFixture([
      { hash: "v7_plain", value: 1_000, txHex: TX_V7_HEX, version: 7 },
      { hash: "v7_ow", value: 2_000, txHex: TX_V7_HEX, version: 0x80000007 },
      { hash: "v5_ok", value: 100_000, txHex: TX_V5_HEX, version: 5 },
    ]);

    const scan = await scanLegacyV7Utxos(walletAccount);

    expect(getTxHex).not.toHaveBeenCalled();
    expect(scan.excludedUtxos).toEqual([
      { hash: "v7_plain", outputIndex: 0 },
      { hash: "v7_ow", outputIndex: 0 },
    ]);
    expect(scan.v7Balance.toNumber()).toBe(3_000);
    expect(scan.spendableBalance.toNumber()).toBe(100_000);
    expect(scan.totalBalance.toNumber()).toBe(103_000);
  });

  it("deduplicates explorer.getTxHex calls and handles fetch failures gracefully", async () => {
    const { walletAccount, getTxHex } = createWalletFixture([
      { hash: "v7_shared", outputIndex: 0, value: 1_000, txHex: TX_V7_HEX },
      { hash: "v7_shared", outputIndex: 1, value: 2_000, txHex: TX_V7_HEX },
      { hash: "v5_ok", outputIndex: 0, value: 50_000, txHex: TX_V5_HEX },
    ]);
    // Simulate a missing/replaced tx for one hash.
    getTxHex.mockImplementation(async hash => {
      if (hash === "v7_shared") return TX_V7_HEX;
      throw new Error("404");
    });

    const scan = await scanLegacyV7Utxos(walletAccount);

    expect(getTxHex).toHaveBeenCalledTimes(2);
    expect(scan.excludedUtxos).toEqual([
      { hash: "v7_shared", outputIndex: 0 },
      { hash: "v7_shared", outputIndex: 1 },
    ]);
  });

  it("computes v7 shortfall classification accurately", () => {
    const scan = {
      excludedUtxos: [{ hash: "v7", outputIndex: 0 }],
      v7Hashes: new Set(["v7"]),
      totalBalance: new BigNumber(150_000),
      v7Balance: new BigNumber(100_000),
      spendableBalance: new BigNumber(50_000),
    };

    expect(
      isV7ExclusionShortfall(scan, { amount: new BigNumber(80_000), useAllAmount: false }),
    ).toBe(true);
    expect(
      isV7ExclusionShortfall(scan, { amount: new BigNumber(200_000), useAllAmount: false }),
    ).toBe(false);
    expect(isV7ExclusionShortfall(scan, { amount: new BigNumber(0), useAllAmount: true })).toBe(
      true,
    );
    expect(isV7ExclusionShortfall(scan, { amount: new BigNumber(0), useAllAmount: false })).toBe(
      false,
    );
  });
});

describe("Day-0 anti-brick v7 UTXO filter on legacy path", () => {
  it("excludes a small v7 dust UTXO so v5/v6 UTXOs spend cleanly (Merge would otherwise pick dust first)", async () => {
    const { walletAccount, account } = createWalletFixture([
      { hash: "v7_dust", value: 1_000, txHex: TX_V7_HEX },
      { hash: "v5_main", value: 100_000, txHex: TX_V5_HEX },
      { hash: "v6_main", value: 200_000, txHex: TX_V6_HEX },
    ]);

    // Sanity check: raw wallet-btc Merge (without exclusion) picks smallest UTXO (v7_dust) first!
    const rawPicked = await new Merge(
      walletAccount.xpub.crypto,
      walletAccount.xpub.derivationMode,
      [],
    ).selectUnspentUtxosToUse(
      logger,
      walletAccount.xpub,
      [
        {
          script: walletAccount.xpub.crypto.toOutputScript(RECIPIENT),
          value: new BigNumber(50_000),
          address: RECIPIENT,
          isChange: false,
        },
      ],
      10,
    );
    expect(rawPicked.unspentUtxos.some(u => u.output_hash === "v7_dust")).toBe(true);

    // 1. Fixed-amount legacy build excludes v7_dust and spends v5_main cleanly.
    const { txInfo } = await buildLegacyTransaction(
      logger,
      walletAccount,
      makeTx({ amount: new BigNumber(50_000) }),
      LEGACY_MARGINAL_FEE,
    );
    expect(txInfo.inputs.map(i => i.output_hash)).toEqual(["v5_main"]);
    expect(txInfo.inputs.some(i => i.output_hash === "v7_dust")).toBe(false);

    // 2. Send-max legacy build excludes v7_dust and spends both v5_main + v6_main cleanly.
    const { txInfo: maxTxInfo } = await buildLegacyTransaction(
      logger,
      walletAccount,
      makeTx({ useAllAmount: true, amount: new BigNumber(0) }),
      LEGACY_MARGINAL_FEE,
    );
    expect(maxTxInfo.inputs.map(i => i.output_hash).sort()).toEqual(["v5_main", "v6_main"]);
    expect(maxTxInfo.inputs.some(i => i.output_hash === "v7_dust")).toBe(false);

    // 3. Legacy estimateMaxSpendable excludes v7_dust (max <= 300_000 - fee, not 301_000 - fee).
    const maxSpendable = await buildLegacyEstimateMaxSpendable(testContext)({
      account,
      transaction: makeTx(),
    });
    expect(maxSpendable.gt(200_000)).toBe(true);
    expect(maxSpendable.lt(300_000)).toBe(true);

    // 4. Legacy prepareTransaction and getTransactionStatus succeed cleanly.
    const prepared = await buildLegacyPrepareTransaction(testContext)(
      account,
      makeTx({ amount: new BigNumber(50_000) }),
    );
    expect(prepared.zcashFee?.gt(0)).toBe(true);

    const status = await buildLegacyGetTransactionStatus(testContext)(account, prepared);
    expect(status.errors).toEqual({});
    expect(status.amount).toEqual(new BigNumber(50_000));

    // 5. Legacy signOperation signs cleanly and never feeds v7 hex to splitTransaction.
    const createPaymentTransaction = jest.fn(async () => "signed-hex");
    const signerContext: SignerContext = (_id, fn) =>
      fn({ createPaymentTransaction } as unknown as BitcoinSigner);
    const events = await firstValueFrom(
      buildLegacySignOperation(
        signerContext,
        testContext,
      )({
        account,
        deviceId: "d",
        transaction: prepared,
      }).pipe(toArray()),
    );
    expect(events.some(e => e.type === "signed")).toBe(true);
    expect(mockSplitTransaction).toHaveBeenCalledTimes(1);
    expect(mockSplitTransaction).toHaveBeenCalledWith(TX_V5_HEX, true, true, ["zcash", "sapling"]);
  });

  it("does NOT exclude v7-funded UTXOs in Desktop PCZT mode (isShieldedEnabled = true)", async () => {
    const { account } = createWalletFixture([
      { hash: "v7_big", value: 150_000, txHex: TX_V7_HEX },
      { hash: "v5_small", value: 50_000, txHex: TX_V5_HEX },
    ]);
    const signerContext: SignerContext = (_id, fn) => fn({} as unknown as BitcoinSigner);
    const { accountBridge } = createBridges(signerContext, testContext, {
      isShieldedEnabled: () => true,
    });

    // Desktop PCZT estimateMaxSpendable includes BOTH v7_big (150k) and v5_small (50k) = 200k - 10k fee = 190k.
    const max = await accountBridge.estimateMaxSpendable({
      account,
      transaction: makeTx({ transferType: "transparent" }),
    });
    expect(max.toNumber()).toBe(190_000);

    // Desktop PCZT prepareTransaction and getTransactionStatus allow sending 180k (requires v7_big!).
    const prepared = await accountBridge.prepareTransaction(
      account,
      makeTx({ transferType: "transparent", amount: new BigNumber(180_000) }),
    );
    expect(prepared.zcashFee?.toNumber()).toBe(10_000);
    expect(prepared.changeAmount?.toNumber()).toBe(10_000);

    const status = await accountBridge.getTransactionStatus(account, prepared);
    expect(status.errors).toEqual({});

    // Pure v7-only balance is also fully spendable in Desktop PCZT mode.
    const { account: pureV7Account } = createWalletFixture([
      { hash: "v7_only", value: 150_000, txHex: TX_V7_HEX },
    ]);
    const pureV7Max = await accountBridge.estimateMaxSpendable({
      account: pureV7Account,
      transaction: makeTx({ transferType: "transparent" }),
    });
    expect(pureV7Max.toNumber()).toBe(140_000);
  });

  it("fails cleanly with ZcashLegacyV7InputsNotSupported on a pure v7-only balance on the legacy path", async () => {
    const { walletAccount, account } = createWalletFixture([
      { hash: "v7_only", value: 150_000, txHex: TX_V7_HEX },
    ]);

    // 1. estimateMaxSpendable reports 0 (no legacy-spendable UTXOs).
    const max = await buildLegacyEstimateMaxSpendable(testContext)({
      account,
      transaction: makeTx(),
    });
    expect(max.toNumber()).toBe(0);

    // 2. buildLegacyTransaction rejects cleanly for both fixed amount and send-max.
    await expect(
      buildLegacyTransaction(
        logger,
        walletAccount,
        makeTx({ amount: new BigNumber(50_000) }),
        LEGACY_MARGINAL_FEE,
      ),
    ).rejects.toBeInstanceOf(ZcashLegacyV7InputsNotSupported);

    await expect(
      buildLegacyTransaction(
        logger,
        walletAccount,
        makeTx({ useAllAmount: true, amount: new BigNumber(0) }),
        LEGACY_MARGINAL_FEE,
      ),
    ).rejects.toBeInstanceOf(ZcashLegacyV7InputsNotSupported);

    // 3. Requesting more than total balance still reports genuine NotEnoughBalance.
    await expect(
      buildLegacyTransaction(
        logger,
        walletAccount,
        makeTx({ amount: new BigNumber(500_000) }),
        LEGACY_MARGINAL_FEE,
      ),
    ).rejects.toMatchObject({ name: "NotEnoughBalance" });

    const tooMuchStatus = await buildLegacyGetTransactionStatus(testContext)(
      account,
      makeTx({ amount: new BigNumber(500_000) }),
    );
    expect(tooMuchStatus.errors.amount).toBeInstanceOf(NotEnoughBalance);

    // 4. prepareTransaction resets fee without crashing; getTransactionStatus surfaces the typed error.
    const prepared = await buildLegacyPrepareTransaction(testContext)(
      account,
      makeTx({ amount: new BigNumber(50_000) }),
    );
    expect(prepared.zcashFee).toBeUndefined();

    const fixedStatus = await buildLegacyGetTransactionStatus(testContext)(
      account,
      makeTx({ amount: new BigNumber(50_000) }),
    );
    expect(fixedStatus.errors.amount).toBeInstanceOf(ZcashLegacyV7InputsNotSupported);

    const maxStatus = await buildLegacyGetTransactionStatus(testContext)(
      account,
      makeTx({ useAllAmount: true, amount: new BigNumber(0) }),
    );
    expect(maxStatus.errors.amount).toBeInstanceOf(ZcashLegacyV7InputsNotSupported);

    // 5. signOperation rejects cleanly and NEVER invokes splitTransaction or the hardware device.
    const createPaymentTransaction = jest.fn();
    const signerContext: SignerContext = (_id, fn) =>
      fn({ createPaymentTransaction } as unknown as BitcoinSigner);
    await expect(
      firstValueFrom(
        buildLegacySignOperation(
          signerContext,
          testContext,
        )({
          account,
          deviceId: "d",
          transaction: makeTx({ amount: new BigNumber(50_000) }),
        }),
      ),
    ).rejects.toBeInstanceOf(ZcashLegacyV7InputsNotSupported);
    expect(mockSplitTransaction).not.toHaveBeenCalled();
    expect(createPaymentTransaction).not.toHaveBeenCalled();
  });

  it("reports ZcashLegacyV7InputsNotSupported when remaining non-v7 UTXOs cannot cover the requested amount", async () => {
    const { walletAccount, account } = createWalletFixture([
      { hash: "v5_small", value: 40_000, txHex: TX_V5_HEX },
      { hash: "v7_big", value: 200_000, txHex: TX_V7_HEX },
    ]);

    // Sending 100_000 fits total (240_000) but exceeds legacy-spendable non-v7 (40_000).
    await expect(
      buildLegacyTransaction(
        logger,
        walletAccount,
        makeTx({ amount: new BigNumber(100_000) }),
        LEGACY_MARGINAL_FEE,
      ),
    ).rejects.toBeInstanceOf(ZcashLegacyV7InputsNotSupported);

    const status = await buildLegacyGetTransactionStatus(testContext)(
      account,
      makeTx({ amount: new BigNumber(100_000) }),
    );
    expect(status.errors.amount).toBeInstanceOf(ZcashLegacyV7InputsNotSupported);
  });

  describe("Nano S prepared legacy signing (buildPreparedLegacyTransaction)", () => {
    const desktopPrepare = buildPrepareTransaction(testContext);

    it("fails cleanly with ZcashLegacyV7InputsNotSupported when the reviewed send requires a v7 UTXO", async () => {
      const { walletAccount, account } = createWalletFixture([
        { hash: "v7_only", value: 150_000, txHex: TX_V7_HEX },
      ]);
      const reviewed = await desktopPrepare(
        account,
        makeTx({ transferType: "transparent", amount: new BigNumber(50_000) }),
      );

      await expect(
        buildPreparedLegacyTransaction(
          logger,
          walletAccount,
          account,
          reviewed,
          LEGACY_MARGINAL_FEE,
        ),
      ).rejects.toBeInstanceOf(ZcashLegacyV7InputsNotSupported);

      const createPaymentTransaction = jest.fn();
      const signerContext: SignerContext = (_id, fn) =>
        fn({ createPaymentTransaction } as unknown as BitcoinSigner);
      await expect(
        firstValueFrom(
          buildPreparedLegacySignOperation(
            signerContext,
            testContext,
          )({
            account,
            deviceId: "nanoS",
            transaction: reviewed,
          }),
        ),
      ).rejects.toBeInstanceOf(ZcashLegacyV7InputsNotSupported);
      expect(mockSplitTransaction).not.toHaveBeenCalled();
      expect(createPaymentTransaction).not.toHaveBeenCalled();
    });

    it("fails cleanly with ZcashLegacyV7InputsNotSupported when Desktop review included both v5 and v7 UTXOs", async () => {
      const { walletAccount, account } = createWalletFixture([
        { hash: "v5_main", value: 100_000, txHex: TX_V5_HEX },
        { hash: "v7_dust", value: 1_000, txHex: TX_V7_HEX },
      ]);
      const reviewed = await desktopPrepare(
        account,
        makeTx({ transferType: "transparent", amount: new BigNumber(50_000) }),
      );

      await expect(
        buildPreparedLegacyTransaction(
          logger,
          walletAccount,
          account,
          reviewed,
          LEGACY_MARGINAL_FEE,
        ),
      ).rejects.toBeInstanceOf(ZcashLegacyV7InputsNotSupported);
    });

    it("excludes a v7 dust UTXO that arrived after review and still signs the reviewed v5 UTXO cleanly", async () => {
      // Review happened when only v5_main existed.
      const { account: reviewAccount } = createWalletFixture([
        { hash: "v5_main", value: 100_000, txHex: TX_V5_HEX },
      ]);
      const reviewed = await desktopPrepare(
        reviewAccount,
        makeTx({ transferType: "transparent", amount: new BigNumber(50_000) }),
      );

      // Before Nano S signs, a v7 dust UTXO lands on the account.
      const { walletAccount: signingWallet, account: signingAccount } = createWalletFixture([
        { hash: "v5_main", value: 100_000, txHex: TX_V5_HEX },
        { hash: "v7_dust", value: 1_000, txHex: TX_V7_HEX },
      ]);

      const txInfo = await buildPreparedLegacyTransaction(
        logger,
        signingWallet,
        signingAccount,
        reviewed,
        LEGACY_MARGINAL_FEE,
      );

      expect(txInfo.inputs.map(i => i.output_hash)).toEqual(["v5_main"]);
      expect(txInfo.fee).toBe(reviewed.zcashFee!.toNumber());
      expect(await findV7Outpoints(signingWallet, signingAccount.bitcoinResources!.utxos)).toEqual([
        { hash: "v7_dust", outputIndex: 0 },
      ]);
    });
  });

  it("rejects any v7 txHex in signOperation defense-in-depth before calling splitTransaction", async () => {
    const { walletAccount, account } = createWalletFixture([
      { hash: "v5_main", value: 100_000, txHex: TX_V5_HEX },
    ]);
    // Simulate a rogue build returning a v7 txHex anyway.
    jest.spyOn(walletAccount.xpub, "buildTx").mockResolvedValueOnce({
      inputs: [
        {
          txHex: TX_V7_HEX,
          value: "100000",
          address: RECEIVE_ADDR,
          output_hash: "v7_sneaky",
          output_index: 0,
          sequence: 0xffffffff,
          block_height: 3_400_000,
        },
      ],
      associatedDerivations: [[0, 0]],
      outputs: [
        {
          value: new BigNumber(50_000),
          address: RECIPIENT,
          script: Buffer.alloc(25),
          isChange: false,
        },
      ],
      fee: 10_000,
      changeAddress: { account: 1, index: 0, address: CHANGE_ADDR },
    });

    const createPaymentTransaction = jest.fn();
    const signerContext: SignerContext = (_id, fn) =>
      fn({ createPaymentTransaction } as unknown as BitcoinSigner);

    await expect(
      firstValueFrom(
        buildLegacySignOperation(
          signerContext,
          testContext,
        )({
          account,
          deviceId: "d",
          transaction: makeTx({ amount: new BigNumber(50_000) }),
        }),
      ),
    ).rejects.toBeInstanceOf(ZcashLegacyV7InputsNotSupported);
    expect(mockSplitTransaction).not.toHaveBeenCalled();
    expect(createPaymentTransaction).not.toHaveBeenCalled();
  });
});
