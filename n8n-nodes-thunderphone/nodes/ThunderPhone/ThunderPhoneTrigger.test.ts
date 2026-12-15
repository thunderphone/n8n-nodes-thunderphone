import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ThunderPhoneTrigger } from './ThunderPhoneTrigger.node';
import { forgetProcessEventIds } from './TriggerHelpers';

const SECRET = 'c'.repeat(48);
const WEBHOOK_URL = 'https://n8n.example/webhook/production-id/webhook';
const TARGET = '/webhook/production-id/webhook';

function signV2(body: string, timestamp: number, target = TARGET, secret = SECRET): string {
	const digest = createHmac('sha256', secret)
		.update(`${timestamp}\nPOST\n${target}\n${body}`)
		.digest('hex');
	return `t=${timestamp},v1=${digest}`;
}

function delivery(
	options: {
		body?: Record<string, unknown>;
		headers?: Record<string, string>;
		staticData?: Record<string, unknown>;
		originalUrl?: string;
		timestamp?: number;
	} = {},
) {
	const bodyObject = options.body ?? {
		type: 'telephony.complete',
		event_id: '6f1c1f0e-1111-4222-8333-944444444444',
		data: { call_id: 42 },
	};
	const rawBody = JSON.stringify(bodyObject);
	const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
	const headers = options.headers ?? {
		'x-thunderphone-signature': createHmac('sha256', SECRET).update(rawBody).digest('hex'),
		'x-thunderphone-signature-v2': signV2(rawBody, timestamp),
	};
	const staticData = options.staticData ?? { webhookId: 'endpoint-1', webhookSecret: SECRET };
	const sent: { status?: number; body?: string } = {};
	const response = {
		status: vi.fn((code: number) => {
			sent.status = code;
			return response;
		}),
		send: vi.fn((text: string) => {
			sent.body = text;
			return response;
		}),
		end: vi.fn(() => response),
	};
	const context = {
		getRequestObject: () => ({
			method: 'POST',
			originalUrl: options.originalUrl ?? TARGET,
			rawBody: Buffer.from(rawBody),
			body: bodyObject,
		}),
		getResponseObject: () => response,
		getWorkflowStaticData: () => staticData,
		getHeaderData: () => headers,
		getNodeParameter: () => 'callCompleted',
		getNodeWebhookUrl: () => WEBHOOK_URL,
		helpers: { returnJsonArray: (data: unknown) => [{ json: data }] },
	};
	return { context, sent, staticData, rawBody };
}

describe('ThunderPhone trigger lifecycle', () => {
	it('does not list the deferred Call Data Extracted trigger', () => {
		const trigger = new ThunderPhoneTrigger();
		const eventProperty = trigger.description.properties.find(
			(property) => property.name === 'event',
		);
		expect(eventProperty?.options).not.toEqual(
			expect.arrayContaining([expect.objectContaining({ value: 'callDataExtracted' })]),
		);
	});

	it('creates an endpoint with the production webhook URL and stores its secret', async () => {
		const staticData: Record<string, unknown> = {};
		const httpRequestWithAuthentication = vi.fn().mockResolvedValue({
			id: 'endpoint-1',
			secret: 'a'.repeat(48),
		});
		const context = {
			getWorkflowStaticData: vi.fn().mockReturnValue(staticData),
			getNodeParameter: vi.fn().mockReturnValue('callCompleted'),
			getNodeWebhookUrl: vi.fn().mockReturnValue('https://n8n.example/webhook/production-id'),
			getWorkflow: vi.fn().mockReturnValue({ name: 'Save completed calls' }),
			getNode: vi.fn().mockReturnValue({ name: 'ThunderPhone Trigger' }),
			helpers: { httpRequestWithAuthentication },
		};

		const trigger = new ThunderPhoneTrigger();
		const created = await trigger.webhookMethods.default.create.call(context as never);

		expect(created).toBe(true);
		expect(staticData).toEqual({ webhookId: 'endpoint-1', webhookSecret: 'a'.repeat(48) });
		expect(httpRequestWithAuthentication.mock.calls[0][1]).toMatchObject({
			method: 'POST',
			url: '/v1/developer/webhook-endpoints',
			body: {
				label: 'n8n: Save completed calls',
				url: 'https://n8n.example/webhook/production-id',
				events: ['telephony.complete', 'web.complete'],
			},
		});
	});

	it('deletes the remote endpoint and clears local signing state', async () => {
		const staticData: Record<string, unknown> = {
			webhookId: 'endpoint-1',
			webhookSecret: 'secret',
		};
		const httpRequestWithAuthentication = vi.fn().mockResolvedValue(undefined);
		const context = {
			getWorkflowStaticData: vi.fn().mockReturnValue(staticData),
			helpers: { httpRequestWithAuthentication },
		};

		const trigger = new ThunderPhoneTrigger();
		const deleted = await trigger.webhookMethods.default.delete.call(context as never);

		expect(deleted).toBe(true);
		expect(staticData).toEqual({});
		expect(httpRequestWithAuthentication.mock.calls[0][1]).toMatchObject({
			method: 'DELETE',
			url: '/v1/developer/webhook-endpoints/endpoint-1',
		});
	});
});

