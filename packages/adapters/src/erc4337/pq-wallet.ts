/**
 * Post-quantum smart-account adapters (master plan §6.5 T-6.1/T-6.2): expose the
 * SLH-DSA smart accounts (sphinc-wallet's `Wallet`, autolift's `Cell`) through
 * the wallitify smartWalletAdapter seam.
 *
 * Shared characteristics (both contracts are OZ `Account` + `ERC-7821` +
 * `IERC-1271` with SLH-DSA verification against the userOpHash):
 * - Owner signature: SLH-DSA over the userOpHash — arbitrary length, so the
 *   adapter uses `ownerSignatureFormat: "raw"`. The owner handler must hold the
 *   SLH-DSA-SHA2-128s key matching the account's registered pubkey.
 * - callData: ERC-7821 batch execution — mode = default batch
 *   (callType 0x01, execType 0x00, selector 0), executionData =
 *   abi.encode(Execution[]) — verified against the vendored OZ draft-ERC7821.
 * - Gas floors: SLH-DSA-128s verification is ~2.0M gas and the signature is
 *   7,856 bytes of calldata (slhdsa-solidity benchmarks); bundler estimates
 *   must not undercut those.
 * - Factory: the counterfactual account is deployed by the account's factory
 *   call (beacon `construct` / store `newCellProxy`) via the EntryPoint's
 *   initCode field.
 */
import { AbiCoder, concat, keccak256, toUtf8Bytes } from "ethers";
import { smartWalletAdapter, type SmartWalletOptions } from "./smart-wallet.js";

const coder = AbiCoder.defaultAbiCoder();

/** ERC-7821 default batch mode: callType=batch(0x01), execType=default(0x00), unused selector 0. */
export const ERC7821_BATCH_MODE =
  "0x0100000000000000000000000000000000000000000000000000000000000000";

/** The real execute(bytes32 mode, bytes executionData) selector — the earlier
 *  version used ERC7821_BATCH_MODE's own prefix here, which no ERC-7821
 *  contract dispatches on. */
export const EXECUTE_7821_SELECTOR = "0x" + keccak256(toUtf8Bytes("execute(bytes32,bytes)")).slice(2, 10);

/** Encode one call as ERC-7821 batch execute(mode, executionData). */
export function encode7821BatchCall(to: string, value: bigint, data: string): string {
  const executionData = coder.encode(
    ["(address,uint256,bytes)[]"],
    [[[to, value, data]]],
  );
  // execute(bytes32 mode, bytes executionData) — both args, ABI-encoded.
  return (
    EXECUTE_7821_SELECTOR +
    coder.encode(["bytes32", "bytes"], [ERC7821_BATCH_MODE, executionData]).slice(2)
  );
}

/** SLH-DSA-SHA2-128s gas floors (slhdsa-solidity README benchmarks + signature calldata). */
export const SLHDSA_128S_GAS_FLOORS = {
  verificationGasLimit: 2_500_000n,
  preVerificationGas: 550_000n,
};

export interface PqWalletAccountOptions {
  /** The account's 32-byte SLH-DSA-SHA2-128s public key (0x + 64 hex). */
  pubkey: string;
  /** The account's counterfactual address (CREATE2 over the proxy initcode). */
  address: string;
  /** The factory contract that deploys the account for this pubkey. */
  factoryAddress: string;
}

function require32BytePubkey(pubkey: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(pubkey)) {
    throw new Error("pubkey must be a 32-byte hex SLH-DSA-SHA2-128s public key (0x + 64 hex chars)");
  }
  return pubkey.toLowerCase();
}

/**
 * sphinc-wallet adapter (T-6.1): the account is `Wallet` behind `WalletProxy`;
 * the factory call is `WalletProvider.construct(bytes pubkey, uint256 flags)`
 * with flags = 0 (ownership stays with the beacon's owner).
 */
