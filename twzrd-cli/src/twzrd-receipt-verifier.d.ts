// The package ships no types. Only what this tool calls, read from 1.4.6.
declare module "twzrd-receipt-verifier" {
  interface Result { valid?: boolean; errors: string[]; leaf_version?: string; unauthenticated_fields?: string[]; wallet?: string }
  const verifier: {
    CURRENT_RECEIPT_PUBKEY: string;
    DEFAULT_CNFT_PUBKEY: string;
    KNOWN_RECEIPT_DOMAINS: Set<string>;
    verify(receipt: unknown, trustedPubkey: string): Result;
    verifyCnft(receipt: unknown, trustedPubkey: string, wallet: string | undefined): Result;
    boundFieldNames(preimage: unknown, isV6: boolean): string[];
    isCnftReceipt(receipt: unknown): boolean;
    resolveWallet(from: { receipt: unknown; receiptPath: string }): { wallet?: string };
  };
  export default verifier;
}
