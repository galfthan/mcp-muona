// Background scheduler that periodically syncs new receipts without any user
// action, so the local database stays fresh between manual syncs. The accounts
// take turns and keep separate schedules: a pause or failure of one does not
// hold the others back, and neither does one chain's the other's. Each S-group run asks
// only for the days since the covered day (see store/sync-coverage.ts), not a
// fixed window, so routine runs don't re-read weeks from S-Etukortti. Runs on a
// 60-second tick, only actually syncing when enabled, not already running, past
// the configured interval, inside the configured Helsinki-time-of-day window
// (to avoid syncing at odd hours), and not paused waiting for a human login.
//
// The decision logic (window checks, next-run computation, run/skip
// gating) is factored out into pure functions of explicit inputs so it can
// be unit-tested without real timers or a real syncReceipts call.

import * as z from "zod/v4";
import { MAIN_ACCOUNT } from "./account.ts";
import { configuredAccounts } from "./accounts.ts";
import { SessionExpiredError } from "./browser/s-group/errors.ts";
import { sGroupAccount } from "./browser/s-group/index.ts";
import { formatHelsinkiDate, type HelsinkiDate } from "./date-range.ts";
import { importKReceipts, type KImport, kImportProblem, kReceiptsDir } from "./k-group/import.ts";
import { LidlLoginError } from "./lidl/errors.ts";
import { hasLidlLogin } from "./lidl/session.ts";
import { accountLogger, logger } from "./logger.ts";
import {
	getLidlSyncProgress,
	type LidlSyncOptions,
	type LidlSyncSummary,
	syncLidlReceipts,
} from "./store/lidl-sync.ts";
import { getSetting, setSetting } from "./store/settings.ts";
import { type SyncOptions, type SyncSummary, syncReceipts } from "./store/sync.ts";
import { getSyncCoverage, incrementalSyncRange } from "./store/sync-coverage.ts";

export interface AutoSyncConfig {
	enabled: boolean;
	intervalMinutes: number;
	windowStartHour: number;
	windowEndHour: number;
}

export const DEFAULT_AUTO_SYNC_CONFIG: AutoSyncConfig = {
	enabled: true,
	intervalMinutes: 60,
	windowStartHour: 6,
	windowEndHour: 23,
};

const AutoSyncConfigSchema = z.object({
	enabled: z.boolean(),
	intervalMinutes: z.number(),
	windowStartHour: z.number(),
	windowEndHour: z.number(),
});

const SETTINGS_KEY = "autosync.config";

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

// Clamps into the allowed ranges (15-1440 minutes, 0-23 start hour, 1-24 end
// hour). Does not enforce windowStartHour < windowEndHour — callers that need
// that relationship (the configure_auto_sync tool) validate it up front.
export function clampAutoSyncConfig(
	partial: Partial<AutoSyncConfig>,
	base: AutoSyncConfig = DEFAULT_AUTO_SYNC_CONFIG,
): AutoSyncConfig {
	const merged = { ...base, ...partial };
	return {
		enabled: merged.enabled,
		intervalMinutes: clamp(merged.intervalMinutes, 15, 1440),
		windowStartHour: clamp(merged.windowStartHour, 0, 23),
		windowEndHour: clamp(merged.windowEndHour, 1, 24),
	};
}

export function getAutoSyncConfig(): AutoSyncConfig {
	const raw = getSetting(SETTINGS_KEY);
	if (raw === null) return DEFAULT_AUTO_SYNC_CONFIG;

	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(raw);
	} catch {
		return DEFAULT_AUTO_SYNC_CONFIG;
	}

	const result = AutoSyncConfigSchema.safeParse(parsedJson);
	return result.success ? result.data : DEFAULT_AUTO_SYNC_CONFIG;
}

function persistAutoSyncConfig(config: AutoSyncConfig): void {
	setSetting(SETTINGS_KEY, JSON.stringify(config));
}

function helsinkiDateParts(date: Date): HelsinkiDate {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: "Europe/Helsinki",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(date);
	const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
	return { year: get("year"), month: get("month"), day: get("day") };
}

function helsinkiHour(date: Date): number {
	const parts = new Intl.DateTimeFormat("en-GB", {
		timeZone: "Europe/Helsinki",
		hour: "2-digit",
		hourCycle: "h23",
	}).formatToParts(date);
	const hour = parts.find((p) => p.type === "hour")?.value;
	return hour === undefined ? 0 : Number(hour);
}