export function sphincWalletAdapter(
  opts: Omit<SmartWalletOptions, "ownerSignatureFormat" | "gasFloors" | "account"> & {
    account: {
      pubkey: string;
      address: string;
      /** WalletProvider (beacon) address. */
      beaconAddress: string;
    };
  },
): (req: import("@mythdao/wallet-protocol").WalletRequest) => Promise<unknown> {
  const pubkey = require32BytePubkey(opts.account.pubkey);
  const factoryData = coder.encode(["bytes", "uint256"], [pubkey, 0]);
  // selector for construct(bytes,uint256)
  const constructSelector = "0x" + keccak256(toUtf8Bytes("construct(bytes,uint256)")).slice(2, 10);
  const full: SmartWalletOptions = {
    ...opts,
    ownerSignatureFormat: "raw",
    gasFloors: SLHDSA_128S_GAS_FLOORS,
    account: {
      address: opts.account.address,
      factory: { address: opts.account.beaconAddress, factoryData: constructSelector + factoryData.slice(2) },
      encodeCall: encode7821BatchCall,
    },
  };
  return smartWalletAdapter(full);
}

/**
 * autolift adapter (T-6.2): the account is `Cell` behind `CellProxy`; the
 * factory call is `Store.newCellProxy(bytes pubkey)`. Authorization: the Store
 * validates via its presig registry or SLH-DSA against the cell's registered
 * pubkey — the owner signs the userOpHash with that key.
 */
export function cellAdapter(
  opts: Omit<SmartWalletOptions, "ownerSignatureFormat" | "gasFloors" | "account" | "executionPermission"> & {
    account: {
      pubkey: string;
      address: string;
      /** Store address (deploys + compels the Cell). */
      storeAddress: string;
    };
  },
): (req: import("@mythdao/wallet-protocol").WalletRequest) => Promise<unknown> {
  const pubkey = require32BytePubkey(opts.account.pubkey);
  const newCellSelector = "0x" + keccak256(toUtf8Bytes("newCellProxy(bytes)")).slice(2, 10);
  const factoryData = coder.encode(["bytes"], [pubkey]);
  const { executionPermission: _disabled, ...cellOptions } = opts as typeof opts & Pick<SmartWalletOptions, "executionPermission">;
  const full: SmartWalletOptions = {
    ...cellOptions,
    ownerSignatureFormat: "raw",
    gasFloors: SLHDSA_128S_GAS_FLOORS,
    account: {
      address: opts.account.address,
      factory: { address: opts.account.storeAddress, factoryData: newCellSelector + factoryData.slice(2) },
      encodeCall: encode7821BatchCall,
    },
  };
  return smartWalletAdapter(full);
}

/** Counterfactual Wallet address: CREATE2(beacon, keccak256(pubkey), keccak256(initCode)). */
export function predictWalletAddress(
  beaconAddress: string,
  pubkey: string,
  walletProxyCreationCode: string,
): string {
  const pk = require32BytePubkey(pubkey);
  const initCode = concat([
    walletProxyCreationCode,
    coder.encode(["address", "bytes"], [beaconAddress, pk]),
  ]);
  const salt = keccak256(pk);
  return create2Address(beaconAddress, salt, initCode);
}

/** Counterfactual Cell address: CREATE2(store, keccak256(pubkey), keccak256(initCode)). */
export function predictCellAddress(
  storeAddress: string,
  pubkey: string,
  cellProxyCreationCode: string,
): string {
  const pk = require32BytePubkey(pubkey);
  const initCode = concat([
    cellProxyCreationCode,
    coder.encode(["address"], [storeAddress]),
  ]);
  const salt = keccak256(pk);
  return create2Address(storeAddress, salt, initCode);
}

function create2Address(deployer: string, salt: string, initCode: string): string {
  // CREATE2 preimage: 0xff ++ deployer(20 raw bytes) ++ salt(32) ++ keccak(initCode).
  // Do NOT pad the deployer to 32 bytes — the preimage is bytes1++address++bytes32++bytes32.
  const digest = keccak256(
    concat(["0xff", deployer.toLowerCase(), salt, keccak256(initCode)]),
  );
  return "0x" + digest.slice(-40);
}
