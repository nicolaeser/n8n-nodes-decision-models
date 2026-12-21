import type { Failure, INode, JsonObject } from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';

import { SystemOneProtocolError } from './types';
import { isPlainObject } from './validate';

type UnknownRecord = Record<string, unknown>;

const RETRYABLE_CONNECTION_CODES = [
	'ECONNREFUSED',
	'ECONNRESET',
	'ECONNABORTED',
	'ETIMEDOUT',
	'ESOCKETTIMEDOUT',
	'EPIPE',
	'EAI_AGAIN',
	'EHOSTUNREACH',
	'ENETUNREACH',
	'ENETDOWN',
	'UND_ERR_SOCKET',
	'UND_ERR_CONNECT_TIMEOUT',
];

const KNOWN_CONNECTION_CODES = [
	...RETRYABLE_CONNECTION_CODES,
	'ENOTFOUND',
	'EADDRNOTAVAIL',
	'ERR_INVALID_URL',
];

const TIMEOUT_CODES = ['ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'];

/** 408, 429 and every 5xx (including 529): the set the TypeSafe SDK retries. */
export function isRetryableStatus(statusCode: number | undefined): boolean {
	if (statusCode === undefined) return false;
	return statusCode === 408 || statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
}

function firstHeaderValue(value: unknown): unknown {
	return Array.isArray(value) ? (value[0] as unknown) : value;
}

/** `Retry-After` in seconds or as an HTTP date, in milliseconds. */
export function parseRetryAfter(value: unknown, now: number = Date.now()): number | undefined {
	const raw = firstHeaderValue(value);
	if (typeof raw === 'number') {
		return Number.isFinite(raw) && raw >= 0 ? Math.round(raw * 1000) : undefined;
	}
	if (typeof raw !== 'string' || !raw.trim()) return undefined;
	const seconds = Number(raw);
	if (Number.isFinite(seconds)) return seconds >= 0 ? Math.round(seconds * 1000) : undefined;
	const date = Date.parse(raw.trim());
	return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export function parseRetryAfterMs(value: unknown): number | undefined {
	const raw = firstHeaderValue(value);
	const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
	const milliseconds = text === '' ? NaN : Number(text);
	return Number.isFinite(milliseconds) && milliseconds >= 0 ? Math.round(milliseconds) : undefined;
}

/** Parses text or Buffer bodies holding a JSON object or array; returns anything else unchanged. */
export function parseBody(body: unknown): unknown {
	if (Buffer.isBuffer(body)) return parseBody(body.toString('utf8'));
	if (typeof body !== 'string') return body;
	const text = body.trim();
	if (!text.startsWith('{') && !text.startsWith('[')) return body;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return body;
	}
}

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value === 'string') return value.trim() || undefined;
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	return undefined;
}

/** Formats a validation location like `['body', 'questions', 'q1', 'criteria']`. */
function formatLocation(value: unknown): string | undefined {
	if (!Array.isArray(value)) return nonEmptyString(value);
	const parts = value
		.filter((part) => typeof part === 'string' || typeof part === 'number')
		.map(String)
		.filter((part, index) => !(index === 0 && part === 'body'));
	return parts.length ? parts.join('.') : undefined;
}

function locationOf(record: UnknownRecord): string | undefined {
	return (
		formatLocation(record.loc) ??
		formatLocation(record.path) ??
		formatLocation(record.field) ??
		formatLocation(record.param)
	);
}

function formatIssues(value: unknown): string | undefined {
	if (!Array.isArray(value)) return undefined;
	const issues = value
		.map((issue: unknown) => {
			if (!isPlainObject(issue)) return nonEmptyString(issue);
			const message =
				nonEmptyString(issue.msg) ?? nonEmptyString(issue.message) ?? nonEmptyString(issue.detail);
			const location = locationOf(issue);
			return message && location ? `${location}: ${message}` : (message ?? location);
		})
		.filter((issue): issue is string => issue !== undefined);
	return issues.length ? issues.join('; ') : undefined;
}

function messageFromRecord(record: UnknownRecord): string | undefined {
	const nested = record.error;
	if (isPlainObject(nested)) {
		const nestedMessage = messageFromRecord(nested);
		if (nestedMessage) return nestedMessage;
	}
	const direct =
		nonEmptyString(record.message) ??
		nonEmptyString(record.detail) ??
		formatIssues(record.detail) ??
		nonEmptyString(nested) ??
		formatIssues(record.errors) ??
		nonEmptyString(record.error_description) ??
		nonEmptyString(record.title);
	if (!direct) return undefined;
	const location = locationOf(record);
	return location && !direct.includes(location) ? `${location}: ${direct}` : direct;
}

