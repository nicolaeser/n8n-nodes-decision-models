import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadDist, TEST_NODE } from './helpers.mjs';

const { NodeApiError } = createRequire(import.meta.url)('n8n-workflow');

const errors = loadDist('nodes/DecisionModel/shared/errors');
const { SystemOneProtocolError } = loadDist('nodes/DecisionModel/shared/types');

describe('retry helpers', () => {
	test('isRetryableStatus covers 408, 429 and every 5xx, like the TypeSafe SDK', () => {
		for (const status of [408, 429, 500, 501, 502, 503, 504, 520, 529, 599]) {
			assert.equal(errors.isRetryableStatus(status), true, String(status));
		}
		for (const status of [undefined, 200, 400, 401, 403, 404, 409, 422, 600]) {
			assert.equal(errors.isRetryableStatus(status), false, String(status));
		}
	});

	test('parseRetryAfter handles seconds and HTTP dates', () => {
		const now = Date.parse('2026-01-01T00:00:00Z');
		assert.equal(errors.parseRetryAfter('3', now), 3000);
		assert.equal(errors.parseRetryAfter('1.5', now), 1500);
		assert.equal(errors.parseRetryAfter('0', now), 0);
		assert.equal(errors.parseRetryAfter(['2'], now), 2000);
		assert.equal(errors.parseRetryAfter('3600', now), 3_600_000);
		assert.equal(errors.parseRetryAfter('Thu, 01 Jan 2026 00:00:05 GMT', now), 5000);
		assert.equal(errors.parseRetryAfter('Wed, 31 Dec 2025 00:00:00 GMT', now), 0);
		assert.equal(errors.parseRetryAfter('-1', now), undefined);
		assert.equal(errors.parseRetryAfter(undefined, now), undefined);
		assert.equal(errors.parseRetryAfter('', now), undefined);
		assert.equal(errors.parseRetryAfter('soon', now), undefined);
	});

	test('parseRetryAfterMs and getRetryAfterMs (retry-after-ms wins)', () => {
		assert.equal(errors.parseRetryAfterMs('250'), 250);
		assert.equal(errors.parseRetryAfterMs('abc'), undefined);
		assert.equal(errors.parseRetryAfterMs(''), undefined);
		assert.equal(errors.getRetryAfterMs({ 'Retry-After-Ms': '250', 'retry-after': '9' }), 250);
		assert.equal(errors.getRetryAfterMs({ 'Retry-After': '9' }), 9000);
		assert.equal(errors.getRetryAfterMs({}), undefined);
		assert.equal(errors.getRetryAfterMs(undefined), undefined);
	});

	test('connection errors', () => {
		const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8079'), {
			code: 'ECONNREFUSED',
		});
		assert.equal(errors.getConnectionErrorCode(refused), 'ECONNREFUSED');
		assert.equal(errors.isRetryableConnectionError(refused), true);
		const dns = Object.assign(new Error('getaddrinfo ENOTFOUND nope'), { code: 'ENOTFOUND' });
		assert.equal(errors.isRetryableConnectionError(dns), false);
		assert.equal(
			errors.getConnectionErrorCode(new Error('timeout of 100ms exceeded')),
			'ECONNABORTED',
		);
	});
});

describe('provider error bodies', () => {
	test('extracts top-level and nested messages and codes', () => {
		assert.equal(errors.extractProviderErrorMessage({ error: 'Bad key' }), 'Bad key');
		assert.equal(errors.extractProviderErrorMessage({ message: 'Unknown model' }), 'Unknown model');
		assert.equal(
			errors.extractProviderErrorMessage({ error: { message: 'Overloaded', code: 'overloaded' } }),
			'Overloaded',
		);
		assert.equal(
			errors.extractProviderErrorMessage('{"error":{"message":"from text"}}'),
			'from text',
		);
		assert.equal(errors.extractProviderErrorMessage('<html>502</html>'), undefined);
		assert.equal(
			errors.extractProviderErrorCode({ error: { message: 'x', code: 'decision_refused' } }),
			'decision_refused',
		);
		assert.equal(errors.extractProviderErrorCode({ code: 'rate_limited' }), 'rate_limited');
	});

	test('FastAPI-style validation details keep the field path', () => {
		const message = errors.extractProviderErrorMessage({
			detail: [{ loc: ['body', 'questions', 'q', 'criteria'], msg: 'field required' }],
		});
		assert.match(message, /criteria/);
		assert.match(message, /field required/);
	});

	test('getRequestId reads x-typesafe-request-id, then x-request-id', () => {
		assert.equal(errors.getRequestId({ 'X-Request-Id': 'a' }), 'a');
		assert.equal(errors.getRequestId({ 'x-typesafe-request-id': 'b' }), 'b');
		assert.equal(errors.getRequestId({ 'x-request-id': 'a', 'X-TypeSafe-Request-Id': 'b' }), 'b');
		assert.equal(errors.getRequestId(undefined), undefined);
	});
});

