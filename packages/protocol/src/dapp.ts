import { z } from "zod";
import { AddressSchema } from "./wallet.js";

/**
 * Dapp-side protocol: messages between the in-page injected provider (stub)
 * and the background aggregator, carried over a MessagePort that the stub
 * creates and the content script bridges to the extension.
 */

/** EIP-1193 style request from the dapp, forwarded by the stub. */
export const DappRequestSchema = z.object({
  id: z.string(),
  method: z.string(),
  params: z.unknown().optional(),
});
export type DappRequest = z.infer<typeof DappRequestSchema>;

export const DappResponseSchema = z.object({
  id: z.string(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
      data: z.unknown().optional(),
    })
    .optional(),
});
export type DappResponse = z.infer<typeof DappResponseSchema>;

/** Events pushed from background → dapp provider. */
export const DappEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("accountsChanged"),
    accounts: z.array(AddressSchema),
  }),
  z.object({ type: z.literal("chainChanged"), chainId: z.string() }),
  z.object({
    type: z.literal("connect"),
    info: z.object({ chainId: z.string() }),
  }),
  z.object({
    type: z.literal("disconnect"),
    error: z.object({ code: z.number(), message: z.string() }),
  }),
  z.object({ type: z.literal("message"), message: z.unknown() }),
]);
export type DappEvent = z.infer<typeof DappEventSchema>;

export const DappEventNames = [
  "accountsChanged",
  "chainChanged",
  "connect",
  "disconnect",
  "message",
] as const;
export type DappEventName = (typeof DappEventNames)[number];
