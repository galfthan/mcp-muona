import { execFile } from "node:child_process";

const TIMEOUT_MS = 20_000;
const MAX_TEXT_BYTES = 1024 * 1024;

export type PdfToText = (path: string) => Promise<string>;

export class PdftotextMissingError extends Error {
	override name = "PdftotextMissingError";

	constructor() {
		super(
			"Muona needs the program pdftotext to read K-ryhmä's receipts. Install it where Muona " +
				"runs (package poppler-utils).",
		);
	}
}

// Without a shell, so a file's name is never read as anything else.
export const pdfToText: PdfToText = (path) =>
	new Promise((resolve, reject) => {
		execFile(
			"pdftotext",
			["-layout", "-enc", "UTF-8", path, "-"],
			{ timeout: TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: MAX_TEXT_BYTES, encoding: "utf8" },
			(error, stdout) => {
				if (error === null) resolve(stdout);
				else if (error.code === "ENOENT") reject(new PdftotextMissingError());
				else reject(new Error("pdftotext could not read it"));
			},
		);
	});
