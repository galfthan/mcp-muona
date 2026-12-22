import pino, { type Logger } from "pino";
import { MAIN_ACCOUNT } from "./account.ts";

export type { Logger };

export const logger = pino({ level: process.env.LOG_LEVEL ?? "info" }, process.stderr);

// Lines about an extra account say which; the main account's look as always.
export function accountLogger(account: string): Logger {
	return account === MAIN_ACCOUNT ? logger : logger.child({ account });
}