export function isWithinHelsinkiWindow(
	config: Pick<AutoSyncConfig, "windowStartHour" | "windowEndHour">,
	now: Date,
): boolean {
	const hour = helsinkiHour(now);
	return hour >= config.windowStartHour && hour < config.windowEndHour;
}

function shiftHelsinkiDate(date: HelsinkiDate, deltaDays: number): HelsinkiDate {
	const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + deltaDays));
	return {
		year: shifted.getUTCFullYear(),
		month: shifted.getUTCMonth() + 1,
		day: shifted.getUTCDate(),
	};
}

// Converts a Helsinki wall-clock date+time into the UTC instant it
// represents, correcting for the Europe/Helsinki UTC offset (which varies
// with DST) by iterating: format a guessed instant back into Helsinki wall
// time and nudge the guess by however far off it is. Converges in at most a
// couple of iterations since the offset only ever takes a couple of values.
function helsinkiWallClockToInstant(wall: HelsinkiDate & { hour: number }): Date {
	let guessMs = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, 0, 0);
	const wantedMs = guessMs;

	for (let i = 0; i < 4; i++) {
		const actualDate = helsinkiDateParts(new Date(guessMs));
		const actualHour = helsinkiHour(new Date(guessMs));
		const actualMs = Date.UTC(
			actualDate.year,
			actualDate.month - 1,
			actualDate.day,
			actualHour,
			0,
			0,
		);
		const diff = wantedMs - actualMs;
		if (diff === 0) break;
		guessMs += diff;
	}

	return new Date(guessMs);
}

// If `baseline` already falls inside the configured window, returns it
// unchanged. Otherwise returns the instant of the next window opening
// (windowStartHour:00 Helsinki time, same day if the window hasn't started
// yet today, otherwise the next day).
export function computeNextRunInWindowAt(baseline: Date, config: AutoSyncConfig): Date {
	if (isWithinHelsinkiWindow(config, baseline)) return baseline;

	const datePart = helsinkiDateParts(baseline);
	const hour = helsinkiHour(baseline);
	const targetDate = hour >= config.windowEndHour ? shiftHelsinkiDate(datePart, 1) : datePart;

	return helsinkiWallClockToInstant({ ...targetDate, hour: config.windowStartHour });
}

export function computeNextEligibleAt(now: Date, intervalMinutes: number): Date {
	return new Date(now.getTime() + intervalMinutes * 60_000);
}

// Pure, parameterized equivalent of date-range.ts's helsinkiToday()+range
// helpers: those always read the real system clock, which auto-sync's tests
// can't fake, so the Helsinki calendar-date computation is repeated here for
// an arbitrary instant. formatHelsinkiDate is reused as-is.
export function last14DayRange(now: Date): { startDate: string; endDate: string } {
	const today = helsinkiDateParts(now);
	const start = shiftHelsinkiDate(today, -13);
	return { startDate: formatHelsinkiDate(start), endDate: formatHelsinkiDate(today) };
}

export type AutoSyncSkipReason =
	"disabled" | "already-running" | "not-yet-eligible" | "outside-window";

export type AutoSyncDecision = { run: true } | { run: false; reason: AutoSyncSkipReason };

export interface AutoSyncDecisionState {
	running: boolean;
	nextEligibleAt: string | null;
}

export function shouldRunNow(
	config: AutoSyncConfig,
	state: AutoSyncDecisionState,
	now: Date,
): AutoSyncDecision {
	if (!config.enabled) return { run: false, reason: "disabled" };
	if (state.running) return { run: false, reason: "already-running" };
	if (state.nextEligibleAt !== null && now.getTime() < new Date(state.nextEligibleAt).getTime()) {
		return { run: false, reason: "not-yet-eligible" };
	}
	if (!isWithinHelsinkiWindow(config, now)) return { run: false, reason: "outside-window" };
	return { run: true };
}

export interface AutoSyncLastRun {
	at: string;
	ok: boolean;
	summariesUpserted?: number;
	detailsFetched?: number;
	detailErrors?: number;
	error?: string;
	sessionExpired?: boolean;
}

export type AutoSyncFn = (options: SyncOptions) => Promise<SyncSummary>;

