import type {
	ICredentialDataDecryptedObject,
	ICredentialTestFunction,
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
} from 'n8n-workflow';
import { NodeOperationError, sleep } from 'n8n-workflow';

import { authHeaders, getApiKey, getProvider, resolveBaseUrl } from './baseUrl';
import {
	createHttpError,
	fromRequestError,
	getRequestId,
	getRetryAfterMs,
	getThrownHttpResponse,
	isRetryableConnectionError,
	isRetryableStatus,
	parseBody,
	redactSecret,
	toNodeError,
} from './errors';
import { prepareQuestions } from './jeff';
import type {
	RawSystemOneCall,
	RequestBehaviorOptions,
	SystemOneModel,
	SystemOneRequest,
} from './types';
import { CREDENTIAL_TYPE, SystemOneProtocolError } from './types';
import { isFiniteNumber, isPlainObject } from './validate';

export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_RETRIES = 2;
export const MAX_MAX_RETRIES = 10;

export function resolveRequestBehavior(options: RequestBehaviorOptions = {}): {
	timeout: number;
	maxRetries: number;
} {
	const timeout =
		isFiniteNumber(options.timeout) && options.timeout > 0
			? Math.max(1, Math.min(2_147_483_647, Math.round(options.timeout)))
			: DEFAULT_TIMEOUT_MS;
	const maxRetries = isFiniteNumber(options.maxRetries)
		? Math.min(Math.max(Math.floor(options.maxRetries), 0), MAX_MAX_RETRIES)
		: DEFAULT_MAX_RETRIES;
	return { timeout, maxRetries };
}

/**
 * Retry policy of the TypeSafe SDK: a server requested wait of up to 60 s wins,
 * otherwise exponential backoff from 500 ms up to 5 s, minus up to 25 % jitter.
 */
export function computeRetryDelay(
	attempt: number,
	retryAfterMs?: number,
	random: () => number = Math.random,
): number {
	if (retryAfterMs !== undefined && retryAfterMs >= 0 && retryAfterMs <= 60_000) {
		return retryAfterMs;
	}
	const base = Math.min(500 * Math.pow(2, attempt), 5_000);
	return Math.round(base * (1 - random() * 0.25));
}

type TransportContext = IExecuteFunctions | ILoadOptionsFunctions;

interface SendOptions {
	itemIndex?: number;
	credentials?: ICredentialDataDecryptedObject;
	method: IHttpRequestMethods;
	// Static routes, so older versions of n8n without requestPath work too.
	path: '/v1/systemone' | '/v1/models';
	body?: SystemOneRequest;
	behavior?: RequestBehaviorOptions;
}

function getCancelSignal(context: TransportContext): AbortSignal | undefined {
	return 'getExecutionCancelSignal' in context ? context.getExecutionCancelSignal() : undefined;
}

// Older n8n-workflow releases lack the exported cancellation helpers.
// Cancellation is never turned into a Continue On Fail item.
export function throwIfExecutionCancelled(context: TransportContext): void {
	if (getCancelSignal(context)?.aborted) {
		throw new NodeOperationError(context.getNode(), 'The execution was canceled');
	}
}

async function sleepUnlessExecutionCancelled(context: TransportContext, ms: number): Promise<void> {
	throwIfExecutionCancelled(context);
	await sleep(ms, getCancelSignal(context));
}

// A gateway error may arrive with HTTP 200. Redact messages before the
// normalizer creates a user-visible error. Preserve valid result fields.
function sanitizeGatewayError(body: unknown, apiKey: string): unknown {
	if (!apiKey) return body;
	const parsed = parseBody(body);
	if (!isPlainObject(parsed) || 'answers' in parsed) return body;
	const safe = sanitizeMessageFields(parsed, apiKey);
	if (parsed.code === 0 && isPlainObject(parsed.data) && isPlainObject(parsed.data.result)) {
		const result = parsed.data.result;
		if (!('answers' in result)) {
			return { ...safe, data: { ...parsed.data, result: sanitizeMessageFields(result, apiKey) } };
		}
	}
	return safe === parsed ? body : safe;
}

function sanitizeMessageFields(
	value: Record<string, unknown>,
	apiKey: string,
): Record<string, unknown> {
	if (!('message' in value || 'detail' in value || 'error' in value)) return value;
	const safe = { ...value };
	for (const field of ['message', 'detail', 'error']) {
		const message = safe[field];
		if (typeof message === 'string') safe[field] = redactSecret(message, apiKey);
	}
	if (isPlainObject(safe.error) && typeof safe.error.message === 'string') {
		safe.error = { ...safe.error, message: redactSecret(safe.error.message, apiKey) };
	}
	return safe;
}

