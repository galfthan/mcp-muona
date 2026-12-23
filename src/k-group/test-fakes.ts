// Receipt text as pdftotext gives it, all of it invented.

const line = (name: string, amount: string) => `${name.padEnd(38)}${amount}`;

export const ARTICLES = [
	"TASAERÄ 2 KPL/3,90 EUR",
	line("  Testi rypäle tumma 500g", "3,99"),
	line("  Testi rypäle 500g vihreä", "3,99"),
	line("KAMPANJA-ETU", "4,08-"),
	line("Testi lanttusose 1kg Suomi", "5,95"),
	line("Testi kirsikkatomaatti 250g", "5,98"),
	"      2 KPL       2,99 €/KPL",
	line("Testi lohi tapaan", "20,02"),
	"  0,334 KG       59,95 €/KG",
	line("Testi olut 2,8% 0,5l", "2,20"),
	line("Tölkkipantti 0,15", "0,15"),
	"      1 KPL       0,15 €/KPL",
];

export type FakeKReceipt = {
	articles?: string[];
	sums?: string[];
	customer?: string[];
	number?: string;
	date?: string;
	businessLine?: string;
};

export const SUMS = [
	line("YHTEENSÄ", "38,20"),
	line("OMA PLUSSA-ETU ALENNUS%", "3,42-"),
	"                                  ----------",
	line("YHTEENSÄ", "34,78"),
];

const CUSTOMER = [
	"KANTA-ASIAKAS",
	"  KORTTI: 1234",
	line("  PLUSSA-EDUT YHTEENSÄ", "3,42"),
	line("  PLUSSAA KERRYTTÄVÄT OSTOT", "34,78"),
	"",
];

export const priced = line;

export function kReceiptText(receipt: FakeKReceipt = {}): string {
	const { articles = ARTICLES, sums = SUMS, customer = CUSTOMER } = receipt;
	const { number = "M012345/6789", date = "23.12.2026" } = receipt;
	const header = [
		"           *K-Supermarket Testilä*",
		"   Testitie 7-9 00100 Testilä",
		"          Puh./Tel. 09-1234567",
		`           ${receipt.businessLine ?? "Y-tunnus: 1234567-8"}`,
		"",
		`K003     ${number}    18.05    ${date}`,
		"",
	];
	return [
		...header,
		...articles,
		"                                  ----------",
		...sums,
		"",
		...customer,
		"KORTTRANSAKTION",
		"  Kortti: **** **** **** 9876",
		"  Varmennus: 555444",
		"",
		"ALV       VEROTON      VERO    VEROLLINEN",
		"13,50%      30,64      4,14         34,78",
		"YHTEENSÄ    30,64      4,14         34,78",
		"Avoinna 7-22",
		`\f${header[0]}`,
		"              TAKUUKUITTI",
		header.at(-2) ?? "",
		line("Testi vatkain", "29,90"),
		"  EAN 0000000000000",
		"  OSTOPÄIVÄ 23.12.2026",
		"\f",
	].join("\n");
}
