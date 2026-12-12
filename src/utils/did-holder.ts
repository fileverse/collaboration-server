import { zeroAddress, type Hex } from "viem";

export interface DidHolder {
  member: Hex;
  agent: Hex;
  active: boolean;
}

/** True when the DID is active and the address is its agent, or its member when it has no agent. */
export const holdsActiveDid = (holder: DidHolder, address: string): boolean =>
  holder.active &&
  address.toLowerCase() === (holder.agent === zeroAddress ? holder.member : holder.agent).toLowerCase();
