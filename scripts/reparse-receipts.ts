// Re-runs the receipt-text parser over every stored receipt and rewrites its
// items / parser_ok, without re-fetching from the API. The server does this by
// itself after an update that raised PARSER_VERSION; run this while improving
// src/receipt-text.ts or src/k-group/receipt-text.ts to see the result at once.
//
// Usage: bun run reparse

import { K_GROUP_CHAIN } from "../src/chain.ts";
import { parseStoredKReceipt } from "../src/k-group/receipt-text.ts";
import { logger } from "../src/logger.ts";
import { parseReceiptText } from "../src/receipt-text.ts";
import { closeDb, getStats, reparseStored } from "../src/store/receipts-db.ts";

const say = (msg: string) => process.stdout.write(`${msg}\n`);

logger.info("Re-parsing stored receipts");
const result = reparseStored(parseReceiptText);
const kGroup = reparseStored(parseStoredKReceipt, K_GROUP_CHAIN);
const stats = getStats();

say(`Re-parsed: ${result.reparsed + kGroup.reparsed}`);
say(`Parser OK: ${result.parserOk + kGroup.parserOk}`);
say(`Parser mismatches (by receipt total): ${stats.parserMismatchCount}`);
say(`Receipts in DB: ${stats.receiptCount}, items: ${stats.itemCount}`);

closeDb();
process.exit(0);
