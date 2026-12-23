import { K_GROUP_CHAIN, type ReceiptChain, S_GROUP_CHAIN } from "../chain.ts";
import { K_PARSER_VERSION, parseStoredKReceipt } from "../k-group/receipt-text.ts";
import { logger } from "../logger.ts";
import { PARSER_VERSION, type ParsedReceipt, parseReceiptText } from "../receipt-text.ts";
import { reparseStored } from "./receipts-db.ts";
import { getSetting, setSetting } from "./settings.ts";

type StoredParser = {
	chain: ReceiptChain;
	settingKey: string;
	version: number;
	parse: (rawText: string) => ParsedReceipt;
};

const PARSERS: StoredParser[] = [
	{
		chain: S_GROUP_CHAIN,
		settingKey: "receipts.parserVersion",
		version: PARSER_VERSION,
		parse: parseReceiptText,
	},
	{
		chain: K_GROUP_CHAIN,
		settingKey: "receipts.parserVersion.k-ryhma",
		version: K_PARSER_VERSION,
		parse: parseStoredKReceipt,
	},
];

// Parses the stored receipts again when the parser is not the one that parsed
// them. Only derived columns change, from the stored text, so running it twice
// or after a downgrade does no harm; the version is written last, so an
// interrupted run starts over. Returns whether any ran.
export function reparseAfterUpdate(): boolean {
	return PARSERS.map(reparseChain).includes(true);
}

function reparseChain({ chain, settingKey, version, parse }: StoredParser): boolean {
	const current = String(version);
	if (getSetting(settingKey) === current) return false;
	const { reparsed, parserOk } = reparseStored(parse, chain);
	setSetting(settingKey, current);
	logger.info(
		{ chain, parserVersion: version, reparsed, parserOk },
		"Stored receipts parsed again",
	);
	return true;
}
