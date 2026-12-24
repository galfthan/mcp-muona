// The products' categories for a program that decides them, such as one that asks
// a language model. Muona itself asks nobody. Results go to stdout, the log to stderr.
//
// Usage: bun run categories <command>
//   categories   the categories there are, as JSON; opens no database
//   list         the same, and the product names nobody has been asked about, most bought first
//   set          reads {"products": [{"name", "category"}]} from stdin and stores them as a
//                model's; "unknown" means that it could not tell, so list leaves the name out.
//                A category that a person has chosen stays.
//   sample [n]   n (100) of a model's decisions at random, one a line, to read through

import * as z from "zod/v4";
import {
	CATEGORIES,
	CATEGORY_IDS,
	sampleModelCategories,
	UNKNOWN_CATEGORY,
} from "../src/store/categories.ts";
import { categorise, listProductNames, unknownNames } from "../src/store/product-names.ts";
import { closeDb } from "../src/store/receipts-db.ts";

const InputSchema = z.object({
	products: z.array(
		z.object({ name: z.string().min(1), category: z.enum([...CATEGORY_IDS, UNKNOWN_CATEGORY]) }),
	),
});

function list() {
	const names = listProductNames();
	const uncategorised = names.flatMap(({ name, asked }) => (asked ? [] : [name]));
	return { categories: CATEGORIES, products: names.length, uncategorised };
}

// A name can have gone since it was listed, when the receipts were parsed again.
async function set() {
	const { products } = InputSchema.parse(JSON.parse(await Bun.stdin.text()));
	const notFound = unknownNames(products.map(({ name }) => name));
	const found = products.filter(({ name }) => !notFound.includes(name));
	return { ...categorise(found, "model"), notFound };
}

function sample(count: string | undefined): string {
	const rows = sampleModelCategories(z.coerce.number().int().min(1).default(100).parse(count));
	return rows.map(({ name, category }) => `${category.padEnd(20)}${name}`).join("\n");
}

const [command, argument] = process.argv.slice(2);

async function result(): Promise<string> {
	switch (command) {
		case "categories":
			return JSON.stringify({ categories: CATEGORIES });
		case "list":
			return JSON.stringify(list());
		case "set":
			return JSON.stringify(await set());
		case "sample":
			return sample(argument);
		default:
			throw new Error("Usage: bun run categories categories | list | set | sample [n]");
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
