import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import {
	IN_FLIGHT_WINDOW_SECONDS,
	MAX_REMEMBERED_EVENT_IDS,
	SIGNATURE_V2_TOLERANCE_SECONDS,
	claimEventId,
	eventTypesForTrigger,
	forgetProcessEventIds,
	parseSignatureV2,
	requestTargetFromUrl,
	verifyThunderPhoneSignature,
	verifyThunderPhoneSignatureV2,
} from './TriggerHelpers';

function signV2(secret: string, timestamp: number, method: string, target: string, body: string) {
	const digest = createHmac('sha256', secret)
		.update(`${timestamp}\n${method}\n${target}\n${body}`)
		.digest('hex');
	return `t=${timestamp},v1=${digest}`;
}

describe('verifyThunderPhoneSignature', () => {
	it('accepts the HMAC of the exact raw request body', () => {
		const secret = 'a'.repeat(48);
		const body = Buffer.from('{"data":{"call_id":42},"event_id":"evt","type":"call.graded"}');
		const signature = createHmac('sha256', secret).update(body).digest('hex');

		expect(verifyThunderPhoneSignature(body, signature, secret)).toBe(true);
	});

	it('rejects a signature when JSON whitespace changes', () => {
		const secret = 'b'.repeat(48);
		const canonicalBody = '{"data":{"call_id":42},"type":"call.graded"}';
		const signature = createHmac('sha256', secret).update(canonicalBody).digest('hex');

		expect(
			verifyThunderPhoneSignature(
				'{ "data": { "call_id": 42 }, "type": "call.graded" }',
				signature,
				secret,
			),
		).toBe(false);
	});

	it('rejects missing and malformed signatures', () => {
		expect(verifyThunderPhoneSignature('{}', undefined, 'secret')).toBe(false);
		expect(verifyThunderPhoneSignature('{}', 'short', 'secret')).toBe(false);
	});
});

describe('eventTypesForTrigger', () => {
	it('subscribes Call Completed to phone and web completion events', () => {
		expect(eventTypesForTrigger('callCompleted')).toEqual(['telephony.complete', 'web.complete']);
	});

	it('does not expose events that are absent from the production API', () => {
		expect(() => eventTypesForTrigger('callDataExtracted' as never)).toThrow();
	});
});

