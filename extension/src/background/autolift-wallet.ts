/**
 * Built-in AutoLift Cell wallet (T-8.9): a wallitify-internal wallet (registered
 * in-process — extension pages can't host the stub) whose account is an autolift
 * `Cell` smart account via @mythdao/wallet-adapters' cellAdapter.
 *
 * - Key custody: an SLH-DSA-SHA2-128s seed in chrome.storage.local (OQ-8: v1 is
 *   extension-local; hardware custody is deferred).
 * - Counterfactual address: CREATE2(Store, keccak256(pubkey), CellProxy initCode) —
 *   deploys on first userOp via Store.newCellProxy.
 * - Signing: raw digest signatures (the Cell's SLH-DSA validation), per the
 *   wallitify mintSignature scheme "slh-dsa-sha2-128s".
 */

import { type WalletRequest } from "@mythdao/wallet-protocol";
import { cellAdapter, predictCellAddress } from "@mythdao/wallet-adapters/erc4337";
import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";
import { JsonRpcProvider, Wallet, keccak256, toUtf8Bytes } from "ethers";
import { CELL_PROXY_CREATION_CODE } from "./autolift-artifacts.js";
import { setAutoliftPubkey } from "./autolift-wallet-lite.js";

const SEED_KEY = "autolift.slhdsa.seed";

export interface AutoliftWalletOptions {
  storeAddress: string;
  chainId: number;
  rpcUrl: string;
  bundlerUrl?: string;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++)
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "0x";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

async function getOrCreateSeed(): Promise<Uint8Array> {
  const stored = await chrome.storage.local.get(SEED_KEY);
  const existing = stored[SEED_KEY] as string | undefined;
  if (existing) return hexToBytes(existing);
  const seed = crypto.getRandomValues(new Uint8Array(48));
  await chrome.storage.local.set({ [SEED_KEY]: bytesToHex(seed) });
  return seed;
}

export interface AutoliftWallet {
  name: string;
  accounts: string[];
  handler: (req: WalletRequest) => Promise<unknown>;
}

/**
 * Build the built-in AutoLift wallet. Returns null when the wallet isn't
 * configured (no Store address in settings).
 */
export async function createAutoliftWallet(
  opts: AutoliftWalletOptions,
): Promise<AutoliftWallet | null> {
  if (!opts.storeAddress) return null;
  const seed = await getOrCreateSeed();
  const { publicKey } = slh_dsa_sha2_128s.keygen(seed);
  const pubkey = bytesToHex(publicKey);
  setAutoliftPubkey(pubkey);
  const address = predictCellAddress(opts.storeAddress, pubkey, CELL_PROXY_CREATION_CODE);
  const provider = new JsonRpcProvider(opts.rpcUrl, opts.chainId);

  const sign = (digest: string): string =>
    bytesToHex(slh_dsa_sha2_128s.sign(hexToBytes(digest), slh_dsa_sha2_128s.keygen(seed).secretKey));

  // The owner handler speaks the adapters' owner protocol: the wallet account is the
  // (counterfactual) Cell; digests are signed raw with the SLH-DSA key.
  const owner = async (req: WalletRequest): Promise<unknown> => {
    if (req.kind === "getAccounts") return [address];
    if (req.kind === "custom" && req.method === "eth_signDigest") {
      const params = req.params as [string, string];
      return sign(params[1]);
    }
    if (req.kind === "signMessage") {
      // EIP-191 personal_sign over the message, then SLH-DSA — mirrors the PQ lane of
      // the T-6.4 fixture (the Cell verifies raw digests; the prefix happens here).
      const msgBytes = toUtf8Bytes(req.message);
      const digest = keccak256(
        new Uint8Array([
          ...toUtf8Bytes(`\x19Ethereum Signed Message:\n${msgBytes.length}`),
          ...msgBytes,
        ]),
      );
      return sign(digest);
    }
    if (req.kind === "mintSignature") return sign(req.digest);
    throw new Error(`autolift wallet owner: unsupported request ${req.kind}`);
  };

  const handler = cellAdapter({
    owner,
    account: { pubkey, address, storeAddress: opts.storeAddress },
    chainId: opts.chainId,
    rpc: provider,
    ...(opts.bundlerUrl ? { bundler: { url: opts.bundlerUrl } } : {}),
  });

  return { name: "AutoLift Cell", accounts: [address], handler };
}