describe('ThunderPhone trigger webhook verification', () => {
	afterEach(() => {
		forgetProcessEventIds();
		vi.useRealTimers();
	});

	it('runs the workflow for a fresh V2-signed delivery and records its event ID', async () => {
		const { context, sent, staticData } = delivery();
		const result = await new ThunderPhoneTrigger().webhook.call(context as never);

		expect(result.workflowData).toHaveLength(1);
		expect(sent.status).toBeUndefined();
		expect(Object.keys(staticData.processedEventIds as object)).toEqual([
			'6f1c1f0e-1111-4222-8333-944444444444',
		]);
	});

	it('verifies against the registered URL when a proxy rewrote the received path', async () => {
		const { context } = delivery({ originalUrl: '/n8n/webhook/production-id/webhook' });
		const result = await new ThunderPhoneTrigger().webhook.call(context as never);
		expect(result.workflowData).toHaveLength(1);
	});

	it('rejects a delivery signed with only the legacy body signature', async () => {
		const body = { type: 'telephony.complete', event_id: 'evt-legacy', data: {} };
		const rawBody = JSON.stringify(body);
		const { context, sent } = delivery({
			body,
			headers: {
				'x-thunderphone-signature': createHmac('sha256', SECRET).update(rawBody).digest('hex'),
			},
		});
		const result = await new ThunderPhoneTrigger().webhook.call(context as never);

		expect(result).toEqual({ noWebhookResponse: true });
		expect(sent.status).toBe(401);
	});

	it('rejects a captured delivery replayed after the five-minute window', async () => {
		const signedAt = Math.floor(Date.now() / 1000) - 301;
		const { context, sent, staticData } = delivery({ timestamp: signedAt });
		const result = await new ThunderPhoneTrigger().webhook.call(context as never);

		expect(result).toEqual({ noWebhookResponse: true });
		expect(sent).toEqual({ status: 401, body: 'Expired ThunderPhone signature timestamp' });
		expect(staticData.processedEventIds).toBeUndefined();
	});

	it('rejects a timestamp too far in the future', async () => {
		const { context, sent } = delivery({ timestamp: Math.floor(Date.now() / 1000) + 301 });
		await new ThunderPhoneTrigger().webhook.call(context as never);
		expect(sent.status).toBe(401);
	});

	it('rejects a signature made with another secret or for another path', async () => {
		const rawBody = JSON.stringify({ type: 'telephony.complete', event_id: 'e', data: {} });
		const now = Math.floor(Date.now() / 1000);
		for (const header of [
			signV2(rawBody, now, TARGET, 'd'.repeat(48)),
			signV2(rawBody, now, '/webhook/other-id/webhook'),
		]) {
			const { context, sent } = delivery({
				body: JSON.parse(rawBody),
				headers: { 'x-thunderphone-signature-v2': header },
			});
			await new ThunderPhoneTrigger().webhook.call(context as never);
			expect(sent.status).toBe(401);
		}
	});

	it('rejects every delivery when no signing secret is stored', async () => {
		const { context, sent } = delivery({ staticData: { webhookId: 'endpoint-1' } });
		await new ThunderPhoneTrigger().webhook.call(context as never);
		expect(sent.status).toBe(401);
	});

	it('answers a replayed or simultaneous copy with 200 without running the workflow again', async () => {
		vi.useFakeTimers({ now: new Date('2027-01-04T12:00:00Z') });
		const now = Math.floor(Date.now() / 1000);
		const staticData: Record<string, unknown> = { webhookId: 'endpoint-1', webhookSecret: SECRET };
		const first = delivery({ staticData, timestamp: now });
		expect(
			(await new ThunderPhoneTrigger().webhook.call(first.context as never)).workflowData,
		).toHaveLength(1);

		// A second, freshly signed copy while the first is still being handed off.
		vi.setSystemTime((now + 5) * 1000);
		const concurrent = delivery({ staticData, timestamp: now + 5 });
		await new ThunderPhoneTrigger().webhook.call(concurrent.context as never);
		expect(concurrent.sent.status).toBe(200);

		// A captured copy replayed inside the 5-minute signature window.
		vi.setSystemTime((now + 240) * 1000);
		const replay = delivery({ staticData, headers: first.context.getHeaderData() });
		expect(await new ThunderPhoneTrigger().webhook.call(replay.context as never)).toEqual({
			noWebhookResponse: true,
		});
		expect(replay.sent).toEqual({ status: 200, body: 'Duplicate event ignored' });
	});

	it('runs a ThunderPhone retry that arrives after the in-flight window', async () => {
		// The trigger cannot see whether n8n started the first run after webhook() returned, and
		// ThunderPhone only retries when the attempt got no 2xx, so the retry must not be dropped.
		vi.useFakeTimers({ now: new Date('2027-01-04T12:00:00Z') });
		const now = Math.floor(Date.now() / 1000);
		const staticData: Record<string, unknown> = { webhookId: 'endpoint-1', webhookSecret: SECRET };
		await new ThunderPhoneTrigger().webhook.call(
			delivery({ staticData, timestamp: now }).context as never,
		);

		vi.setSystemTime((now + 60) * 1000);
		const retry = delivery({ staticData, timestamp: now + 60 });
		const result = await new ThunderPhoneTrigger().webhook.call(retry.context as never);
		expect(result.workflowData).toHaveLength(1);
		expect(retry.sent.status).toBeUndefined();
	});

	it('remembers event IDs across a process restart through workflow static data', async () => {
		const staticData: Record<string, unknown> = { webhookId: 'endpoint-1', webhookSecret: SECRET };
		await new ThunderPhoneTrigger().webhook.call(delivery({ staticData }).context as never);
		forgetProcessEventIds();

		const retry = delivery({ staticData });
		await new ThunderPhoneTrigger().webhook.call(retry.context as never);
		expect(retry.sent.status).toBe(200);
	});

	it('refuses a signed delivery without an event ID', async () => {
		const { context, sent } = delivery({ body: { type: 'telephony.complete', data: {} } });
		await new ThunderPhoneTrigger().webhook.call(context as never);
		expect(sent.status).toBe(400);
	});

	it('ignores other event types without recording them', async () => {
		const { context, sent, staticData } = delivery({
			body: { type: 'call.graded', event_id: 'evt-graded', data: {} },
		});
		await new ThunderPhoneTrigger().webhook.call(context as never);
		expect(sent.status).toBe(202);
		expect(staticData.processedEventIds).toBeUndefined();
	});

	it('clears the event log with the signing state when the endpoint is deleted', async () => {
		const staticData: Record<string, unknown> = {
			webhookId: 'endpoint-1',
			webhookSecret: SECRET,
			processedEventIds: { 'evt-1': 1 },
		};
		const context = {
			getWorkflowStaticData: () => staticData,
			helpers: { httpRequestWithAuthentication: vi.fn().mockResolvedValue(undefined) },
		};
		await new ThunderPhoneTrigger().webhookMethods.default.delete.call(context as never);
		expect(staticData).toEqual({});
	});
});
