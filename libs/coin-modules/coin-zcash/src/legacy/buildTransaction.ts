import BigNumber from "bignumber.js";
import wallet, { Merge, type Account as WalletAccount } from "@ledgerhq/wallet-btc/index";
import type { TransactionInfo } from "@ledgerhq/wallet-btc/index";
import { NotEnoughBalance } from "@ledgerhq/ledger-wallet-framework/errors";
import type { CryptoCurrency } from "@ledgerhq/ledger-wallet-framework/types";
import type { Logger } from "@ledgerhq/coin-module-framework/config";
import type { ZcashContext } from "../config";
import type { Transaction, ZcashAccount } from "../types/bridge";
import { bindExplorer } from "../bridge/explorer";
import { getWalletAccount } from "../bridge/getWalletAccount";
import { resolveTransparentUtxos } from "../bridge/statusHelpers";
import { ZcashLegacyV7InputsNotSupported, ZcashPreparedBuildMismatch } from "../types/errors";
import { selectTransparentInputs } from "../logic/coin-selection";
import { FixedSelection, type Outpoint } from "./fixedSelection";
import { buildAtZip317Rate, zcashSafeFeePerByte, type PricedBuild } from "./fees";
import {
  findV7Outpoints,
  isV7ExclusionShortfall,
  isZcashV7TxHex,
  scanLegacyV7Utxos,
} from "./v7Filter";

// Non-final: the sequence a send that is not replaceable carries.
const SEQUENCE_FINAL = 0xffffffff;

/**
 * The account's wallet-btc engine, pointed at the explorer the coin config
 * names (a deserialized account carries none until it is bound).
 */
export async function resolveWalletAccount(
  context: ZcashContext,
  account: ZcashAccount,
  currency: CryptoCurrency = account.currency,
): Promise<WalletAccount> {
  const config = await context.config(currency.id);
  return bindExplorer(getWalletAccount(account), currency, config);
}

/**
 * Selects the inputs and the change of a transparent send with wallet-btc, as
 * coin-bitcoin does. Zcash spends P2PKH only: no RBF, no custom picking.
 */
async function buildAtRate(
  logger: Logger,
  walletAccount: WalletAccount,
  transaction: Transaction,
  feePerByte: BigNumber,
  excludedUtxos: Outpoint[],
): Promise<TransactionInfo> {
  const { recipient, useAllAmount } = transaction;
  const rate = feePerByte.toNumber(); //!\ wallet-btc handles fees as a JS number

  const amount = useAllAmount
    ? await wallet.estimateAccountMaxSpendable(logger, walletAccount, rate, excludedUtxos, [
        recipient,
      ])
    : transaction.amount;

  if (useAllAmount && amount.lte(0)) {
    throw new NotEnoughBalance();
  }

  return walletAccount.xpub.buildTx(logger, {
    destAddress: recipient,
    amount,
    feePerByte: rate,
    changeAddress: await walletAccount.xpub.getNewAddress(1, 1),
    utxoPickingStrategy: new Merge(walletAccount.xpub.crypto, walletAccount.xpub.derivationMode, [
      ...excludedUtxos,
    ]),
    sequence: SEQUENCE_FINAL,
  });
}

/** Builds the transaction at the rate that makes it pay exactly what ZIP-317 asks. */
export async function buildLegacyTransaction(
  logger: Logger,
  walletAccount: WalletAccount,
  transaction: Transaction,
  marginalFee: number,
): Promise<PricedBuild> {
  const v7Scan = await scanLegacyV7Utxos(walletAccount);

  try {
    const built = await buildAtZip317Rate(
      zcashSafeFeePerByte(
        walletAccount.xpub.crypto,
        walletAccount.xpub.derivationMode,
        marginalFee,
      ),
      marginalFee,
      feePerByte =>
        buildAtRate(logger, walletAccount, transaction, feePerByte, v7Scan.excludedUtxos),
    );
    if (built.txInfo.inputs?.some(input => isZcashV7TxHex(input.txHex))) {
      throw new ZcashLegacyV7InputsNotSupported();
    }
    return built;
  } catch (error) {
    if (
      (error as Error)?.name === "NotEnoughBalance" &&
      isV7ExclusionShortfall(v7Scan, transaction)
    ) {
      throw new ZcashLegacyV7InputsNotSupported();
    }
    throw error;
  }
}

