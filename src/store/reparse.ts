import { K_GROUP_CHAIN, LIDL_CHAIN, type ReceiptChain, S_GROUP_CHAIN } from "../chain.ts";
import { K_PARSER_VERSION, parseStoredKReceipt } from "../k-group/receipt-text.ts";
import { correctStoredLidlReceipt, LIDL_PARSER_VERSION } from "../lidl/receipt-html.ts";
import { logger } from "../logger.ts";
import {
	PARSER_VERSION,
	type ParsedReceipt,
	parseReceiptText,
	type ReceiptItem,
} from "../receipt-text.ts";
import { reparseStored } from "./receipts-db.ts";
import { getSetting, setSetting } from "./settings.ts";

type StoredParser = {
	chain: ReceiptChain;
	settingKey: string;
	version: number;
	parse: (rawText: string, stored: ReceiptItem[]) => ParsedReceipt;
};

export const STORED_PARSERS: StoredParser[] = [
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
	{
		chain: LIDL_CHAIN,
		settingKey: "receipts.parserVersion.lidl",
		version: LIDL_PARSER_VERSION,
		parse: correctStoredLidlReceipt,
	},
];

// Parses the stored receipts again when the parser is not the one that parsed
// them. Only derived columns change, from what is stored, so running it twice
// or after a downgrade does no harm; the version is written last, so an
// interrupted run starts over. Returns whether any ran.
export function reparseAfterUpdate(): boolean {
	return STORED_PARSERS.map(reparseChain).includes(true);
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