describe('verifyThunderPhoneSignatureV2', () => {
	// The worked example in mintlify-docs/guides/verify-webhook-signatures.mdx, which
	// api/core/test_request_signing.py pins against the server's signer.
	const docSecret = 'whsec_example_4c1f2a9b';
	const docTimestamp = 1767225600;
	const docHeader =
		't=1767225600,v1=03a89bec521f78d55727237ca4713bb0b8dcdf2e09e450865b5b5637b80c1c4e';
	const docBody = '{"customer_id":"cust_123"}';

	function verify(overrides: Partial<Parameters<typeof verifyThunderPhoneSignatureV2>[0]> = {}) {
		return verifyThunderPhoneSignatureV2({
			header: docHeader,
			secret: docSecret,
			method: 'POST',
			targets: ['/tools/lookup?region=us'],
			rawBody: Buffer.from(docBody),
			nowSeconds: docTimestamp,
			...overrides,
		});
	}

	it('accepts the documented worked example', () => {
		expect(verify()).toBe('valid');
		expect(verify({ method: 'post', rawBody: docBody })).toBe('valid');
	});

	it('accepts a timestamp up to five minutes either side of the clock', () => {
		expect(verify({ nowSeconds: docTimestamp + 300 })).toBe('valid');
		expect(verify({ nowSeconds: docTimestamp - 300 })).toBe('valid');
	});

	it('rejects a correctly signed request that is stale or from the future', () => {
		expect(verify({ nowSeconds: docTimestamp + 301 })).toBe('expired');
		expect(verify({ nowSeconds: docTimestamp - 301 })).toBe('expired');
		expect(verify({ nowSeconds: docTimestamp + 86400 })).toBe('expired');
	});

	it('rejects a re-timestamped header whose signature covers another time', () => {
		const forged = docHeader.replace('t=1767225600', 't=1767229200');
		expect(verify({ header: forged, nowSeconds: 1767229200 })).toBe('invalid');
	});

	it('rejects changes to the body, method, target or secret', () => {
		expect(verify({ rawBody: '{"customer_id":"cust_124"}' })).toBe('invalid');
		expect(verify({ method: 'PUT' })).toBe('invalid');
		expect(verify({ targets: ['/tools/lookup?region=eu'] })).toBe('invalid');
		expect(verify({ secret: 'whsec_other' })).toBe('invalid');
	});

	it('accepts when any listed target matches, e.g. behind a path-rewriting proxy', () => {
		expect(verify({ targets: [undefined, '/proxied/path', '/tools/lookup?region=us'] })).toBe(
			'valid',
		);
	});

	it('rejects a missing, legacy-only or malformed header', () => {
		const legacy = createHmac('sha256', docSecret).update(docBody).digest('hex');
		expect(verify({ header: undefined })).toBe('invalid');
		expect(verify({ header: legacy })).toBe('invalid');
		expect(verify({ header: 't=1767225600' })).toBe('invalid');
		expect(verify({ header: 'v1=03a89bec' })).toBe('invalid');
		expect(verify({ header: 't=abc,v1=03a89bec' })).toBe('invalid');
		expect(verify({ secret: '' })).toBe('invalid');
	});

	it('ignores unknown keys and accepts any matching v1', () => {
		const extended = `t=1767225600,v0=zz,v1=${'0'.repeat(64)},${docHeader.split(',')[1]}`;
		expect(verify({ header: extended })).toBe('valid');
	});

	it('matches a header produced by the same canonical string', () => {
		const header = signV2('s'.repeat(48), 1700000000, 'POST', '/webhook/abc/webhook', '{}');
		expect(parseSignatureV2(header)?.timestamp).toBe(1700000000);
		expect(
			verifyThunderPhoneSignatureV2({
				header,
				secret: 's'.repeat(48),
				method: 'POST',
				targets: ['/webhook/abc/webhook'],
				rawBody: '{}',
				nowSeconds: 1700000010,
			}),
		).toBe('valid');
	});
});

describe('requestTargetFromUrl', () => {
	it('keeps the path and query and drops scheme, host and fragment', () => {
		expect(requestTargetFromUrl('https://n8n.example:5678/webhook/abc/webhook?x=1#frag')).toBe(
			'/webhook/abc/webhook?x=1',
		);
		expect(requestTargetFromUrl('not a url')).toBeUndefined();
	});
});

