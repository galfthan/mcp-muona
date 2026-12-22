// The S-ryhmä account a stored row, token or setting belongs to;
// accounts.ts has the configured ones. Neutral on purpose: never an email or a
// name.
export const MAIN_ACCOUNT = "main";

// The main account keeps the plain key, which existing databases already use.
export function accountSettingKey(key: string, account: string): string {
	return account === MAIN_ACCOUNT ? key : `${key}.${account}`;
}
