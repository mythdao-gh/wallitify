/**
 * signerAdapter: translation layer from raw key(s) / signer objects to a
 * Wallitify WalletHandler. Custody stays wherever the SignerAccount
 * implementation keeps it — this adapter only formats calls.
 */
import {
  getBytes,
  isHexString,
  JsonRpcProvider,
  Transaction,
  type BytesLike,
  type Provider,
  type TransactionRequest,
  type TypedDataDomain,
  type TypedDataField,
} from "ethers";
import {
  ErrorCodes,
  ProtocolError,
  type TransactionLike,
  type WalletRequest,
} from "@mythdao/wallet-protocol";

/** Minimal signing surface an account must provide. */
export interface SignerAccount {
  readonly address: string;
  signMessage(message: string | Uint8Array): Promise<string>;
  signTypedData(
    domain: TypedDataDomain,
    types: Record<string, TypedDataField[]>,
    value: Record<string, unknown>,
  ): Promise<string>;
  /** Optional; required for sendTransaction support. */
  signTransaction?(tx: TransactionRequest): Promise<string>;
  /**
   * Optional; required when this signer owns a smart account — signs a raw
   * 32-byte digest (e.g. a ERC-4337 userOpHash) with NO Ethereum prefix.
   */
  signDigest?(digest: string): Promise<string>;
}

/** Custom-method name for raw digest signing via the inner handler. */
export const SIGN_DIGEST_METHOD = "eth_signDigest";

export interface SignerAdapterOptions {
  accounts: SignerAccount[];
  /** Provider used to populate and broadcast sendTransaction. */
  rpc?: Provider;
  /** Chain the signer operates on; switchChain accepts only this. */
  chainId?: number;
}

/**
 * Structural subtype of ethers Wallet/HDNodeWallet — matched by shape so any
 * ethers wallet flavor works without private-field class identity issues.
 */
export interface EthersWalletLike {
  readonly address: string;
  readonly signingKey: { sign(digest: BytesLike): { serialized: string } };
  signMessage(message: string | Uint8Array): Promise<string>;
  signTypedData(
    domain: TypedDataDomain,
    types: Record<string, TypedDataField[]>,
    value: Record<string, unknown>,
  ): Promise<string>;
  signTransaction(tx: TransactionRequest): Promise<string>;
}

/** Wrap an ethers-like wallet as a SignerAccount. */
export function fromEthersWallet(wallet: EthersWalletLike): SignerAccount {
  return {
    address: wallet.address,
    signMessage: (m) => wallet.signMessage(m),
    signTypedData: (d, t, v) => wallet.signTypedData(d, t, v),
    signTransaction: (tx) => wallet.signTransaction(tx),
    signDigest: (digest) =>
      Promise.resolve(wallet.signingKey.sign(digest).serialized),
  };
}

function findAccount(
  accounts: SignerAccount[],
  address: string,
): SignerAccount {
  const acct = accounts.find(
    (a) => a.address.toLowerCase() === address.toLowerCase(),
  );
  if (!acct) {
    throw new ProtocolError(
      ErrorCodes.InvalidParams,
      `unknown account: ${address}`,
    );
  }
  return acct;
}