// Runs one sync attempt from the day before the covered day (the last 14 days
// until anything is covered) and turns the outcome into a lastRun record.
// Never throws: failures (including SessionExpiredError from a missing/expired
// login) are captured as `{ok: false, error}` so the caller can just record
// the result and wait for the next interval.
export async function runAutoSyncAttempt(params: {
	now: Date;
	syncFn: AutoSyncFn;
	account?: string;
}): Promise<AutoSyncLastRun> {
	const { account = MAIN_ACCOUNT } = params;
	const logger = accountLogger(account);
	const today = formatHelsinkiDate(helsinkiDateParts(params.now));
	const { startDate, endDate, basis } = incrementalSyncRange(
		today,
		last14DayRange(params.now).startDate,
		account,
	);
	logger.info({ startDate, endDate, basis }, "Auto-sync attempt");
	try {
		const summary = await params.syncFn({ startDate, endDate, today, account, fetchDelayMs: 400 });
		return {
			at: params.now.toISOString(),
			ok: true,
			summariesUpserted: summary.summariesUpserted,
			detailsFetched: summary.detailsFetched,
			detailErrors: summary.errors.length,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.warn({ err: error }, "Auto-sync attempt failed");
		return {
			at: params.now.toISOString(),
			ok: false,
			error: message,
			sessionExpired: error instanceof SessionExpiredError,
		};
	}
}

export interface LoginPause {
	since: string;
	reason: string;
}

// Pauses only when a run actually failed on the session and relogin is
// blocked until a human: every further run would then fetch a token from
// S-Etukortti just to fail. The block alone is not enough, since an
// S-ostoslista login sets it too while S-Etukortti may still work.
export function pauseAfterAttempt(
	lastRun: AutoSyncLastRun,
	blockedReason: string | null,
	now: Date,
): LoginPause | null {
	if (lastRun.ok || lastRun.sessionExpired !== true || blockedReason === null) return null;
	return { since: now.toISOString(), reason: blockedReason };
}

// A human login clears the block; a sync that succeeded since the pause began
// (e.g. a manual sync_receipts) proves the session works even if it didn't.
export function stillPaused(
	pause: LoginPause,
	blockedReason: string | null,
	lastSyncSuccessAt: string | null,
): boolean {
	if (blockedReason === null) return false;
	return lastSyncSuccessAt === null || lastSyncSuccessAt <= pause.since;
}

export interface LidlAutoSyncStatus {
	lastRun: AutoSyncLastRun | null;
	nextEligibleAt: string | null;
	nextRunInWindowAt: string;
	// The last sync that ended well, automatic or not.
	lastSyncedAt: string | null;
	historyComplete: boolean;
}

export type KAutoImportStatus = Pick<
	LidlAutoSyncStatus,
	"lastRun" | "nextEligibleAt" | "nextRunInWindowAt"
>;

export interface AccountSyncStatus {
	// The import of K-ryhmä's receipt files: the main account's, and only when
	// their folder is set.
	kRyhma?: KAutoImportStatus;
	// Only when the account has a Lidl login.
	lidl?: LidlAutoSyncStatus;
	lastRun: AutoSyncLastRun | null;
	nextEligibleAt: string | null;
	nextRunInWindowAt: string;
	waitingForLogin: LoginPause | null;
}

export interface AutoSyncStatus extends AccountSyncStatus {
	config: AutoSyncConfig;
	running: boolean;
	// Every account's own state, when there are several; the fields above are
	// the main account's.
	accounts?: ({ account: string } & AccountSyncStatus)[];
}

interface AccountState {
	lastRun: AutoSyncLastRun | null;
	nextEligibleAt: string | null;
	loginPause: LoginPause | null;
}

export type LidlSyncFn = (options: LidlSyncOptions) => Promise<LidlSyncSummary>;

const lidlStates = new Map<string, Pick<AccountState, "lastRun" | "nextEligibleAt">>();
const NEVER_RUN = { lastRun: null, nextEligibleAt: null };
let kState: Pick<AccountState, "lastRun" | "nextEligibleAt"> = NEVER_RUN;
export type KImportFn = () => Promise<KImport | null>;

const lidlStateOf = (account: string) => lidlStates.get(account) ?? NEVER_RUN;

const accountStates = new Map<string, AccountState>();
// One run at a time, whichever account it is for.
let running = false;

function stateOf(account: string): AccountState {
	const known = accountStates.get(account);
	if (known) return known;
	const fresh: AccountState = { lastRun: null, nextEligibleAt: null, loginPause: null };
	accountStates.set(account, fresh);
	return fresh;
}

const TICK_INTERVAL_MS = 60_000;

let timer: ReturnType<typeof setInterval> | null = null;
let activeSyncFn: AutoSyncFn = syncReceipts;
let activeLidlSyncFn: LidlSyncFn = syncLidlReceipts;
let activeKImportFn: KImportFn = importKReceipts;
let nowFn: () => Date = () => new Date();
const storedReloginBlock = (account: string) => sGroupAccount(account).store.getReloginBlock();
let reloginBlockFn: (account: string) => string | null = storedReloginBlock;

export async function runAutoSyncTick(): Promise<void> {
	if (running) return;
	const now = nowFn();
	const config = getAutoSyncConfig();
	// First, since it takes a moment and waits for nobody's login.
	await kTick(now, config);
	for (const { key } of configuredAccounts()) {
		await accountTick(key, now, config);
		await lidlTick(key, now, config);
	}
}

async function kTick(now: Date, config: AutoSyncConfig): Promise<void> {
	if (kReceiptsDir() === null) return;
	const { nextEligibleAt } = kState;
	if (!shouldRunNow(config, { running, nextEligibleAt }, now).run) return;
	running = true;
	try {
		const result = await activeKImportFn();
		if (result === null) return;
		const { imported: count, unreadable } = result;
		const error = kImportProblem(result);
		kState = {
			lastRun: {
				at: now.toISOString(),
				ok: result.error === null,
				summariesUpserted: count,
				detailsFetched: count,
				detailErrors: unreadable.length,
				...(error === null ? {} : { error }),
			},
			nextEligibleAt: computeNextEligibleAt(now, config.intervalMinutes).toISOString(),
		};
	} finally {
		running = false;
	}
}

async function runLidlAttempt(account: string, now: Date): Promise<AutoSyncLastRun> {
	const at = now.toISOString();
	try {
		const { summariesUpserted, detailsFetched, errors } = await activeLidlSyncFn({ account, now });
		return { at, ok: true, summariesUpserted, detailsFetched, detailErrors: errors.length };
	} catch (error) {
		accountLogger(account).warn({ err: error }, "Lidl auto-sync attempt failed");
		return {
			at,
			ok: false,
			error: error instanceof Error ? error.message : String(error),
			sessionExpired: error instanceof LidlLoginError,
		};
	}
}

// Needs no pause for a login that has run out: the session then answers by
// itself, without asking Lidl.
async function lidlTick(account: string, now: Date, config: AutoSyncConfig): Promise<void> {
	if (!hasLidlLogin(account)) return;
	const { lastRun, nextEligibleAt } = lidlStateOf(account);
	if (!shouldRunNow(config, { running, nextEligibleAt }, now).run) return;
	const next = computeNextEligibleAt(now, config.intervalMinutes).toISOString();
	running = true;
	try {
		// Set first, so that whatever happens the next tick does not ask again.
		lidlStates.set(account, { lastRun, nextEligibleAt: next });
		lidlStates.set(account, {
			lastRun: await runLidlAttempt(account, now),
			nextEligibleAt: next,
		});
	} finally {
		running = false;
	}
}

async function accountTick(account: string, now: Date, config: AutoSyncConfig): Promise<void> {
	const logger = accountLogger(account);
	const state = stateOf(account);
	const { nextEligibleAt } = state;
	if (!shouldRunNow(config, { running, nextEligibleAt }, now).run) return;

	const pause = state.loginPause;
	if (pause !== null) {
		// nextEligibleAt stays put, so the first tick after the login runs.
		if (stillPaused(pause, reloginBlockFn(account), getSyncCoverage(account)?.at ?? null)) return;
		state.loginPause = null;
		logger.info({ pausedSince: pause.since }, "Auto-sync resumed: the session works again");
	}

	running = true;
	try {
		const lastRun = await runAutoSyncAttempt({ now, syncFn: activeSyncFn, account });
		state.lastRun = lastRun;
		state.loginPause = pauseAfterAttempt(lastRun, reloginBlockFn(account), now);
		if (state.loginPause !== null) {
			logger.info(
				{ reason: state.loginPause.reason },
				"Auto-sync paused until a human finishes the S-Etukortti login",
			);
		}
	} finally {
		running = false;
		state.nextEligibleAt = computeNextEligibleAt(now, config.intervalMinutes).toISOString();
	}
}

export interface StartAutoSyncOptions {
	syncFn?: AutoSyncFn;
	lidlSyncFn?: LidlSyncFn;
	kImportFn?: KImportFn;
	now?: () => Date;
	reloginBlock?: (account: string) => string | null;
}

// Idempotent: calling this more than once (e.g. across warmup retries) just
// keeps the existing timer running.
export function startAutoSync(options: StartAutoSyncOptions = {}): void {
	if (options.syncFn) activeSyncFn = options.syncFn;
	if (options.lidlSyncFn) activeLidlSyncFn = options.lidlSyncFn;
	if (options.kImportFn) activeKImportFn = options.kImportFn;
	if (options.now) nowFn = options.now;
	if (options.reloginBlock) reloginBlockFn = options.reloginBlock;
	if (timer !== null) return;

	timer = setInterval(() => {
		runAutoSyncTick().catch((error) => {
			logger.error({ err: error }, "Auto-sync tick crashed unexpectedly");
		});
	}, TICK_INTERVAL_MS);
	timer.unref?.();
}

// Tests drive runAutoSyncTick directly; this puts the module back to a fresh start.
export function resetAutoSyncRuntime(): void {
	stopAutoSync();
	accountStates.clear();
	lidlStates.clear();
	kState = NEVER_RUN;
	running = false;
	activeSyncFn = syncReceipts;
	activeLidlSyncFn = syncLidlReceipts;
	activeKImportFn = importKReceipts;
	nowFn = () => new Date();
	reloginBlockFn = storedReloginBlock;
}

export function stopAutoSync(): void {
	if (timer !== null) {
		clearInterval(timer);
		timer = null;
	}
}

export function updateAutoSyncConfig(partial: Partial<AutoSyncConfig>): AutoSyncStatus {
	const clamped = clampAutoSyncConfig(partial, getAutoSyncConfig());
	persistAutoSyncConfig(clamped);
	return getAutoSyncStatus();
}

function lidlStatus(account: string, config: AutoSyncConfig, now: Date): LidlAutoSyncStatus {
	const { lastRun, nextEligibleAt } = lidlStateOf(account);
	const { at, nextPage } = getLidlSyncProgress(account);
	const baseline = nextEligibleAt ? new Date(nextEligibleAt) : now;
	return {
		lastRun,
		nextEligibleAt,
		nextRunInWindowAt: computeNextRunInWindowAt(baseline, config).toISOString(),
		lastSyncedAt: at,
		historyComplete: nextPage === null,
	};
}

function kStatus(config: AutoSyncConfig, now: Date): KAutoImportStatus {
	const baseline = kState.nextEligibleAt ? new Date(kState.nextEligibleAt) : now;
	return {
		...kState,
		nextRunInWindowAt: computeNextRunInWindowAt(baseline, config).toISOString(),
	};
}

function accountStatus(account: string, config: AutoSyncConfig, now: Date): AccountSyncStatus {
	const state = stateOf(account);
	const baseline = state.nextEligibleAt ? new Date(state.nextEligibleAt) : now;
	return {
		lastRun: state.lastRun,
		nextEligibleAt: state.nextEligibleAt,
		nextRunInWindowAt: computeNextRunInWindowAt(baseline, config).toISOString(),
		waitingForLogin: state.loginPause,
		...(account === MAIN_ACCOUNT && kReceiptsDir() !== null
			? { kRyhma: kStatus(config, now) }
			: {}),
		...(hasLidlLogin(account) ? { lidl: lidlStatus(account, config, now) } : {}),
	};
}

export function getAutoSyncStatus(now: Date = nowFn()): AutoSyncStatus {
	const config = getAutoSyncConfig();
	const accounts = configuredAccounts();
	return {
		config,
		running,
		...accountStatus(MAIN_ACCOUNT, config, now),
		...(accounts.length > 1
			? {
					accounts: accounts.map(({ key, name }) => ({
						account: name,
						...accountStatus(key, config, now),
					})),
				}
			: {}),
	};
}
