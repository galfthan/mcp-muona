// `lidl_login` is in the text of every error that only a new login helps with,
// as s_etukortti_login is in the S-group's: a dashboard recognises them by it.
export const LIDL_LOGIN_MARK = "lidl_login";

const LOGIN_HINT =
	`(${LIDL_LOGIN_MARK}) The human must log in to www.lidl.fi and hand that login to Muona again; ` +
	"then retry. Never ask for their Lidl password.";

export class LidlError extends Error {
	override name = "LidlError";
}

// no_login: this account never had one. expired: it had one that Lidl no longer
// accepts. not_accepted: the login being handed over does not work.
export type LidlLoginReason = "no_login" | "expired" | "not_accepted";

export class LidlLoginError extends LidlError {
	override name = "LidlLoginError";
	readonly reason: LidlLoginReason;

	constructor(reason: LidlLoginReason, detail: string) {
		super(`${detail} ${LOGIN_HINT}`);
		this.reason = reason;
	}
}

// Lidl answered 403 or 429: asking again soon would only make it worse.
export class LidlRefusedError extends LidlError {
	override name = "LidlRefusedError";
}

// No answer, or a 5xx. Whether a write took effect is then unknown.
export class LidlNoAnswerError extends LidlError {
	override name = "LidlNoAnswerError";
}
