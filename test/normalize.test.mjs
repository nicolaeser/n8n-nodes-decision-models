import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadDist, protocolErrorMatching } from './helpers.mjs';

const { normalizeResponse, unwrapEnvelope } = loadDist('nodes/DecisionModel/shared/normalize');

const QUESTIONS = {
	refund: { type: 'noul', instructions: 'Does the customer ask for a refund?' },
	topic: { type: 'choice', criteria: { billing: null, shipping: null } },
	urgency: { type: 'score', criteria: ['low', 'medium', 'high'] },
};

const RESULT = {
	model: 'jev-latest',
	answers: {
		refund: { type: 'noul', noul: 0.93 },
		topic: {
			type: 'choice',
			choice: 'billing',
			probabilities: { billing: 0.8, shipping: 0.2 },
			confidence: 0.8,
		},
		urgency: {
			type: 'score',
			score: 1.4,
			probabilities: { 0: 0.1, 1: 0.4, 2: 0.5 },
			legend: { 0: 'low', 1: 'medium', 2: 'high' },
			confidence: 0.5,
		},
	},
	usage: { input_tokens: 120, output_tokens: 3 },
};

const clone = (value) => JSON.parse(JSON.stringify(value));

describe('normalizeResponse', () => {
	test('returns a standard result unchanged', () => {
		assert.deepEqual(
			normalizeResponse({ body: clone(RESULT), statusCode: 200 }, QUESTIONS),
			RESULT,
		);
	});

	test('parses JSON text bodies', () => {
		assert.deepEqual(normalizeResponse({ body: JSON.stringify(RESULT) }, QUESTIONS), RESULT);
	});

	test('passes provider extension fields through', () => {
		const body = clone(RESULT);
		body.elapsedMs = 42;
		body.citations = [{ path: 'ticket.text' }];
		body.answers.topic.x_label_mass = 0.97;
		const result = normalizeResponse({ body }, QUESTIONS);
		assert.equal(result.elapsedMs, 42);
		assert.deepEqual(result.citations, [{ path: 'ticket.text' }]);
		assert.equal(result.answers.topic.x_label_mass, 0.97);
	});

	test('unwraps the gateway envelope', () => {
		const body = { code: 0, message: 'ok', data: { result: clone(RESULT), creditsUsed: 1 } };
		assert.deepEqual(normalizeResponse({ body }, QUESTIONS), RESULT);
	});

	test('throws on envelope errors (code !== 0) with the gateway message', () => {
		assert.throws(
			() => normalizeResponse({ body: { code: 1001, message: 'Insufficient credits' } }, QUESTIONS),
			protocolErrorMatching(/Insufficient credits/),
		);
	});

	test('fills an omitted answer type from the question without mutating the response', () => {
		const body = clone(RESULT);
		for (const answer of Object.values(body.answers)) delete answer.type;
		assert.deepEqual(normalizeResponse({ body }, QUESTIONS), RESULT);
		assert.equal(body.answers.refund.type, undefined);
	});

	test('fills a missing usage and score legend', () => {
		const body = clone(RESULT);
		delete body.usage;
		delete body.answers.urgency.legend;
		const result = normalizeResponse({ body }, QUESTIONS);
		assert.deepEqual(result.usage, { input_tokens: null, output_tokens: null });
		assert.deepEqual(result.answers.urgency.legend, { 0: 'low', 1: 'medium', 2: 'high' });
	});

	test('fills a missing model from the request, but keeps the model the provider reports', () => {
		const body = clone(RESULT);
		delete body.model;
		const filled = normalizeResponse({ body }, QUESTIONS, 'jev-latest');
		assert.equal(filled.model, 'jev-latest');
		assert.deepEqual(Object.keys(filled).sort(), ['answers', 'model', 'usage']);

		const reported = normalizeResponse({ body: clone(RESULT) }, QUESTIONS, 'my-alias');
		assert.equal(reported.model, 'jev-latest', 'the provider may resolve an alias');

		assert.throws(
			() => normalizeResponse({ body }, QUESTIONS),
			protocolErrorMatching(/no model name/),
		);
	});

	test('requires non-negative integer token counts when present and preserves usage extensions', () => {
		for (const usage of [
			'none',
			[],
			{ input_tokens: -1 },
			{ output_tokens: 1.5 },
			{ input_tokens: '12' },
			{ output_tokens: Infinity },
		]) {
			assert.throws(
				() => normalizeResponse({ body: { ...RESULT, usage } }, QUESTIONS),
				protocolErrorMatching(/usage/),
			);
		}
		const usage = { input_tokens: 0, cached_tokens: 0 };
		assert.deepEqual(normalizeResponse({ body: { ...RESULT, usage } }, QUESTIONS).usage, {
			...usage,
			output_tokens: null,
		});
	});

	test('rejects unknown answer IDs', () => {
		const body = clone(RESULT);
		body.answers.unrequested = { noul: 1 };
		assert.throws(
			() => normalizeResponse({ body }, QUESTIONS),
			protocolErrorMatching(/unrequested/),
		);
	});

	test('throws when an answer is missing, naming the question and request id', () => {
		const body = clone(RESULT);
		delete body.answers.topic;
		assert.throws(
			() => normalizeResponse({ body, requestId: 'req-1', statusCode: 200 }, QUESTIONS),
			(error) => {
				protocolErrorMatching(/"topic"/)(error);
				assert.match(error.description, /req-1/);
				return true;
			},
		);
	});

	test('throws on malformed answers', () => {
		const cases = [
			['refund', { noul: 'yes' }, /answers\.refund\.noul/],
			['topic', { choice: 1, probabilities: {}, confidence: 1 }, /answers\.topic\.choice/],
			['topic', { choice: 'billing', confidence: 1 }, /answers\.topic\.probabilities/],
			['urgency', { probabilities: {}, confidence: 1 }, /answers\.urgency\.score/],
			['urgency', { score: 1, confidence: 1 }, /answers\.urgency\.probabilities/],
			['topic', { choice: 'billing', probabilities: {} }, /answers\.topic\.confidence/],
			['urgency', { score: 1, probabilities: {} }, /answers\.urgency\.confidence/],
			['refund', { type: 'choice', noul: 0.5 }, /expected type "noul"/],
		];
		for (const [id, answer, pattern] of cases) {
			const body = clone(RESULT);
			body.answers[id] = answer;
			assert.throws(() => normalizeResponse({ body }, QUESTIONS), protocolErrorMatching(pattern));
		}
	});

	test('rejects invalid decision values, labels, distributions and legends', () => {
		const cases = [
			['refund', { noul: -0.1 }, /\.noul/],
			['refund', { noul: 99 }, /\.noul/],
			['refund', { noul: NaN }, /\.noul/],
			['topic', { choice: 'other' }, /\.choice/],
			['topic', { choice: 'constructor' }, /\.choice/],
			['topic', { choice: 'shipping' }, /highest/],
			['topic', { confidence: 1.1 }, /\.confidence/],
			['topic', { probabilities: {} }, /\.probabilities/],
			['topic', { probabilities: { billing: 1, missing: 0 } }, /shipping/],
			['topic', { probabilities: { billing: 1, shipping: 0, extra: 0 } }, /\.probabilities/],
			['topic', { probabilities: { billing: '0.8', shipping: 0.2 } }, /billing/],
			['topic', { probabilities: { billing: 0.2, shipping: 0.2 } }, /sum/],
			['urgency', { score: 2.01 }, /\.score/],
			['urgency', { score: -0.1 }, /\.score/],
			['urgency', { score: 0.1 }, /weighted/],
			['urgency', { confidence: -0.1 }, /\.confidence/],
			['urgency', { probabilities: { 0: 0, 1: 0.2, 3: 0.8 } }, /\.probabilities/],
			['urgency', { probabilities: { 0: -0.1, 1: 1.1, 2: 0 } }, /\.probabilities/],
			['urgency', { probabilities: { 0: 1, 1: 0, 2: null } }, /\.probabilities/],
			['urgency', { legend: {} }, /\.legend/],
			['urgency', { legend: { 0: 'low', 1: 3, 2: 'high' } }, /\.legend/],
		];
		for (const [id, patch, pattern] of cases) {
			const body = clone(RESULT);
			Object.assign(body.answers[id], patch);
			assert.throws(() => normalizeResponse({ body }, QUESTIONS), protocolErrorMatching(pattern));
		}
	});

	test('accepts rounded scores, tied choices and provider-specific confidence', () => {
		const body = clone(RESULT);
		body.answers.urgency.probabilities = { 0: 0.33, 1: 0.33, 2: 0.33 };
		body.answers.urgency.score = 1;
		body.answers.topic.probabilities = { billing: 0.5, shipping: 0.5 };
		body.answers.topic.confidence = 0;
		assert.deepEqual(normalizeResponse({ body }, QUESTIONS), body);
	});

	test('surfaces provider error bodies and rejects non-JSON', () => {
		assert.throws(
			() => normalizeResponse({ body: { error: { message: 'model is loading' } } }, QUESTIONS),
			protocolErrorMatching(/model is loading/),
		);
		assert.throws(
			() => normalizeResponse({ body: '<html>Bad gateway</html>' }, QUESTIONS),
			protocolErrorMatching(/not valid JSON/),
		);
		assert.throws(() => normalizeResponse({ body: '' }, QUESTIONS), protocolErrorMatching(/empty/));
		assert.throws(() => normalizeResponse({ body: [] }, QUESTIONS), protocolErrorMatching(/array/));
	});
});

test('unwrapEnvelope returns results unchanged, even with a code field', () => {
	assert.equal(unwrapEnvelope(RESULT), RESULT);
	const coded = { code: 0, answers: {} };
	assert.equal(unwrapEnvelope(coded), coded);
	assert.throws(
		() => unwrapEnvelope({ code: 0, message: 'ok' }),
		protocolErrorMatching(/no result/),
	);
});
