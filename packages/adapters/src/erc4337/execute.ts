/**
 * Default callData encoding for smart accounts: the minimal
 * `execute(address to, uint256 value, bytes data)` entrypoint (selector
 * 0xb61d27f6), implemented by SimpleAccount, Safe 4337 modules, and most
 * ERC-7579 accounts' simple-execution path.
 */
import { AbiCoder, getBigInt, type BigNumberish } from "ethers";

export const EXECUTE_SELECTOR = "0xb61d27f6";

const coder = AbiCoder.defaultAbiCoder();

/** Encode `execute(to, value, data)` for a single call. */
export function encodeExecuteCall(
  to: string,
  value: BigNumberish,
  data: string,
): string {
  return (
    EXECUTE_SELECTOR +
    coder
      .encode(["address", "uint256", "bytes"], [to, getBigInt(value), data])
      .slice(2)
  );
}

/** Selector for EntryPoint v0.8 `getNonce(address,uint192)`. */
export const GET_NONCE_SELECTOR = "0x35567e1a";

/** Encode a `getNonce(sender, key)` eth_call to the EntryPoint. */
export function encodeGetNonce(sender: string, key: bigint = 0n): string {
  return (
    GET_NONCE_SELECTOR +
    coder.encode(["address", "uint192"], [sender, key]).slice(2)
  );
}
