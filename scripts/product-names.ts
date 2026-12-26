// The products' readable names for a program that decides them, such as one that asks
// a language model. Muona itself asks nobody. Results go to stdout, the log to stderr.
//
// Usage: bun run names <command>
//   list         the often bought products without a name, as JSON, most bought first
//   set          reads {"products": [{"name", "fi", "sv", "ean", "storeName"}]} from stdin and
//                stores them as a model's; ean and storeName are null when the product is not
//                certain. What a person has chosen stays.
//   sample [n]   n (100) of a model's decisions at random, one a line, to read through

import * as z from "zod/v4";
import { helsinkiTodayDate } from "../src/date-range.ts";
import { unknownNames } from "../src/store/product-names.ts";
import {
	listUnnamedProducts,
	sampleModelNames,
	saveReadableNames,
} from "../src/store/readable-names.ts";
import { closeDb } from "../src/store/receipts-db.ts";

const InputSchema = z.object({
	products: z.array(
		z
			.object({
				name: z.string().min(1),
				fi: z.string().trim().min(1),
				sv: z.string().trim().min(1),
				ean: z.string().nullable(),
				storeName: z.string().nullable(),
			})
			.refine(({ ean, storeName }) => (ean === null) === (storeName === null)),
	),
});

// A name can have gone since it was listed, when the receipts were parsed again.
async function set() {
	const { products } = InputSchema.parse(JSON.parse(await Bun.stdin.text()));
	const notFound = unknownNames(products.map(({ name }) => name));
	const found = products.filter(({ name }) => !notFound.includes(name));
	const keptUserChoices = saveReadableNames(found, "model");
	return { saved: found.length - keptUserChoices.length, keptUserChoices, notFound };
}

function sample(count: string | undefined): string {
	return sampleModelNames(z.coerce.number().int().min(1).default(100).parse(count))
		.map(
			({ name, fi, sv, storeName }) =>
				`${name} = ${fi} / ${sv}${storeName ? ` -> ${storeName}` : ""}`,
		)
		.join("\n");
}

const [command, argument] = process.argv.slice(2);

async function result(): Promise<string> {
	switch (command) {
		case "list":
			return JSON.stringify({ unnamed: listUnnamedProducts(helsinkiTodayDate()) });
		case "set":
			return JSON.stringify(await set());
		case "sample":
			return sample(argument);
		default:
			throw new Error("Usage: bun run names list | set | sample [n]");
	}
}

try {
	// Waits until a pipe has taken it all.
	await Bun.write(Bun.stdout, `${await result()}\n`);
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
} finally {
	closeDb();
}
