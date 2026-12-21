/**
 * Contract tests for the mock System One server itself, so the other tests
 * (and manual testing in n8n) can rely on it behaving like a real server.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startMockServer } from './mock-system-one-server.mjs';

const MODEL = 'jeff-1';

const QUESTIONS = {
	refund: { type: 'noul', instructions: 'Does `ticket.text` ask for a refund?' },
	topic: {
		type: 'choice',
		instructions: 'What is the ticket about?',
		criteria: { billing: 'Invoices and payments', shipping: null, other: null },
	},
	urgency: { type: 'score', criteria: ['Not urgent', 'Somewhat urgent', 'Very urgent'] },
};

async function post(url, body, headers = {}) {
	const response = await fetch(`${url}/v1/systemone`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...headers },
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});
	return { status: response.status, headers: response.headers, body: await response.json() };
}

describe('mock System One server', () => {
	let mock;
	before(async () => {
		mock = await startMockServer({ extensions: true });
	});
	after(() => mock.close());

	test('GET /v1/models returns an OpenAI-style list', async () => {
		const response = await fetch(`${mock.url}/v1/models`);
		const body = await response.json();
		assert.equal(response.status, 200);
		assert.deepEqual(
			body.data.map((m) => m.id),
			['jeff-1', 'jev-latest'],
		);
	});

	test('POST /v1/systemone returns a standard SystemOneResult', async () => {
		const ticket = { ticket: { text: 'I want my money back' } };
		const { status, headers, body } = await post(mock.url, {
			model: MODEL,
			state: ticket,
			questions: QUESTIONS,
		});
		assert.equal(status, 200);
		assert.match(headers.get('x-request-id'), /^mock-\d+$/);
		assert.equal(body.model, MODEL);
		assert.deepEqual(Object.keys(body.answers).sort(), ['refund', 'topic', 'urgency']);
		assert.equal(typeof body.usage.input_tokens, 'number');
		assert.equal(body.usage.output_tokens, 3);

		const { refund, topic, urgency } = body.answers;
		assert.equal(refund.type, 'noul');
		assert.ok(refund.noul > 0 && refund.noul <= 1);
		assert.equal('confidence' in refund, false, 'the standard defines no noul confidence');

		assert.equal(topic.type, 'choice');
		assert.ok(['billing', 'shipping', 'other'].includes(topic.choice));
		assert.equal(topic.confidence, topic.probabilities[topic.choice]);
		assert.ok(Math.abs(Object.values(topic.probabilities).reduce((a, b) => a + b, 0) - 1) < 1e-4);

		assert.equal(urgency.type, 'score');
		assert.deepEqual(urgency.legend, { 0: 'Not urgent', 1: 'Somewhat urgent', 2: 'Very urgent' });
		assert.deepEqual(Object.keys(urgency.probabilities), ['0', '1', '2']);
		assert.ok(urgency.score >= 0 && urgency.score <= 2);

		// extension fields (EXTENSIONS=1)
		assert.equal(typeof body.elapsedMs, 'number');
		assert.equal(typeof topic.x_label_mass, 'number');

		// deterministic
		const again = await post(mock.url, { model: MODEL, state: ticket, questions: QUESTIONS });
		assert.deepEqual(again.body.answers, body.answers);
	});

	test('accepts string and array state', async () => {
		for (const state of ['plain text', ['a', { b: 1 }]]) {
			const { status } = await post(mock.url, { model: MODEL, state, questions: QUESTIONS });
			assert.equal(status, 200);
		}
	});

	test('rejects invalid requests with 422 naming the field', async () => {
		const cases = [
			[{ state: 'x', questions: QUESTIONS }, 'model'],
			[{ model: MODEL, questions: QUESTIONS }, 'state'],
			[{ model: MODEL, state: null, questions: QUESTIONS }, 'state'],
			[{ model: MODEL, state: 'x', questions: {} }, 'questions'],
			[{ model: MODEL, state: 'x', questions: { q: { type: 'noul' } } }, 'questions.q'],
			[
				{ model: MODEL, state: 'x', questions: { q: { type: 'choice', criteria: {} } } },
				'questions.q.criteria',
			],
			[
				{ model: MODEL, state: 'x', questions: { q: { type: 'score', criteria: ['only'] } } },
				'questions.q.criteria',
			],
			[
				{ model: MODEL, state: 'x', questions: { q: { type: 'box', criteria: {} } } },
				'questions.q.type',
			],
		];
		for (const [body, param] of cases) {
			const response = await post(mock.url, body);
			assert.equal(response.status, 422, JSON.stringify(body));
			assert.equal(response.body.error.param, param);
		}
	});

	test('accepts null score levels and structured entries, as the SDK types allow', async () => {
		const { status, body } = await post(mock.url, {
			model: MODEL,
			state: 'x',
			questions: {
				q: { type: 'score', criteria: ['low', null, { level: 'high', weight: 3 }] },
				t: { type: 'choice', criteria: { a: [1, true, null], b: null } },
			},
		});
		assert.equal(status, 200);
		assert.deepEqual(body.answers.q.legend, { 0: 'low', 1: null, 2: { level: 'high', weight: 3 } });
	});

	test('noul with criteria only is valid', async () => {
		const { status, body } = await post(mock.url, {
			model: MODEL,
			state: 'x',
			questions: { q: { type: 'noul', criteria: { true: 'Spam', false: null } } },
		});
		assert.equal(status, 200);
		assert.equal(typeof body.answers.q.noul, 'number');
	});

	test('unknown model -> 404, invalid JSON -> 400', async () => {
		const unknown = await post(mock.url, { model: 'nope', state: 'x', questions: QUESTIONS });
		assert.equal(unknown.status, 404);
		assert.equal(unknown.body.error.code, 'model_not_found');
		const invalid = await post(mock.url, '{not json');
		assert.equal(invalid.status, 400);
	});

	test('special state text simulates provider errors', async () => {
		for (const [marker, status] of [
			['__error_422__', 422],
			['__error_429__', 429],
			['__error_503__', 503],
			['__error_529__', 529],
		]) {
			const response = await post(mock.url, { model: MODEL, state: marker, questions: QUESTIONS });
			assert.equal(response.status, status);
			assert.equal(response.headers.get('retry-after'), '0');
			assert.equal(typeof response.body.error.message, 'string');
		}
	});

	test('__flaky_n__ fails n times, then succeeds', async () => {
		const body = { model: MODEL, state: 'flaky __flaky_2__', questions: QUESTIONS };
		assert.equal((await post(mock.url, body)).status, 529);
		assert.equal((await post(mock.url, body)).status, 529);
		assert.equal((await post(mock.url, body)).status, 200);
	});
});

describe('mock System One server (ENVELOPE + REQUIRE_KEY)', () => {
	let mock;
	before(async () => {
		mock = await startMockServer({ envelope: true, requireKey: 'secret' });
	});
	after(() => mock.close());

	test('requires the bearer key on /v1 endpoints only', async () => {
		assert.equal((await fetch(`${mock.url}/health`)).status, 200);
		assert.equal((await fetch(`${mock.url}/v1/models`)).status, 401);
		const wrong = await post(
			mock.url,
			{ model: MODEL, state: 'x', questions: QUESTIONS },
			{
				authorization: 'Bearer wrong',
			},
		);
		assert.equal(wrong.status, 401);
		assert.equal(wrong.body.error.code, 'invalid_api_key');
	});

	test('wraps results in the gateway envelope', async () => {
		const { status, body } = await post(
			mock.url,
			{ model: MODEL, state: 'x', questions: QUESTIONS },
			{ authorization: 'Bearer secret' },
		);
		assert.equal(status, 200);
		assert.equal(body.code, 0);
		assert.equal(body.message, 'ok');
		assert.equal(body.data.result.model, MODEL);
		assert.deepEqual(Object.keys(body.data.result.answers).sort(), ['refund', 'topic', 'urgency']);
	});

	test('envelope errors use a non-zero code', async () => {
		const { status, body } = await post(
			mock.url,
			{ model: MODEL, state: '__envelope_error__', questions: QUESTIONS },
			{ authorization: 'Bearer secret' },
		);
		assert.equal(status, 200);
		assert.equal(body.code, 1001);
	});
});
