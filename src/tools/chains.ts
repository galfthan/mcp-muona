import * as z from "zod/v4";
import { RECEIPT_CHAINS } from "../chain.ts";

// The `chain` parameter, spread into a tool's input schema.
export const chainInput = (what: string) => ({
	chain: z.enum(RECEIPT_CHAINS).optional().describe(what),
});

export const ONLY_THIS_CHAIN =
	"Only this chain's: s-ryhma (Prisma, S-market, ...) or lidl (default: both).";
