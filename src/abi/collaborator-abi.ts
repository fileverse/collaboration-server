export const COLLABORATOR_FACTORY_ABI = [
  {
    inputs: [{ internalType: "address", name: "portal", type: "address" }],
    name: "proxyOf",
    outputs: [{ internalType: "address", name: "", type: "address" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

export const COLLABORATOR_ABI = [
  {
    inputs: [{ internalType: "string", name: "did", type: "string" }],
    name: "resolveDid",
    outputs: [
      { internalType: "address", name: "member", type: "address" },
      { internalType: "address", name: "agent", type: "address" },
      { internalType: "bool", name: "active", type: "bool" },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      { internalType: "uint256", name: "fileId", type: "uint256" },
      { internalType: "string", name: "did", type: "string" },
    ],
    name: "canAdmin",
    outputs: [{ internalType: "bool", name: "", type: "bool" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

export const PORTAL_OWNER_ABI = [
  {
    inputs: [],
    name: "owner",
    outputs: [{ internalType: "address", name: "", type: "address" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [{ internalType: "address", name: "", type: "address" }],
    name: "collaboratorKeys",
    outputs: [{ internalType: "string", name: "", type: "string" }],
    stateMutability: "view",
    type: "function",
  },
] as const;
