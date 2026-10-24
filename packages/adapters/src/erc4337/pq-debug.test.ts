import { describe, it } from "vitest";
import { AbiCoder } from "ethers";

describe("debug3", () => {
  it("string tuple types", () => {
    const coder = AbiCoder.defaultAbiCoder();
    const exec = coder.encode(["(address,uint256,bytes)[]"], [[[ "0x2222222222222222222222222222222222222222", 16n, "0xbeef" ]]]);
    console.log("string-types ok, len", exec.length);
  });
});