/**
 * The provider's error message: top-level or nested (`error.message`) fields,
 * FastAPI validation lists (`detail: [{ loc, msg }]`) or `errors: [...]`.
 */
export function extractProviderErrorMessage(body: unknown, apiKey?: string): string | undefined {
	const parsed = parseBody(body);
	let message: string | undefined;
	if (isPlainObject(parsed)) message = messageFromRecord(parsed);
	else if (Array.isArray(parsed)) message = formatIssues(parsed);
	// Do not surface HTML error pages from proxies.
	else if (typeof parsed === 'string' && !parsed.trim().startsWith('<')) {
		message = parsed.trim() || undefined;
	}
	if (message === undefined) return undefined;
	// Redact before truncating so a partial key cannot survive at the cut.
	const safe = redactSecret(message, apiKey);
	return safe.length > 1000 ? `${safe.slice(0, 1000)}…` : safe;
}

/** Machine readable code such as `decision_refused`. */
export function extractProviderErrorCode(body: unknown): string | undefined {
	const parsed = parseBody(body);
	if (!isPlainObject(parsed)) return undefined;
	if (isPlainObject(parsed.error)) {
		const nested = nonEmptyString(parsed.error.code) ?? nonEmptyString(parsed.error.type);
		if (nested) return nested;
	}
	const code = nonEmptyString(parsed.code);
	if (code && code !== '0') return code;
	// `{ "error": "decision_refused", "message": "..." }`
	if (typeof parsed.error === 'string' && /^[a-z0-9_.-]+$/i.test(parsed.error.trim())) {
		return parsed.error.trim();
	}
	return undefined;
}

interface StatusInfo {
	message: string;
	hint?: string;
	cause?:
		| 'credential-invalid'
		| 'configuration-invalid'
		| 'rate-limited'
		| 'temporarily-unavailable';
}

const REFUSED: StatusInfo = {
	message: 'The decision model refused to answer',
	hint: 'The model declined this decision. Check the state and questions, or use a different model.',
};

const STATUS_INFO: Partial<Record<number, StatusInfo>> = {
	400: {
		message: 'Bad request - the decision model rejected the request',
		hint: 'Check the model ID, the state and the question definitions.',
	},
	401: {
		message: 'Invalid API key - authorization with the decision model server failed',
		hint: 'Check the API key in the Decision Model API credential.',
		cause: 'credential-invalid',
	},
	403: {
		message: 'Forbidden - the API key has no access to this model or endpoint',
		hint: 'Check the API key and that your account can use the selected model.',
		cause: 'credential-invalid',
	},
	404: {
		message: 'Not found - unknown model or wrong base URL',
		hint: 'Check the model ID, and that the credential base URL is the server origin without /v1 (the node appends /v1/systemone and /v1/models).',
		cause: 'configuration-invalid',
	},
	408: {
		message: 'Request timeout - the decision model server timed out',
		cause: 'temporarily-unavailable',
	},
	409: {
		message: 'Conflict - the decision model server could not process the request right now',
		cause: 'temporarily-unavailable',
	},
	413: {
		message: 'Request too large for the decision model server',
		hint: 'Reduce the size of the state or the number of questions.',
	},
	422: {
		message: 'Validation failed - the decision model server rejected the request',
		hint: 'Check the field named in the provider message.',
	},
	429: {
		message: 'Rate limited - too many requests to the decision model server',
		hint: 'Lower the concurrency or increase the max retries in the node options.',
		cause: 'rate-limited',
	},
	500: {
		message: 'The decision model server failed to process the request',
		cause: 'temporarily-unavailable',
	},
	502: {
		message: 'Bad gateway - the decision model server could not be reached through its gateway',
		cause: 'temporarily-unavailable',
	},
	503: {
		message: 'Service unavailable - no worker is available for this model',
		hint: 'Try again later or check that the model is deployed on the server.',
		cause: 'temporarily-unavailable',
	},
	504: {
		message: 'Deadline exceeded - the decision model did not answer in time',
		hint: 'Try again later, reduce the size of the state or increase the timeout in the node options.',
		cause: 'temporarily-unavailable',
	},
	529: {
		message: 'The decision model server is overloaded',
		hint: 'Try again later or lower the concurrency in the node options.',
		cause: 'temporarily-unavailable',
	},
};

