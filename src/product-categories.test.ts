import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { categorise } from "./store/product-names.ts";
import { closeDb, saveReceiptDetail, upsertReceiptSummary } from "./store/receipts-db.ts";

// scripts/product-categories.ts as a program of the user's calls it.

const script = join(import.meta.dirname, "..", "scripts", "product-categories.ts");
let path: string;

beforeEach(() => {
	path = join(tmpdir(), `muona-categories-script-test-${randomUUID()}.sqlite`);
	process.env.MUONA_DB_PATH = path;
});

afterEach(() => {
	closeDb();
	for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
	delete process.env.MUONA_DB_PATH;
});

function storeProducts(...names: string[]): void {
	upsertReceiptSummary({
		receiptId: "1_1",
		placeOfBusinessCode: "1",
		placeOfBusinessName: "Testikauppa",
		transactionStart: "2026-08-03T10:00:00+03:00",
		totalAmount: names.length,
	});
	const items = names.map((name) => ({ name, total: 1, notes: [] }));
	saveReceiptDetail("1_1", "teksti", {
		items,
		total: names.length,
		storeHeader: null,
		unparsedLines: [],
	});
}

async function runScript(args: string[], input?: unknown) {
	const child = Bun.spawn(["bun", script, ...args], {
		env: { ...process.env, MUONA_DB_PATH: path },
		stdin: new Blob([JSON.stringify(input ?? null)]),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code: await child.exited, out, err };
}

const listed = async () => JSON.parse((await runScript(["list"])).out);

test("categories lists them without opening a database", async () => {
	const { out, code } = await runScript(["categories"]);
	expect(code).toBe(0);
	expect(JSON.parse(out).categories).toContainEqual(
		expect.objectContaining({ id: "bread", food: true, holds: expect.any(String) }),
	);
	expect(existsSync(path)).toBe(false);
});

test("what is set leaves the list, also when it could not be told; a user's choice stays", async () => {
	storeProducts("LEIPÄ", "MAITO", "OUTO", "UUSI");
	categorise([{ name: "MAITO", category: "drinks" }], "user");
	expect(await listed()).toMatchObject({ products: 4, uncategorised: ["LEIPÄ", "OUTO", "UUSI"] });

	const { out } = await runScript(["set"], {
		products: [
			{ name: "LEIPÄ", category: "bread" },
			{ name: "MAITO", category: "dairy_eggs" },
			{ name: "OUTO", category: "unknown" },
			{ name: "POISTUNUT", category: "bread" },
		],
	});
	expect(JSON.parse(out)).toEqual({
		saved: 2,
		keptUserChoices: ["MAITO"],
		notFound: ["POISTUNUT"],
	});
	expect(await listed()).toMatchObject({ uncategorised: ["UUSI"] });

	const { out: sample } = await runScript(["sample", "10"]);
	expect(sample.trim().split("\n").sort()).toEqual([
		"bread               LEIPÄ",
		"unknown             OUTO",
	]);
});

test("a category not listed fails and stores nothing", async () => {
	storeProducts("LEIPÄ", "MAITO");
	const { code, err } = await runScript(["set"], {
		products: [
			{ name: "LEIPÄ", category: "bread" },
			{ name: "MAITO", category: "milk" },
		],
	});
	expect(code).toBe(1);
	expect(err).toContain("category");
	expect(await listed()).toMatchObject({ uncategorised: ["LEIPÄ", "MAITO"] });
});

test("a long list comes whole through a pipe", async () => {
	const names = Array.from({ length: 5000 }, (_, n) => `TESTITUOTE NUMERO ${n} PITKÄLLÄ NIMELLÄ`);
	storeProducts(...names);
	expect((await listed()).uncategorised).toHaveLength(5000);
});

test("a product whose stored category is no longer on the list is uncategorised again", async () => {
	storeProducts("LEIPÄ");
	categorise([{ name: "LEIPÄ", category: "bread" }], "model");
	const db = new Database(path);
	db.exec("UPDATE product_categories SET category = 'retired'");
	db.close();
	expect(await listed()).toMatchObject({ uncategorised: ["LEIPÄ"] });
});
