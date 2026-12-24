// Re-runs the receipt-text parser over every stored receipt and rewrites its
// items / parser_ok, without re-fetching from the API. The server does this by
// itself after an update that raised PARSER_VERSION; run this while improving
// src/receipt-text.ts or src/k-group/receipt-text.ts to see the result at once.
//
// Usage: bun run reparse

import { logger } from "../src/logger.ts";
import { closeDb, getStats, reparseStored } from "../src/store/receipts-db.ts";
import { STORED_PARSERS } from "../src/store/reparse.ts";

const say = (msg: string) => process.stdout.write(`${msg}\n`);

logger.info("Re-parsing stored receipts");
const results = STORED_PARSERS.map(({ parse, chain }) => reparseStored(parse, chain));
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const stats = getStats();

say(`Re-parsed: ${sum(results.map((r) => r.reparsed))}`);
say(`Parser OK: ${sum(results.map((r) => r.parserOk))}`);
say(`Parser mismatches (by receipt total): ${stats.parserMismatchCount}`);
say(`Receipts in DB: ${stats.receiptCount}, items: ${stats.itemCount}`);

closeDb();
process.exit(0);