function statusInfo(statusCode: number, providerCode: string | undefined): StatusInfo {
	if (providerCode === 'decision_refused') return REFUSED;
	return (
		STATUS_INFO[statusCode] ??
		(statusCode >= 500
			? {
					message: `The decision model server could not process the request (HTTP ${statusCode})`,
					cause: 'temporarily-unavailable',
				}
			: { message: `The decision model server rejected the request (HTTP ${statusCode})` })
	);
}

export function redactSecret(text: string, apiKey?: string): string {
	return apiKey ? text.split(apiKey).join('[redacted]') : text;
}

interface HttpErrorDetails {
	apiKey?: string;
	statusCode: number;
	body?: unknown;
	requestId?: string;
	retryAfterMs?: number;
	itemIndex?: number;
}

export function describeHttpError(details: HttpErrorDetails): {
	message: string;
	description: string | undefined;
	failure?: Failure;
} {
	const providerMessage = extractProviderErrorMessage(details.body, details.apiKey);
	const providerCode = extractProviderErrorCode(details.body);
	const { message, hint, cause } = statusInfo(details.statusCode, providerCode);
	const parts: string[] = [];
	if (providerMessage) {
		const codeSuffix =
			providerCode && !providerMessage.includes(providerCode) ? ` (${providerCode})` : '';
		parts.push(`Provider message: ${providerMessage}${codeSuffix}`);
	} else if (providerCode) {
		parts.push(`Provider code: ${providerCode}`);
	}
	if (hint) parts.push(hint);
	if (details.requestId) parts.push(`Request ID: ${details.requestId}`);
	let failure: Failure | undefined;
	if (cause === 'credential-invalid' || cause === 'configuration-invalid') failure = { cause };
	else if (cause) failure = { cause, retryAfterMs: details.retryAfterMs };
	return {
		message,
		description: parts.length ? redactSecret(parts.join('\n'), details.apiKey) : undefined,
		failure,
	};
}

export function createHttpError(node: INode, details: HttpErrorDetails): NodeApiError {
	const { message, description, failure } = describeHttpError(details);
	const errorResponse: JsonObject = { message, httpCode: String(details.statusCode) };
	// Never attach raw error bodies. A gateway may echo the request or its headers.
	if (details.requestId) errorResponse.requestId = redactSecret(details.requestId, details.apiKey);
	return new NodeApiError(node, errorResponse, {
		message,
		description,
		httpCode: String(details.statusCode),
		itemIndex: details.itemIndex,
		...(failure ? { failure } : {}),
	});
}

function getProp(value: unknown, key: string): unknown {
	return isPlainObject(value) || value instanceof Error
		? (value as unknown as UnknownRecord)[key]
		: undefined;
}

/** `error`, `error.cause`, `error.cause.cause`, ... (bounded). */
function errorChain(error: unknown): unknown[] {
	const chain: unknown[] = [];
	let current: unknown = error;
	for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth++) {
		if (chain.includes(current)) break;
		chain.push(current);
		current = getProp(current, 'cause') ?? getProp(current, 'reason');
	}
	return chain;
}

export function getConnectionErrorCode(error: unknown): string | undefined {
	const chain = errorChain(error);
	for (const entry of chain) {
		for (const key of ['code', 'httpCode', 'errno']) {
			const value = getProp(entry, key);
			if (typeof value === 'string' && KNOWN_CONNECTION_CODES.includes(value.toUpperCase())) {
				return value.toUpperCase();
			}
		}
	}
	for (const entry of chain) {
		const message = getProp(entry, 'message');
		if (typeof message !== 'string') continue;
		const match = KNOWN_CONNECTION_CODES.find((code) => message.toUpperCase().includes(code));
		if (match) return match;
		if (/timeout of \d+ms exceeded/i.test(message)) return 'ECONNABORTED';
	}
	return undefined;
}

export function isRetryableConnectionError(error: unknown): boolean {
	const code = getConnectionErrorCode(error);
	return code !== undefined && RETRYABLE_CONNECTION_CODES.includes(code);
}

/** The HTTP response on a thrown error (axios style or wrapped by n8n), if any. */
export function getThrownHttpResponse(
	error: unknown,
): { statusCode: number; body?: unknown; headers?: UnknownRecord } | undefined {
	const chain = errorChain(error);
	for (const entry of chain) {
		const response = getProp(entry, 'response');
		if (isPlainObject(response)) {
			const status = response.status ?? response.statusCode;
			if (typeof status === 'number' && status >= 400) {
				const headers = isPlainObject(response.headers) ? response.headers : undefined;
				return { statusCode: status, body: response.data ?? response.body, headers };
			}
		}
	}
	for (const entry of chain) {
		for (const key of ['httpCode', 'statusCode', 'status']) {
			const value = getProp(entry, key);
			const status = typeof value === 'string' ? Number(value) : value;
			if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600) {
				const body =
					getProp(getProp(entry, 'context'), 'data') ??
					getProp(getProp(entry, 'errorResponse'), 'body') ??
					getProp(entry, 'error');
				return { statusCode: status, body };
			}
		}
	}
	return undefined;
}

