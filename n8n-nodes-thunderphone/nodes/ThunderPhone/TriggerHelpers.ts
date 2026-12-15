import { createHmac, timingSafeEqual } from 'node:crypto';

export type ThunderPhoneTriggerEvent = 'callCompleted' | 'callGraded';

const EVENT_TYPES: Record<ThunderPhoneTriggerEvent, string[]> = {
	callCompleted: ['telephony.complete', 'web.complete'],
	callGraded: ['call.graded'],
};

// ThunderPhone's documented window for X-ThunderPhone-Signature-V2 (api/core/request_signing.py).
export const SIGNATURE_V2_TOLERANCE_SECONDS = 300;

// ThunderPhone retries a delivery that got no 2xx at +1m, +5m, +30m, +2h, +6h, +12h and +24h after
// the first attempt, each signed afresh (a new `t`) with the same event_id. Retries are run by a job
// every 5 minutes and are never scheduled sooner than 30 seconds after the failed attempt was
// recorded (RETRY_BACKOFF_OFFSETS and RETRY_FLOOR_SECONDS in api/orgs/event_dispatcher.py), and that
// attempt ended after this process received it. So a freshly signed copy that arrives within this
// window of an accepted copy is a simultaneous duplicate, never a retry; it must stay below 30.
export const IN_FLIGHT_WINDOW_SECONDS = 20;

// Bounds the workflow static data n8n saves after each delivery. Records only live while one of
// their signatures can still verify (about 10 minutes), so this is reached only by a burst.
export const MAX_REMEMBERED_EVENT_IDS = 5000;

export function eventTypesForTrigger(event: ThunderPhoneTriggerEvent): string[] {
	return [...EVENT_TYPES[event]];
}

function constantTimeHexEqual(expected: string, actual: string): boolean {
	const expectedBytes = Buffer.from(expected);
	const actualBytes = Buffer.from(actual);
	if (expectedBytes.length !== actualBytes.length) return false;
	return timingSafeEqual(expectedBytes, actualBytes);
}

/** Legacy `X-ThunderPhone-Signature`: HMAC of the body alone, with no replay protection. */
export function verifyThunderPhoneSignature(
	rawBody: Buffer | string,
	signature: string | undefined,
	secret: string,
): boolean {
	if (!signature || !secret) return false;

	const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
	return constantTimeHexEqual(expected, signature);
}

export interface ParsedSignatureV2 {
	timestamp: number;
	signatures: string[];
}

/** Parse `t=<unix seconds>,v1=<hex>[,...]`; unknown keys are ignored, as the docs require. */
export function parseSignatureV2(header: string | undefined): ParsedSignatureV2 | undefined {
	if (!header) return undefined;
	let timestamp: number | undefined;
	const signatures: string[] = [];
	for (const item of header.split(',')) {
		const separator = item.indexOf('=');
		if (separator < 0) continue;
		const key = item.slice(0, separator).trim();
		const value = item.slice(separator + 1).trim();
		if (key === 't' && /^\d{1,15}$/.test(value)) timestamp = Number(value);
		else if (key === 'v1' && value) signatures.push(value);
	}
	if (timestamp === undefined || signatures.length === 0) return undefined;
	return { timestamp, signatures };
}

/** The path plus `?query` of a URL, the request target ThunderPhone signs for an endpoint URL. */
export function requestTargetFromUrl(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		return `${parsed.pathname}${parsed.search}`;
	} catch {
		return undefined;
	}
}

export type SignatureV2Result = 'valid' | 'invalid' | 'expired';

/**
 * Verify `X-ThunderPhone-Signature-V2`: HMAC-SHA256 over `<t>\n<METHOD>\n<target>\n<body>`.
 *
 * `targets` lists the request targets the signature may cover: the target of the URL registered
 * with ThunderPhone (what ThunderPhone signs) and the target as received (they differ only behind
 * a proxy that rewrites paths). `expired` means the signature matched but `t` is more than
 * `toleranceSeconds` from `nowSeconds`, in either direction.
 */
export function verifyThunderPhoneSignatureV2(options: {
	header: string | undefined;
	secret: string;
	method: string;
	targets: Array<string | undefined>;
	rawBody: Buffer | string;
	nowSeconds: number;
	toleranceSeconds?: number;
}): SignatureV2Result {
	const parsed = parseSignatureV2(options.header);
	if (!parsed || !options.secret) return 'invalid';

	const body = Buffer.isBuffer(options.rawBody) ? options.rawBody : Buffer.from(options.rawBody);
	const method = options.method.toUpperCase();
	const targets = [...new Set(options.targets.filter((target): target is string => !!target))];
	const matched = targets.some((target) => {
		const expected = createHmac('sha256', options.secret)
			.update(`${parsed.timestamp}\n${method}\n${target}\n`)
			.update(body)
			.digest('hex');
		return parsed.signatures.some((signature) => constantTimeHexEqual(expected, signature));
	});
	if (!matched) return 'invalid';

	const tolerance = options.toleranceSeconds ?? SIGNATURE_V2_TOLERANCE_SECONDS;
	if (Math.abs(options.nowSeconds - parsed.timestamp) > tolerance) return 'expired';
	return 'valid';
}

export interface EventIdRecord {
	/** When the workflow was last started for this event. */
	acceptedAt: number;
	/** Signature timestamps (`t`) of the copies seen that can still verify. */
	signedAt: number[];
}

export type EventIdLog = Record<string, EventIdRecord>;

