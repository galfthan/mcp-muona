// Just enough HTML for Lidl's printed receipts: tags, attributes, entities.

const NAMED: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	auml: "ä",
	Auml: "Ä",
	ouml: "ö",
	Ouml: "Ö",
	aring: "å",
	Aring: "Å",
	uuml: "ü",
	Uuml: "Ü",
	szlig: "ß",
	eacute: "é",
	Eacute: "É",
	egrave: "è",
	Egrave: "È",
	ecirc: "ê",
	aacute: "á",
	agrave: "à",
	acirc: "â",
	ccedil: "ç",
	Ccedil: "Ç",
	ntilde: "ñ",
	oacute: "ó",
	ocirc: "ô",
	iacute: "í",
	uacute: "ú",
	oslash: "ø",
	aelig: "æ",
	scaron: "š",
	Scaron: "Š",
	zcaron: "ž",
	Zcaron: "Ž",
	euro: "€",
	pound: "£",
	sect: "§",
	deg: "°",
	middot: "·",
	bull: "•",
	times: "×",
	minus: "−",
	ndash: "–",
	mdash: "—",
	hellip: "…",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	laquo: "«",
	raquo: "»",
	frac12: "½",
	frac14: "¼",
	reg: "®",
	copy: "©",
	trade: "™",
	shy: "",
};

function fromCodePoint(code: number, whole: string): string {
	if (code === 160) return " ";
	return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
}

// An entity not known here stays as it is printed.
export function decodeEntities(text: string): string {
	return text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z][a-z0-9]{1,9}));/gi, (...match) => {
		const [whole, hex, decimal, name] = match.map(String);
		if (match[1] !== undefined) return fromCodePoint(Number.parseInt(hex ?? "", 16), whole ?? "");
		if (match[2] !== undefined) return fromCodePoint(Number(decimal), whole ?? "");
		return NAMED[name ?? ""] ?? whole ?? "";
	});
}

export type HtmlToken =
	| { type: "text"; text: string }
	| { type: "open"; tag: string; attributes: Map<string, string> }
	| { type: "close"; tag: string };

const INVISIBLE = /<!--[\s\S]*?-->|<(head|style|script)\b[\s\S]*?<\/\1\s*>/gi;
// A quoted attribute value may hold a ">".
const TAG = /<(\/?)([a-z][a-z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
const ATTRIBUTE = /([^\s=/"'>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

function attributesOf(raw: string): Map<string, string> {
	return new Map(
		[...raw.matchAll(ATTRIBUTE)].map((m) => [
			(m[1] ?? "").toLowerCase(),
			decodeEntities(m[2] ?? m[3] ?? m[4] ?? ""),
		]),
	);
}

export function tokenize(html: string): HtmlToken[] {
	const visible = html.replace(INVISIBLE, "");
	const tokens: HtmlToken[] = [];
	let end = 0;
	const text = (raw: string) => {
		if (raw !== "") tokens.push({ type: "text", text: decodeEntities(raw) });
	};
	for (const match of visible.matchAll(TAG)) {
		text(visible.slice(end, match.index));
		end = match.index + match[0].length;
		const tag = (match[2] ?? "").toLowerCase();
		if (match[1] === "/") tokens.push({ type: "close", tag });
		else tokens.push({ type: "open", tag, attributes: attributesOf(match[3] ?? "") });
	}
	text(visible.slice(end));
	return tokens;
}

const BLOCK_END = new Set(["p", "div", "tr", "li", "h1", "h2", "h3"]);

// The text as printed. Lidl's receipts are preformatted, so spaces and line
// breaks in the markup count.
export function plainText(tokens: HtmlToken[]): string {
	const raw = tokens
		.map((token) => {
			if (token.type === "text") return token.text;
			if (token.type === "open") return token.tag === "br" ? "\n" : "";
			return BLOCK_END.has(token.tag) ? "\n" : "";
		})
		.join("");
	return raw
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.replace(/^\n+|\n+$/g, "");
}
