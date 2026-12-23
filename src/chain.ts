// The shop a stored purchase is from. Not the web stores of the product search
// (types.ts).

export const S_GROUP_CHAIN = "s-ryhma";
export const LIDL_CHAIN = "lidl";
export const K_GROUP_CHAIN = "k-ryhma";
export const RECEIPT_CHAINS = [S_GROUP_CHAIN, LIDL_CHAIN, K_GROUP_CHAIN] as const;
export type ReceiptChain = (typeof RECEIPT_CHAINS)[number];