/**
 * Builds the transaction the prepare step priced: the same inputs, fee, amount
 * and change, instead of wallet-btc's own selection. The device then signs what
 * the user reviewed. Refuses (rather than sign something else) when the build
 * cannot reproduce it. `marginalFee` is the ZIP-317 marginal fee the prepare
 * step priced at.
 */
export async function buildPreparedLegacyTransaction(
  logger: Logger,
  walletAccount: WalletAccount,
  account: ZcashAccount,
  transaction: Transaction,
  marginalFee: number,
): Promise<TransactionInfo> {
  const { zcashFee, recipient, amount } = transaction;
  if (!zcashFee) throw new ZcashPreparedBuildMismatch();
  const changeAmount = transaction.changeAmount ?? new BigNumber(0);

  // The inputs are read from the account as it is now, and a sync may have
  // changed them since the review. Exclude Zcash v7-funded UTXOs because legacy
  // hardware signing (Nano S / hw-app-btc) cannot verify v7 trusted inputs,
  // then re-price the spendable set against what the user reviewed.
  const utxos = resolveTransparentUtxos(account, transaction);
  const v7Outpoints = await findV7Outpoints(walletAccount, utxos);
  const v7Keys = new Set(v7Outpoints.map(outpoint => `${outpoint.hash}-${outpoint.outputIndex}`));
  const spendableUtxos =
    v7Keys.size === 0
      ? utxos
      : utxos.filter(utxo => !v7Keys.has(`${utxo.hash}-${utxo.outputIndex}`));

  const matchesReviewed = (candidate: ReturnType<typeof selectTransparentInputs>): boolean =>
    Boolean(
      candidate &&
      candidate.fee.eq(zcashFee) &&
      candidate.totalInput.minus(amount).minus(zcashFee).eq(changeAmount),
    );

  const repriced = selectTransparentInputs(
    spendableUtxos.map(utxo => utxo.value),
    amount,
    !!transaction.useAllAmount,
    transaction.transferType,
    marginalFee,
  );
  if (!matchesReviewed(repriced)) {
    if (v7Outpoints.length > 0) {
      const repricedWithV7 = selectTransparentInputs(
        utxos.map(utxo => utxo.value),
        amount,
        !!transaction.useAllAmount,
        transaction.transferType,
        marginalFee,
      );
      if (spendableUtxos.length === 0 || matchesReviewed(repricedWithV7)) {
        throw new ZcashLegacyV7InputsNotSupported();
      }
    }
    throw new ZcashPreparedBuildMismatch();
  }

  const outpoints = spendableUtxos.map(utxo => ({
    hash: utxo.hash,
    outputIndex: utxo.outputIndex,
  }));
  const { crypto, derivationMode } = walletAccount.xpub;
  // The strategy ignores the rate; the type still asks for one.
  const feePerByte = zcashSafeFeePerByte(crypto, derivationMode, marginalFee).toNumber();

  const txInfo = await walletAccount.xpub.buildTx(logger, {
    destAddress: recipient,
    amount,
    feePerByte,
    changeAddress: await walletAccount.xpub.getNewAddress(1, 1),
    utxoPickingStrategy: new FixedSelection(
      crypto,
      derivationMode,
      outpoints,
      zcashFee,
      changeAmount.gt(0),
      v7Outpoints,
    ),
    sequence: SEQUENCE_FINAL,
  });

  if (txInfo.inputs?.some(input => isZcashV7TxHex(input.txHex))) {
    throw new ZcashLegacyV7InputsNotSupported();
  }

  // wallet-btc folds a below-dust change into the fee, where the reviewed
  // selection kept it as change: the fee on screen would not be the one signed.
  const sum = (isChange: boolean) =>
    txInfo.outputs
      .filter(output => !!output.isChange === isChange)
      .reduce((total, output) => total.plus(output.value), new BigNumber(0));
  if (
    !new BigNumber(txInfo.fee).eq(zcashFee) ||
    !sum(false).eq(amount) ||
    !sum(true).eq(changeAmount)
  ) {
    throw new ZcashPreparedBuildMismatch();
  }
  return txInfo;
}