async function send(this: TransportContext, options: SendOptions): Promise<RawSystemOneCall> {
	throwIfExecutionCancelled(this);
	const { timeout, maxRetries } = resolveRequestBehavior(options.behavior);
	const node = this.getNode();
	const credential = node.credentials?.[CREDENTIAL_TYPE];
	// Credential expressions use $json from the item at the supplied index.
	// Bind URL and authentication to this same snapshot, including on retries.
	const data =
		options.credentials ??
		(await this.getCredentials<ICredentialDataDecryptedObject>(CREDENTIAL_TYPE, options.itemIndex));
	const credentialsDecrypted = {
		type: CREDENTIAL_TYPE,
		id: credential?.id ?? '',
		name: credential?.name ?? CREDENTIAL_TYPE,
		data,
	};
	const baseURL = resolveBaseUrl(data);
	const apiKey = getApiKey(data);
	const questions = options.body
		? prepareQuestions(options.body.questions, getProvider(data), options.body.state)
		: undefined;
	const adapted = questions && questions !== options.body?.questions ? { questions } : {};

	const requestOptions: IHttpRequestOptions = {
		method: options.method,
		baseURL,
		url: options.path,
		headers: {
			Accept: 'application/json',
			...(options.body ? { 'Content-Type': 'application/json' } : {}),
		},
		json: true,
		disableFollowRedirect: true,
		timeout,
		// Return non-2xx responses so the status, error body and retry headers can be read.
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
		// A string body keeps keys such as "constructor" that the HTTP client's
		// deep merge of request options would strip.
		...(options.body ? { body: JSON.stringify({ ...options.body, questions }) } : {}),
	};

	for (let attempt = 0; ; attempt++) {
		throwIfExecutionCancelled(this);
		let response: unknown;
		try {
			response = await this.helpers.httpRequestWithAuthentication.call(
				this,
				CREDENTIAL_TYPE,
				requestOptions,
				{ credentialsDecrypted },
			);
		} catch (error) {
			throwIfExecutionCancelled(this);
			const http = getThrownHttpResponse(error);
			if (
				attempt < maxRetries &&
				(http ? isRetryableStatus(http.statusCode) : isRetryableConnectionError(error))
			) {
				await sleepUnlessExecutionCancelled(
					this,
					computeRetryDelay(attempt, getRetryAfterMs(http?.headers)),
				);
				continue;
			}
			throw fromRequestError(node, error, {
				baseUrl: baseURL,
				timeout,
				apiKey,
				itemIndex: options.itemIndex,
			});
		}

		if (!isPlainObject(response) || typeof response.statusCode !== 'number') {
			// Runtime ignored `returnFullResponse`: treat the value as a 2xx body.
			return { body: sanitizeGatewayError(response, apiKey), ...adapted };
		}

		const headers = isPlainObject(response.headers) ? response.headers : {};
		const statusCode = response.statusCode;
		const requestId = redactSecret(getRequestId(headers) ?? '', apiKey);

		if (statusCode >= 200 && statusCode < 300) {
			return {
				body: sanitizeGatewayError(response.body, apiKey),
				statusCode,
				...(requestId ? { requestId } : {}),
				...adapted,
			};
		}

		const retryAfterMs = getRetryAfterMs(headers);
		if (attempt < maxRetries && isRetryableStatus(statusCode)) {
			await sleepUnlessExecutionCancelled(this, computeRetryDelay(attempt, retryAfterMs));
			continue;
		}

		throw createHttpError(node, {
			apiKey,
			itemIndex: options.itemIndex,
			statusCode,
			body: response.body,
			requestId,
			retryAfterMs,
		});
	}
}

export async function systemOneRequest(
	this: TransportContext,
	request: SystemOneRequest,
	options?: RequestBehaviorOptions,
	itemIndex?: number,
): Promise<RawSystemOneCall> {
	return await send.call(this, {
		method: 'POST',
		path: '/v1/systemone',
		body: request,
		behavior: options,
		itemIndex,
	});
}

export async function listModels(
	this: TransportContext,
	options?: RequestBehaviorOptions & { credentials?: ICredentialDataDecryptedObject },
	itemIndex?: number,
): Promise<SystemOneModel[]> {
	const call = await send.call(this, {
		method: 'GET',
		path: '/v1/models',
		behavior: options,
		credentials: options?.credentials,
		itemIndex,
	});
	try {
		return normalizeModelList(call.body);
	} catch (error) {
		throw toNodeError(this.getNode(), error);
	}
}