describe('n8n error conversion', () => {
	test('createHttpError includes the provider message, code and request id', () => {
		const error = errors.createHttpError(TEST_NODE, {
			statusCode: 422,
			body: { error: { message: 'The model refused to decide', code: 'decision_refused' } },
			requestId: 'req-42',
			itemIndex: 3,
		});
		assert.equal(error.name, 'NodeApiError');
		assert.equal(error.httpCode, '422');
		assert.match(error.description, /The model refused to decide/);
		assert.match(error.description, /req-42/);
		assert.equal(error.context.itemIndex, 3);
	});

	test('describeHttpError maps statuses and provider codes to messages and failure causes', () => {
		const describe = (statusCode, body) =>
			errors.describeHttpError({ statusCode, body, retryAfterMs: 1000 });
		assert.deepEqual(describe(401).failure, { cause: 'credential-invalid' });
		assert.deepEqual(describe(404).failure, { cause: 'configuration-invalid' });
		assert.deepEqual(describe(429).failure, { cause: 'rate-limited', retryAfterMs: 1000 });
		assert.deepEqual(describe(599).failure, {
			cause: 'temporarily-unavailable',
			retryAfterMs: 1000,
		});
		assert.match(describe(599).message, /HTTP 599/);
		assert.equal(describe(418).failure, undefined);
		assert.match(describe(418).message, /rejected the request \(HTTP 418\)/);
		const refused = describe(503, { error: 'decision_refused' });
		assert.match(refused.message, /refused/);
		assert.equal(refused.failure, undefined);
	});

	test('toNodeError converts protocol errors into NodeOperationError with the item index', () => {
		const error = errors.toNodeError(
			TEST_NODE,
			new SystemOneProtocolError('Invalid question', 'details'),
			2,
		);
		assert.equal(error.name, 'NodeOperationError');
		assert.equal(error.message, 'Invalid question');
		assert.equal(error.description, 'details');
		assert.equal(error.context.itemIndex, 2);
	});

	test('toNodeError keeps existing node errors and fills the item index', () => {
		const original = errors.createHttpError(TEST_NODE, { statusCode: 401 });
		const converted = errors.toNodeError(TEST_NODE, original, 5);
		assert.equal(converted, original);
		assert.equal(converted.context.itemIndex, 5);
	});

	test('toNodeError maps axios-style HTTP errors and connection errors', () => {
		const http = errors.toNodeError(
			TEST_NODE,
			Object.assign(new Error('Request failed with status code 429'), {
				response: {
					status: 429,
					data: { message: 'Slow down' },
					headers: { 'x-request-id': 'r1' },
				},
			}),
			0,
		);
		assert.equal(http.name, 'NodeApiError');
		assert.equal(http.httpCode, '429');
		assert.match(http.description, /Slow down/);

		const refused = errors.toNodeError(
			TEST_NODE,
			Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
			0,
		);
		assert.equal(refused.name, 'NodeApiError');
		assert.match(refused.message, /connect/i);
	});

	test('errors wrapped by n8n-core are still recognised', () => {
		// n8n-core wraps whatever the request throws: `new NodeApiError(node, error)`.
		const wrapped = new NodeApiError(
			TEST_NODE,
			Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8079'), { code: 'ECONNREFUSED' }),
		);
		assert.equal(errors.getConnectionErrorCode(wrapped), 'ECONNREFUSED');
		assert.equal(errors.isRetryableConnectionError(wrapped), true);
		const friendly = errors.fromRequestError(TEST_NODE, wrapped, {
			baseUrl: 'http://127.0.0.1:8079',
		});
		assert.match(friendly.message, /Could not connect .* at http:\/\/127\.0\.0\.1:8079/);
	});

	test('getHttpStatus reads the status of HTTP errors only', () => {
		assert.equal(errors.getHttpStatus(errors.createHttpError(TEST_NODE, { statusCode: 404 })), 404);
		assert.equal(
			errors.getHttpStatus(errors.createConnectionError(TEST_NODE, 'ECONNREFUSED')),
			undefined,
		);
		assert.equal(errors.getHttpStatus(new Error('x')), undefined);
	});
});

describe('safe error details', () => {
	test('redacts the full API key before truncating a provider error message', () => {
		const apiKey = 'example-key';
		const error = errors.createHttpError(TEST_NODE, {
			statusCode: 401,
			body: { message: 'x'.repeat(992) + apiKey },
			apiKey,
		});
		assert.doesNotMatch(error.description, /example/);
	});

	test('connection errors include only the server origin', () => {
		const error = errors.createConnectionError(TEST_NODE, 'ECONNREFUSED', {
			baseUrl: 'https://user:example-key@host.test:9000/private-path?other-secret',
		});
		assert.match(error.message, /https:\/\/host\.test:9000$/);
		assert.doesNotMatch(JSON.stringify(error), /example-key|private-path|other-secret/);
	});
	test('HTTP helpers cannot leak request headers or echoed API keys via errors', () => {
		const apiKey = 'example-key';
		const raw = Object.assign(new Error(`Error while using ${apiKey}`), {
			config: { headers: { Authorization: `Bearer ${apiKey}` } },
		});
		for (const error of [
			errors.fromRequestError(TEST_NODE, raw, { apiKey }),
			errors.fromRequestError(
				TEST_NODE,
				{
					response: {
						status: 401,
						data: { error: { message: 'Bad key example-key' }, metadata: 'private-field' },
						headers: { 'x-request-id': 'example-key' },
					},
				},
				{ apiKey },
			),
		]) {
			assert.doesNotMatch(error.message, /example-key/);
			assert.doesNotMatch(JSON.stringify(error), /example-key|private-field/);
		}
	});
});
