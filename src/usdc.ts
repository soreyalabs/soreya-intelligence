/**
 * Circle's own USDC on X Layer, from Circle's contract list and read on-chain (symbol USDC, 6 decimals).
 * The bridged USDC.e also found there is a different token.
 */
export const usdcOn = (chainId: number) => ({ 196: "0xB6CEceAB302E2E4948951eE7843FC24E92933061", 1952: "0xDec90b78111Ba2fc6FC6d84d8B9ec159A2d4b9B3" } as Record<number, `0x${string}`>)[chainId];
