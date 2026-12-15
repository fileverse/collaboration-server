// An opaque link id, by exact shape: addresses, hashes and on-chain ids can also start with 0x.
export const LINK_ID_RE = /^0x[1-9A-HJ-NP-Za-km-z]{18}$/;

export const isLinkId = (id: string): boolean => LINK_ID_RE.test(id);
