import { decodeFunctionData, getAddress, parseAbi, size, slice, type Hex } from "viem";

const SAFE_ABI = parseAbi([
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)",
]);
const MULTISEND_ABI = parseAbi(["function multiSend(bytes transactions)"]);
// approve(address,uint256) is also ERC-721's approve(to, tokenId). The handler
// tells them apart for free: allowance() reverts on an NFT.
const ERC20_ABI = parseAbi([
  "function approve(address spender, uint256 value)",
  "function increaseAllowance(address spender, uint256 addedValue)",
  "function decreaseAllowance(address spender, uint256 subtractedValue)",
]);

const EXEC_TRANSACTION = "0x6a761202";
const MULTI_SEND = "0x8d80ff0a";
const APPROVAL_SELECTORS = new Set(["0x095ea7b3", "0x39509351", "0xa457c2d7"]);

export type ApprovalCall = {
  token: string;
  spender: string;
  method: string;
  value: bigint;
};

type InnerCall = { to: string; data: Hex };

/** MultiSend packs calls as: operation(1) to(20) value(32) dataLength(32) data. */
function unpackMultiSend(packed: Hex): InnerCall[] {
  const calls: InnerCall[] = [];
  const total = size(packed);
  let offset = 0;
  while (offset + 85 <= total) {
    const to = getAddress(slice(packed, offset + 1, offset + 21));
    const length = Number(BigInt(slice(packed, offset + 53, offset + 85)));
    const end = offset + 85 + length;
    if (end > total) break;
    calls.push({ to, data: length === 0 ? "0x" : slice(packed, offset + 85, end) });
    offset = end;
  }
  return calls;
}

/**
 * The ERC-20 approval calls a transaction sent to a Safe asks it to make:
 * execTransaction straight to a token, or to MultiSend with approvals inside.
 * Calldata states intent, not outcome, so the caller confirms with an eth_call.
 * Anything it can't decode (module calls, 4337 entry points) returns [] and
 * is left to the Approval event.
 */
export function decodeApprovalCalls(input: Hex): ApprovalCall[] {
  if (!input.startsWith(EXEC_TRANSACTION)) return [];
  try {
    const [to, , data] = decodeFunctionData({ abi: SAFE_ABI, data: input }).args;
    const inner: InnerCall[] = data.startsWith(MULTI_SEND)
      ? unpackMultiSend(decodeFunctionData({ abi: MULTISEND_ABI, data }).args[0])
      : [{ to, data }];

    const found: ApprovalCall[] = [];
    for (const call of inner) {
      if (!APPROVAL_SELECTORS.has(call.data.slice(0, 10))) continue;
      try {
        const { functionName, args } = decodeFunctionData({ abi: ERC20_ABI, data: call.data });
        found.push({ token: getAddress(call.to), spender: args[0], method: functionName, value: args[1] });
      } catch {
        // Selector matched but the arguments didn't decode: not an approval.
      }
    }
    return found;
  } catch {
    return [];
  }
}