describe('claimEventId', () => {
	afterEach(() => forgetProcessEventIds());

	const claim = (options: {
		eventId?: string;
		signedAt: number;
		nowSeconds: number;
		stored?: unknown;
		endpointKey?: string;
	}) =>
		claimEventId({
			endpointKey: options.endpointKey ?? 'ep',
			eventId: options.eventId ?? 'evt-1',
			signedAt: options.signedAt,
			stored: options.stored,
			nowSeconds: options.nowSeconds,
		});

	it('stays below the 30-second floor before ThunderPhone sends a retry', () => {
		expect(IN_FLIGHT_WINDOW_SECONDS).toBeGreaterThan(0);
		expect(IN_FLIGHT_WINDOW_SECONDS).toBeLessThan(30);
	});

	it('records a new event with its signature timestamp', () => {
		const first = claim({ signedAt: 1000, nowSeconds: 1001 });
		expect(first.isNew).toBe(true);
		expect(first.log).toEqual({ 'evt-1': { acceptedAt: 1001, signedAt: [1000] } });
	});

	it('drops a replay of the same signed copy while its signature can still verify', () => {
		const first = claim({ signedAt: 1000, nowSeconds: 1000 });
		forgetProcessEventIds();
		const replay = claim({
			signedAt: 1000,
			nowSeconds: 1000 + SIGNATURE_V2_TOLERANCE_SECONDS,
			stored: first.log,
		});
		expect(replay.isNew).toBe(false);
	});

	it('drops a freshly signed copy that arrives while the event is in flight', () => {
		claim({ signedAt: 1000, nowSeconds: 1000 });
		const concurrent = claim({ signedAt: 1001, nowSeconds: 1000 + IN_FLIGHT_WINDOW_SECONDS - 1 });
		expect(concurrent.isNew).toBe(false);
		// Its own signature is remembered too, so a replay of it is dropped later.
		const replay = claim({ signedAt: 1001, nowSeconds: 1100 });
		expect(replay.isNew).toBe(false);
	});

	it('runs a ThunderPhone retry after the window, in case the earlier hand-off failed', () => {
		claim({ signedAt: 1000, nowSeconds: 1000 });
		const retry = claim({ signedAt: 1060, nowSeconds: 1060 });
		expect(retry.isNew).toBe(true);
		expect(retry.log['evt-1']).toEqual({ acceptedAt: 1060, signedAt: [1000, 1060] });
		// A replay of the first copy is still dropped while it can verify.
		expect(claim({ signedAt: 1000, nowSeconds: 1200 }).isNew).toBe(false);
	});

	it('catches a copy that reaches the same process before static data was saved', () => {
		claim({ signedAt: 1000, nowSeconds: 1000, stored: {} });
		expect(claim({ signedAt: 1000, nowSeconds: 1000, stored: {} }).isNew).toBe(false);
	});

	it('remembers events from static data after a restart', () => {
		const seen = claim({
			signedAt: 1000,
			nowSeconds: 1005,
			stored: { 'evt-1': { acceptedAt: 1000, signedAt: [1000] } },
		});
		expect(seen.isNew).toBe(false);
	});

	it('forgets signatures that can no longer verify and records that are no longer in flight', () => {
		const later = claim({
			eventId: 'evt-2',
			signedAt: 2000,
			nowSeconds: 2000,
			stored: {
				'evt-1': { acceptedAt: 1000, signedAt: [1000] },
				'evt-3': { acceptedAt: 1995, signedAt: [] },
				'evt-4': { acceptedAt: 1000, signedAt: [1000, 1800] },
			},
		});
		expect(later.log).toEqual({
			'evt-4': { acceptedAt: 1000, signedAt: [1800] },
			'evt-3': { acceptedAt: 1995, signedAt: [] },
			'evt-2': { acceptedAt: 2000, signedAt: [2000] },
		});
	});

	it('keeps endpoints apart and ignores malformed stored data', () => {
		claim({ endpointKey: 'ep-a', signedAt: 1000, nowSeconds: 1000 });
		for (const stored of [['evt-1'], { 'evt-1': 1000 }, { 'evt-1': { acceptedAt: '1000' } }]) {
			forgetProcessEventIds('ep-b');
			expect(claim({ endpointKey: 'ep-b', signedAt: 1000, nowSeconds: 1000, stored }).isNew).toBe(
				true,
			);
		}
	});

	it('treats an event ID named __proto__ as an ordinary key', () => {
		const first = claim({ eventId: '__proto__', signedAt: 1000, nowSeconds: 1000 });
		expect(Object.prototype.hasOwnProperty.call(first.log, '__proto__')).toBe(true);
		forgetProcessEventIds();
		const replay = claim({
			eventId: '__proto__',
			signedAt: 1000,
			nowSeconds: 1100,
			stored: first.log,
		});
		expect(replay.isNew).toBe(false);
		expect(Object.getPrototypeOf(replay.log)).toBe(Object.prototype);
	});

	it('bounds the stored log, dropping the oldest records first', () => {
		const stored: Record<string, unknown> = {};
		for (let index = 0; index < MAX_REMEMBERED_EVENT_IDS; index += 1)
			stored[`evt-${index}`] = { acceptedAt: 1000 + index / 100, signedAt: [1000 + index / 100] };
		const result = claim({ eventId: 'evt-new', signedAt: 1100, nowSeconds: 1100, stored });
		expect(result.isNew).toBe(true);
		expect(Object.keys(result.log)).toHaveLength(MAX_REMEMBERED_EVENT_IDS);
		expect(result.log['evt-0']).toBeUndefined();
		expect(result.log['evt-new']).toEqual({ acceptedAt: 1100, signedAt: [1100] });
	});
});