function findModelArray(body: unknown, depth = 0): unknown[] | undefined {
	if (Array.isArray(body)) return body;
	if (!isPlainObject(body) || depth > 2) return undefined;
	if ((typeof body.code === 'number' && body.code !== 0) || body.error) {
		// Nested gateways can return an empty array alongside an error. Only
		// surface the outer message, which has passed through key redaction.
		const message =
			depth === 0 && typeof body.message === 'string' && body.message ? body.message : undefined;
		const code = typeof body.code === 'number' ? `Gateway code: ${body.code}` : undefined;
		throw new SystemOneProtocolError(
			'The server rejected the request to list models',
			message ? `Provider message: ${message}` : code,
		);
	}
	for (const key of ['models', 'data', 'result', 'items']) {
		const value = body[key];
		if (Array.isArray(value)) return value;
	}
	// Envelopes such as `{ code: 0, data: { models: [...] } }`.
	for (const key of ['data', 'result']) {
		const nested = findModelArray(body[key], depth + 1);
		if (nested) return nested;
	}
	return undefined;
}

// The standard identifies models by `name`, OpenAI style servers by `id`. An
// `id` wins because OpenAI style entries may carry a display `name` as well.
function toModel(entry: unknown): SystemOneModel | undefined {
	if (typeof entry === 'string') {
		const id = entry.trim();
		return id ? { id, data: { name: id } } : undefined;
	}
	if (!isPlainObject(entry)) return undefined;
	for (const key of ['id', 'name', 'model']) {
		const value = entry[key];
		if (typeof value === 'string' && value.trim()) {
			return { id: value.trim(), data: entry as IDataObject };
		}
	}
	return undefined;
}

/**
 * Accepts the standard `{ models: [{ name, ... }] }`, OpenAI style
 * `{ data: [{ id }] }` and bare arrays, also inside a `{ code, data }` envelope.
 */
export function normalizeModelList(body: unknown): SystemOneModel[] {
	const entries = findModelArray(parseBody(body));
	if (!entries) {
		throw new SystemOneProtocolError(
			'Unexpected response from GET /v1/models',
			'Expected a list of models, e.g. { "models": [{ "name": "jev-latest" }] }. Check that the base URL points to a System One compatible server.',
		);
	}
	const seen = new Set<string>();
	const models: SystemOneModel[] = [];
	for (const entry of entries) {
		const model = toModel(entry);
		if (!model || seen.has(model.id)) continue;
		seen.add(model.id);
		models.push(model);
	}
	if (entries.length > 0 && models.length === 0) {
		throw new SystemOneProtocolError('The model list contains no valid model IDs');
	}
	return models;
}

// CredentialTestContext exposes the request-style helper only. It applies n8n's
// egress policy, but this test must supply authentication itself.
export const testDecisionModelApi: ICredentialTestFunction = async function ({ data = {} }) {
	try {
		const baseURL = resolveBaseUrl(data);
		const { request } = this.helpers;
		const response: unknown = await request({
			method: 'GET',
			uri: `${baseURL}/v1/models`,
			headers: authHeaders(getApiKey(data)),
			json: true,
			timeout: 20_000,
			followRedirect: false,
			resolveWithFullResponse: true,
			simple: false,
		});

		if (!isPlainObject(response) || typeof response.statusCode !== 'number') {
			return { status: 'Error', message: 'Unexpected response from the decision model server' };
		}
		const { statusCode, body } = response;
		if (statusCode === 401 || statusCode === 403) {
			return { status: 'Error', message: 'Access denied. Check the API key and its permissions.' };
		}
		if ([404, 405, 501].includes(statusCode) && getProvider(data) === 'custom') {
			return {
				status: 'Error',
				message:
					'Could not verify credentials using GET /v1/models. Check the base URL. Servers without model listings can still be used by entering a model ID.',
			};
		}
		if (statusCode < 200 || statusCode >= 300) {
			return {
				status: 'Error',
				message: `GET /v1/models returned HTTP ${statusCode}. Check the server address.`,
			};
		}
		normalizeModelList(body);
		return { status: 'OK', message: 'Connection successful' };
	} catch (error) {
		return {
			status: 'Error',
			message:
				error instanceof SystemOneProtocolError
					? error.message
					: 'Could not reach the decision model server. Check the base URL and network settings.',
		};
	}
};
