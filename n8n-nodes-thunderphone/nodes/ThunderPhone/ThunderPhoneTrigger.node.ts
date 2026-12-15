import type {
	IDataObject,
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { errorStatusCode, responseObjects, thunderPhoneApiRequest } from './GenericFunctions';
import {
	eventTypesForTrigger,
	claimEventId,
	forgetProcessEventIds,
	parseSignatureV2,
	requestTargetFromUrl,
	type ThunderPhoneTriggerEvent,
	verifyThunderPhoneSignatureV2,
} from './TriggerHelpers';

interface WebhookEndpoint extends IDataObject {
	id: string;
	url: string;
	events: string[];
}

function sameEvents(left: string[], right: string[]): boolean {
	return left.length === right.length && left.every((event) => right.includes(event));
}

function signatureHeader(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

function clearSigningState(webhookData: IDataObject): void {
	const webhookId = webhookData.webhookId as string | undefined;
	if (webhookId) forgetProcessEventIds(webhookId);
	delete webhookData.webhookId;
	delete webhookData.webhookSecret;
	delete webhookData.processedEventIds;
}

export class ThunderPhoneTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'ThunderPhone Trigger',
		name: 'thunderPhoneTrigger',
		icon: {
			light: 'file:../../icons/thunderphone.svg',
			dark: 'file:../../icons/thunderphone.dark.svg',
		},
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["event"]}}',
		description: 'Start a workflow from a signed ThunderPhone webhook event',
		defaults: { name: 'ThunderPhone Trigger' },
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'thunderPhoneApi', required: true }],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			{
				displayName: 'Event',
				name: 'event',
				type: 'options',
				noDataExpression: true,
				required: true,
				options: [
					{
						name: 'Call Completed',
						value: 'callCompleted',
						description: 'A phone or web call ended',
					},
					{
						name: 'Call Graded',
						value: 'callGraded',
						description: 'A call grading run completed',
					},
				],
				default: 'callCompleted',
			},
		],
	};

	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const webhookData = this.getWorkflowStaticData('node');
				const webhookId = webhookData.webhookId as string | undefined;
				const secret = webhookData.webhookSecret as string | undefined;
				if (!webhookId) return false;

				const response = await thunderPhoneApiRequest.call(
					this,
					'GET',
					'/v1/developer/webhook-endpoints',
				);
				const endpoint = responseObjects(response).find(
					(candidate) => String(candidate.id) === webhookId,
				) as WebhookEndpoint | undefined;
				if (!endpoint) {
					clearSigningState(webhookData);
					return false;
				}

				const event = this.getNodeParameter('event') as ThunderPhoneTriggerEvent;
				const expectedEvents = eventTypesForTrigger(event);
				const webhookUrl = this.getNodeWebhookUrl('default');
				if (secret && endpoint.url === webhookUrl && sameEvents(endpoint.events, expectedEvents)) {
					return true;
				}

				// A changed node URL/event or a lost one-time secret cannot be adopted safely.
				// Delete the old endpoint before create() registers a fresh signed endpoint.
				await thunderPhoneApiRequest.call(
					this,
					'DELETE',
					`/v1/developer/webhook-endpoints/${webhookId}`,
				);
				clearSigningState(webhookData);
				return false;
			},
			async create(this: IHookFunctions): Promise<boolean> {
				const webhookData = this.getWorkflowStaticData('node');
				const event = this.getNodeParameter('event') as ThunderPhoneTriggerEvent;
				const workflowName = this.getWorkflow().name || 'workflow';
				const label = `n8n: ${workflowName}`.slice(0, 120);
				const response = (await thunderPhoneApiRequest.call(
					this,
					'POST',
					'/v1/developer/webhook-endpoints',
					{
						label,
						url: this.getNodeWebhookUrl('default'),
						events: eventTypesForTrigger(event),
					},
				)) as IDataObject;

				if (typeof response.id !== 'string' || typeof response.secret !== 'string') {
					throw new NodeOperationError(
						this.getNode(),
						'ThunderPhone did not return a webhook ID and signing secret.',
					);
				}
				webhookData.webhookId = response.id;
				webhookData.webhookSecret = response.secret;
				return true;
			},
			async delete(this: IHookFunctions): Promise<boolean> {
				const webhookData = this.getWorkflowStaticData('node');
				const webhookId = webhookData.webhookId as string | undefined;
				if (!webhookId) {
					clearSigningState(webhookData);
					return true;
				}
				try {
					await thunderPhoneApiRequest.call(
						this,
						'DELETE',
						`/v1/developer/webhook-endpoints/${webhookId}`,
					);
				} catch (error) {
					if (errorStatusCode(error) !== 404) return false;
				}
				clearSigningState(webhookData);
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const request = this.getRequestObject();
		const response = this.getResponseObject();
		const webhookData = this.getWorkflowStaticData('node');
		const webhookId = webhookData.webhookId as string | undefined;
		const secret = webhookData.webhookSecret as string | undefined;
		const nowSeconds = Math.floor(Date.now() / 1000);

		// Signature V2 covers a timestamp, the method, the request target and the body, so a
		// captured delivery stops verifying after 5 minutes. ThunderPhone has sent it with every
		// webhook-endpoint delivery since 2026-09-29; the body-only legacy signature is no longer
		// accepted here because a captured request would verify forever.
		const header = signatureHeader(this.getHeaderData()['x-thunderphone-signature-v2']);
		const verdict =
			secret && request.rawBody
				? verifyThunderPhoneSignatureV2({
						header,
						secret,
						method: request.method ?? 'POST',
						targets: [
							requestTargetFromUrl(this.getNodeWebhookUrl('default') ?? ''),
							request.originalUrl,
						],
						rawBody: request.rawBody,
						nowSeconds,
					})
				: 'invalid';
		if (verdict !== 'valid') {
			const message =
				verdict === 'expired'
					? 'Expired ThunderPhone signature timestamp'
					: 'Invalid ThunderPhone signature';
			response.status(401).send(message).end();
			return { noWebhookResponse: true };
		}

		const payload = request.body as IDataObject;
		const event = this.getNodeParameter('event') as ThunderPhoneTriggerEvent;
		if (!eventTypesForTrigger(event).includes(String(payload.type))) {
			response.status(202).send('Ignored event').end();
			return { noWebhookResponse: true };
		}

		const eventId = payload.event_id;
		if (typeof eventId !== 'string' || !eventId || eventId.length > 128) {
			response.status(400).send('Missing ThunderPhone event_id').end();
			return { noWebhookResponse: true };
		}
		// ThunderPhone delivers at least once and retries with the same event_id, signing each
		// attempt afresh. A replay of a copy already seen, or a copy arriving while the event is
		// in flight, gets 200 and starts nothing; a later retry runs (see claimEventId).
		const { isNew, log } = claimEventId({
			endpointKey: webhookId ?? '',
			eventId,
			signedAt: parseSignatureV2(header)?.timestamp ?? nowSeconds,
			stored: webhookData.processedEventIds,
			nowSeconds,
		});
		webhookData.processedEventIds = log;
		if (!isNew) {
			response.status(200).send('Duplicate event ignored').end();
			return { noWebhookResponse: true };
		}

		return { workflowData: [this.helpers.returnJsonArray(payload)] };
	}
}
