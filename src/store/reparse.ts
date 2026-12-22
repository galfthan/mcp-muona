import { logger } from "../logger.ts";
import { PARSER_VERSION, parseReceiptText } from "../receipt-text.ts";
import { reparseStored } from "./receipts-db.ts";
import { getSetting, setSetting } from "./settings.ts";

const PARSER_VERSION_SETTING_KEY = "receipts.parserVersion";

// Parses the stored receipts again when the parser is not the one that parsed
// them. Only derived columns change, from the stored text, so running it twice
// or after a downgrade does no harm; the version is written last, so an
// interrupted run starts over. Returns whether it ran.
export function reparseAfterUpdate(): boolean {
	const current = String(PARSER_VERSION);
	if (getSetting(PARSER_VERSION_SETTING_KEY) === current) return false;
	const { reparsed, parserOk } = reparseStored(parseReceiptText);
	setSetting(PARSER_VERSION_SETTING_KEY, current);
	logger.info(
		{ parserVersion: PARSER_VERSION, reparsed, parserOk },
		"Stored receipts parsed again",
	);
	return true;
}