export function signerAdapter(
  opts: SignerAdapterOptions,
): (req: WalletRequest) => Promise<unknown> {
  const { accounts, rpc } = opts;

  return async (req: WalletRequest): Promise<unknown> => {
    switch (req.kind) {
      case "getAccounts":
        return accounts.map((a) => a.address);

      case "signMessage": {
        // personal_sign semantics: 0x-prefixed messages are hex DATA —
        // decode before signing (ethers treats strings as literal UTF-8).
        const msg = req.message;
        return findAccount(accounts, req.address).signMessage(
          isHexString(msg) ? getBytes(msg) : msg,
        );
      }

      case "signTypedData": {
        const acct = findAccount(accounts, req.address);
        return acct.signTypedData(
          req.typedData.domain,
          req.typedData.types,
          req.typedData.message,
        );
      }

      case "sendTransaction": {
        const acct = findAccount(accounts, req.address);
        if (!acct.signTransaction) {
          throw new ProtocolError(
            ErrorCodes.UnsupportedMethod,
            "account cannot sign transactions",
          );
        }
        if (!rpc) {
          throw new ProtocolError(
            ErrorCodes.InternalError,
            "signerAdapter: no rpc provider configured",
          );
        }
        const tx = await populate(rpc, acct.address, req.tx);
        const signed = await acct.signTransaction(tx);
        const parsed = Transaction.from(signed);
        if (!parsed.hash) {
          throw new ProtocolError(
            ErrorCodes.InternalError,
            "signed transaction has no hash",
          );
        }
        await rpc.broadcastTransaction(signed);
        return parsed.hash;
      }

      case "executionPermission":
        if (req.method === "wallet_getSupportedExecutionPermissions") return {};
        if (req.method === "wallet_getGrantedExecutionPermissions") return [];
        throw new ProtocolError(ErrorCodes.UnsupportedMethod, "EOA accounts cannot issue execution permissions");

      case "switchChain":
        if (opts.chainId !== undefined && req.chainId === opts.chainId)
          return null;
        throw new ProtocolError(
          ErrorCodes.ChainDisconnected,
          `unsupported chain: ${req.chainId}`,
        );

      case "custom":
        if (req.method === SIGN_DIGEST_METHOD) {
          const [address, digest] =
            (req.params as [string, string] | undefined) ?? [];
          if (typeof address !== "string" || typeof digest !== "string") {
            throw new ProtocolError(
              ErrorCodes.InvalidParams,
              `${SIGN_DIGEST_METHOD}: [address, digest]`,
            );
          }
          const acct = findAccount(accounts, address);
          if (!acct.signDigest) {
            throw new ProtocolError(
              ErrorCodes.UnsupportedMethod,
              "account cannot sign raw digests",
            );
          }
          return acct.signDigest(digest);
        }
        throw new ProtocolError(
          ErrorCodes.UnsupportedMethod,
          `unsupported method: ${req.method}`,
        );
    }
  };
}

async function populate(
  rpc: Provider,
  from: string,
  tx: TransactionLike,
): Promise<TransactionRequest> {
  const req: TransactionRequest = { from };
  if (tx.to !== undefined) req.to = tx.to;
  if (tx.value !== undefined) req.value = BigInt(tx.value);
  if (tx.data !== undefined) req.data = tx.data;

  const network = await rpc.getNetwork();
  req.chainId = network.chainId;

  const [nonce, feeData, gasLimit] = await Promise.all([
    rpc.getTransactionCount(from, "pending"),
    rpc.getFeeData(),
    rpc.estimateGas(req),
  ]);
  req.nonce = nonce;
  req.gasLimit = gasLimit;
  if (tx.maxFeePerGas !== undefined && tx.maxPriorityFeePerGas !== undefined) {
    req.maxFeePerGas = BigInt(tx.maxFeePerGas);
    req.maxPriorityFeePerGas = BigInt(tx.maxPriorityFeePerGas);
    req.type = 2;
  } else if (
    feeData.maxFeePerGas !== null &&
    feeData.maxPriorityFeePerGas !== null
  ) {
    req.maxFeePerGas = feeData.maxFeePerGas;
    req.maxPriorityFeePerGas = feeData.maxPriorityFeePerGas;
    req.type = 2;
  } else if (tx.gasPrice !== undefined) {
    req.gasPrice = BigInt(tx.gasPrice);
    req.type = 0;
  } else if (feeData.gasPrice !== null) {
    req.gasPrice = feeData.gasPrice;
    req.type = 0;
  }
  return req;
}

/** Read-only provider pointed at a plain RPC URL (config global RPC). */
export function rpcProvider(url: string): JsonRpcProvider {
  return new JsonRpcProvider(url);
}
