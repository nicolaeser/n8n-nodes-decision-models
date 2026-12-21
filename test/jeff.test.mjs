import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadDist, protocolErrorMatching } from './helpers.mjs';

const { prepareQuestions } = loadDist('nodes/DecisionModel/shared/jeff');
const { normalizeResponse } = loadDist('nodes/DecisionModel/shared/normalize');

const questions = {
	refund: { type: 'noul', criteria: { true: 'Wants a refund', false: 'All other requests' } },
	topic: { type: 'choice', criteria: { billing: 'Invoices', shipping: null } },
	priority: { type: 'score', instructions: 'How urgent?', criteria: ['low', null, 'high'] },
};

// Same response shape as Gestalt-Lab/jeff scripts/jev_clf_server.py.
const jeffResult = {
	model: 'Qwen/Qwen3-4B-Instruct-2507+Jeff-1',
	latency_ms: 12.3,
	refund: { type: 'noul', noul: 0.94, readout: 'first_token' },
	topic: {
		type: 'choice',
		choice: 'billing',
		probabilities: { billing: 0.7, shipping: 0.3 },
		confidence: 0.7,
		readout: 'first_token',
	},
	priority: {
		type: 'score',
		score: 1.6,
		probabilities: { 0: 0.1, 1: 0.2, 2: 0.7 },
		confidence: 0.7,
		criteria: ['low', '', 'high'],
		readout: 'sequence',
	},
};

describe('provider-specific request preparation', () => {
	test('fills required Jeff instructions, translates Noul keys and keeps score positions', () => {
		const source = structuredClone(questions);
		const prepared = prepareQuestions(source, 'jeff', [
			{ role: 'user', content: 'Please refund me.' },
		]);
		assert.deepEqual(prepared, {
			refund: {
				type: 'noul',
				instructions: '',
				criteria: { yes: 'Wants a refund', no: 'All other requests' },
			},
			topic: { ...questions.topic, instructions: '' },
			priority: { ...questions.priority, criteria: ['low', '', 'high'] },
		});
		assert.deepEqual(source, questions);
	});

	test('rejects IDs that would replace Jeff metadata and unsupported structured entries', () => {
		const failures = [
			[{ model: questions.topic }, /model/],
			[{ latency_ms: questions.refund }, /latency_ms/],
			[
				{ q: { ...questions.refund, instructions: { en: 'Refund?' } } },
				/questions\.q\.instructions/,
			],
			[{ q: { type: 'noul', criteria: { true: ['structured'] } } }, /questions\.q\.criteria\.true/],
			[
				{ q: { type: 'choice', criteria: { topic: { en: 'Billing' } } } },
				/questions\.q\.criteria\.topic/,
			],
			[{ q: { type: 'score', criteria: ['low', { en: 'high' }] } }, /questions\.q\.criteria\[1\]/],
		];
		for (const [input, pattern] of failures) {
			assert.throws(() => prepareQuestions(input, 'jeff'), protocolErrorMatching(pattern));
			assert.deepEqual(prepareQuestions(input, 'custom'), input);
		}
	});

	test('does not silently lose non-message arrays from Jeff state', () => {
		for (const state of [
			['text'],
			[{ text: 'one' }],
			[{ content: 'two' }, null],
			[{ content: '  ' }],
		]) {
			assert.throws(
				() => prepareQuestions(questions, 'jeff', state),
				protocolErrorMatching(/messages/),
			);
			assert.equal(prepareQuestions(questions, 'custom', state), questions);
		}
	});

	test('converts only null score entries for TypeSafe and leaves custom providers unchanged', () => {
		const source = structuredClone(questions);
		source.priority.criteria[0] = { description: 'low' };
		const prepared = prepareQuestions(source, 'typesafe');
		assert.deepEqual(prepared, {
			...source,
			priority: { ...source.priority, criteria: [{ description: 'low' }, '', 'high'] },
		});
		assert.equal(prepareQuestions(source, 'custom'), source);
		assert.equal(source.priority.criteria[1], null);
	});

	test('checks the hosted limits only for TypeSafe', () => {
		const labels = Object.fromEntries(Array.from({ length: 255 }, (_, i) => [String(i), null]));
		const levels = Array.from({ length: 10 }, (_, i) => String(i));
		const choice = { type: 'choice', criteria: labels };
		const score = { type: 'score', criteria: levels };
		assert.doesNotThrow(() => prepareQuestions({ choice, score }, 'typesafe'));
		labels.extra = null;
		levels.push('extra');
		assert.throws(
			() => prepareQuestions({ choice }, 'typesafe'),
			protocolErrorMatching(/255 labels/),
		);
		assert.throws(
			() => prepareQuestions({ score }, 'typesafe'),
			protocolErrorMatching(/10 levels/),
		);
		assert.doesNotThrow(() => prepareQuestions({ choice, score }, 'custom'));
	});
});

describe('Jeff-1 responses', () => {
	test('normalizes a mixed response, retaining metadata, readouts and the actual rubric sent', () => {
		const body = structuredClone(jeffResult);
		const sent = prepareQuestions(questions, 'jeff');
		const normalized = normalizeResponse(
			{ body, questions: sent, statusCode: 200 },
			questions,
			'jeff-1',
		);
		assert.deepEqual(normalized, {
			model: body.model,
			latency_ms: body.latency_ms,
			answers: {
				refund: body.refund,
				topic: body.topic,
				priority: { ...body.priority, legend: { 0: 'low', 1: '', 2: 'high' } },
			},
			usage: { input_tokens: null, output_tokens: null },
		});
		assert.deepEqual(body, jeffResult);
	});

	test('handles a single question even when its ID matches a standard field or prototype key', () => {
		for (const id of [
			'answer',
			'answers',
			'usage',
			'code',
			'__proto__',
			'constructor',
			'prototype',
		]) {
			const body = { model: 'jeff-1', latency_ms: 0, [id]: jeffResult.refund };
			const actual = normalizeResponse({ body }, { [id]: questions.refund });
			assert.deepEqual(actual.answers, { [id]: jeffResult.refund });
			assert.deepEqual(actual.usage, { input_tokens: null, output_tokens: null });
		}
	});

	test('prefers standard nested answers and does not mistake arbitrary JSON for a Jeff result', () => {
		const body = { model: 'm', latency_ms: 1, answers: { answers: jeffResult.refund } };
		assert.deepEqual(
			normalizeResponse({ body }, { answers: questions.refund }).answers,
			body.answers,
		);
		assert.throws(
			() =>
				normalizeResponse(
					{ body: { model: 'm', refund: jeffResult.refund } },
					{ refund: questions.refund },
				),
			protocolErrorMatching(/answers must be an object/),
		);
	});

	test('checks missing and malformed Jeff answers just like standard answers', () => {
		const body = { ...jeffResult, refund: { type: 'noul', noul: 3 } };
		assert.throws(
			() => normalizeResponse({ body }, questions),
			protocolErrorMatching(/refund.noul/),
		);
		delete body.refund;
		assert.throws(
			() => normalizeResponse({ body }, questions),
			protocolErrorMatching(/no answer.*refund/),
		);
	});
});