interface RequestErrorContext {
	apiKey?: string;
	baseUrl?: string;
	timeout?: number;
	itemIndex?: number;
}

export function createConnectionError(
	node: INode,
	code: string,
	context: RequestErrorContext = {},
): NodeApiError {
	const target =
		context.baseUrl && URL.canParse(context.baseUrl)
			? ` at ${new URL(context.baseUrl).origin}`
			: '';
	let message: string;
	let hint: string;
	if (TIMEOUT_CODES.includes(code)) {
		const after = context.timeout ? ` within ${context.timeout} ms` : ' in time';
		message = `The decision model server${target} did not respond${after}`;
		hint = 'Increase the timeout in the node options or try again later.';
	} else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
		message = `Could not resolve the decision model server${target}`;
		hint = 'Check the base URL in the Decision Model API credential.';
	} else if (code === 'ERR_INVALID_URL') {
		message = 'The base URL of the decision model server is invalid';
		hint =
			'Check the base URL in the Decision Model API credential, e.g. https://decisions.example.com';
	} else {
		message = `Could not connect to the decision model server${target}`;
		hint =
			'Check that the server is running and reachable from n8n and that the base URL in the Decision Model API credential is correct. A local Jeff-1 server listens on http://127.0.0.1:8079 by default.';
	}
	return new NodeApiError(
		node,
		{ message },
		{
			message,
			description: `${hint}\nConnection code: ${code}`,
			itemIndex: context.itemIndex,
			failure: { cause: 'temporarily-unavailable' },
		},
	);
}

function readHeader(headers: UnknownRecord | undefined, name: string): unknown {
	if (!headers) return undefined;
	const key = Object.keys(headers).find((header) => header.toLowerCase() === name);
	return key === undefined ? undefined : firstHeaderValue(headers[key]);
}

/** `x-typesafe-request-id` (read by the TypeSafe SDK) or the generic `x-request-id`. */
export function getRequestId(headers: UnknownRecord | undefined): string | undefined {
	for (const name of ['x-typesafe-request-id', 'x-request-id']) {
		const value = readHeader(headers, name);
		if (typeof value === 'string' && value.trim()) return value.trim();
	}
	return undefined;
}

export function getRetryAfterMs(headers: UnknownRecord | undefined): number | undefined {
	return (
		parseRetryAfterMs(readHeader(headers, 'retry-after-ms')) ??
		parseRetryAfter(readHeader(headers, 'retry-after'))
	);
}

export function fromRequestError(
	node: INode,
	error: unknown,
	context: RequestErrorContext = {},
): NodeApiError | NodeOperationError {
	const response = getThrownHttpResponse(error);
	if (response) {
		return createHttpError(node, {
			statusCode: response.statusCode,
			apiKey: context.apiKey,
			body: response.body,
			requestId: getRequestId(response.headers),
			retryAfterMs: getRetryAfterMs(response.headers),
			itemIndex: context.itemIndex,
		});
	}
	const code = getConnectionErrorCode(error);
	if (code) return createConnectionError(node, code, context);
	// Do not attach the original error: it can hold the request configuration,
	// complete with its authentication headers.
	const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
	return new NodeOperationError(
		node,
		redactSecret(message, context.apiKey) ||
			'The request to the decision model server did not complete',
		{ itemIndex: context.itemIndex },
	);
}

export function toNodeError(
	node: INode,
	error: unknown,
	itemIndex?: number,
): NodeApiError | NodeOperationError {
	if (error instanceof NodeApiError || error instanceof NodeOperationError) {
		if (itemIndex !== undefined && error.context.itemIndex === undefined) {
			error.context.itemIndex = itemIndex;
		}
		return error;
	}
	if (error instanceof SystemOneProtocolError) {
		return new NodeOperationError(node, error.message, {
			description: error.description,
			itemIndex,
		});
	}
	return fromRequestError(node, error, { itemIndex });
}

export function getHttpStatus(error: unknown): number | undefined {
	if (!(error instanceof NodeApiError) || !error.httpCode) return undefined;
	const status = Number(error.httpCode);
	return Number.isInteger(status) ? status : undefined;
}