function eventIdRecord(value: unknown): EventIdRecord | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
	const { acceptedAt, signedAt } = value as Record<string, unknown>;
	if (typeof acceptedAt !== 'number' || !Array.isArray(signedAt)) return undefined;
	return { acceptedAt, signedAt: signedAt.filter((t): t is number => typeof t === 'number') };
}

// A Map, not an object, so an event ID such as `__proto__` stays an ordinary key.
function mergedEventIdLogs(...logs: unknown[]): Map<string, EventIdRecord> {
	const merged = new Map<string, EventIdRecord>();
	for (const log of logs) {
		if (!log || typeof log !== 'object' || Array.isArray(log)) continue;
		for (const [eventId, value] of Object.entries(log as Record<string, unknown>)) {
			const record = eventIdRecord(value);
			if (!record) continue;
			const known = merged.get(eventId);
			merged.set(
				eventId,
				known
					? {
							acceptedAt: Math.max(known.acceptedAt, record.acceptedAt),
							signedAt: [...new Set([...known.signedAt, ...record.signedAt])],
						}
					: record,
			);
		}
	}
	return merged;
}

/**
 * What of a record can still match, or `undefined` for nothing: a signature timestamp more than
 * SIGNATURE_V2_TOLERANCE_SECONDS in the past never verifies again, so a replay of it is already
 * refused, and an accepted copy stops marking the event in flight after IN_FLIGHT_WINDOW_SECONDS.
 */
function liveRecord(
	record: EventIdRecord | undefined,
	nowSeconds: number,
): EventIdRecord | undefined {
	if (!record) return undefined;
	const signedAt = record.signedAt.filter((t) => nowSeconds - t <= SIGNATURE_V2_TOLERANCE_SECONDS);
	if (!signedAt.length && nowSeconds - record.acceptedAt >= IN_FLIGHT_WINDOW_SECONDS) {
		return undefined;
	}
	return { acceptedAt: record.acceptedAt, signedAt };
}

function prunedEventIdLog(log: Map<string, EventIdRecord>, nowSeconds: number): EventIdLog {
	const kept: Array<[string, EventIdRecord]> = [];
	for (const [eventId, record] of log) {
		const live = liveRecord(record, nowSeconds);
		if (live) kept.push([eventId, live]);
	}
	const lastUse = ([, record]: [string, EventIdRecord]) =>
		Math.max(record.acceptedAt, ...record.signedAt);
	kept.sort((left, right) => lastUse(left) - lastUse(right));
	return Object.fromEntries(kept.slice(-MAX_REMEMBERED_EVENT_IDS));
}

// Per-process record, checked and updated synchronously, so two copies of one event that reach
// the same n8n process at the same moment cannot both pass. Static data alone is loaded per
// request and saved after it, so it only covers copies that arrive one after another.
//
// Known limit: n8n gives a community node no store shared atomically between processes. With
// several webhook processes (queue mode with webhook workers, or replicas behind a load
// balancer), two copies of one event that reach different processes before either has saved
// static data can both return `isNew: true` and the workflow runs twice. Each copy still carries
// a valid signature (it came from ThunderPhone, or is a replay inside the 5-minute
// SIGNATURE_V2_TOLERANCE_SECONDS window). The README tells such users to make side effects
// idempotent on the event ID downstream.
const processEventIds = new Map<string, EventIdLog>();

/**
 * Decide whether a verified copy of `eventId`, signed at `signedAt` (the V2 header's `t`), starts
 * the workflow, and record it. Check and record happen in one synchronous step, so within one
 * process only one of several simultaneous copies passes.
 *
 * A copy is a duplicate (`isNew: false`) when its signature timestamp was already seen for this
 * event (a replay of a captured request, or the same send arriving twice) or when the event was
 * accepted less than IN_FLIGHT_WINDOW_SECONDS ago (a simultaneous copy). A freshly signed copy
 * after that window is a ThunderPhone retry, which ThunderPhone sends only when the earlier
 * attempt got no 2xx, so it runs: the trigger cannot tell whether n8n went on to start the
 * earlier run after `webhook()` returned, and dropping the retry would lose the event if it did
 * not. Only ThunderPhone can sign a new timestamp, so this lets no replay through.
 *
 * `stored` is the endpoint's log from workflow static data; the caller saves `log` back there.
 */
export function claimEventId(options: {
	endpointKey: string;
	eventId: string;
	signedAt: number;
	stored: unknown;
	nowSeconds: number;
}): { isNew: boolean; log: EventIdLog } {
	const { endpointKey, eventId, signedAt, nowSeconds } = options;
	const merged = mergedEventIdLogs(options.stored, processEventIds.get(endpointKey));
	const known = liveRecord(merged.get(eventId), nowSeconds);
	const isNew =
		!known ||
		(!known.signedAt.includes(signedAt) &&
			nowSeconds - known.acceptedAt >= IN_FLIGHT_WINDOW_SECONDS);
	merged.set(eventId, {
		acceptedAt: isNew || !known ? nowSeconds : known.acceptedAt,
		signedAt: [...new Set([...(known?.signedAt ?? []), signedAt])],
	});
	const log = prunedEventIdLog(merged, nowSeconds);
	processEventIds.set(endpointKey, log);
	return { isNew, log };
}

export function forgetProcessEventIds(endpointKey?: string): void {
	if (endpointKey === undefined) processEventIds.clear();
	else processEventIds.delete(endpointKey);
}
