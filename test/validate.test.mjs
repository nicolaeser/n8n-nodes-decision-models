import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadDist, protocolErrorMatching } from './helpers.mjs';

const { validateQuestions, parseQuestionsJson, questionPath, isEntry, hasEntryContent } = loadDist(
	'nodes/DecisionModel/shared/validate',
);

describe('validateQuestions', () => {
	test('accepts the three standard question types', () => {
		assert.doesNotThrow(() =>
			validateQuestions({
				refund: { type: 'noul', instructions: 'Does `ticket.text` ask for a refund?' },
				spam: { type: 'noul', criteria: { true: 'Unsolicited advertising' } },
				topic: {
					type: 'choice',
					instructions: { task: 'Pick the topic' },
					criteria: { billing: 'Invoices', shipping: null },
				},
				urgency: { type: 'score', criteria: ['low', { level: 'high' }] },
			}),
		);
	});

	test('rejects an empty map', () => {
		assert.throws(() => validateQuestions({}), protocolErrorMatching(/at least one question/));
	});

	test('rejects unsupported types, including box', () => {
		assert.throws(
			() => validateQuestions({ q: { type: 'box', criteria: {} } }),
			(error) => {
				protocolErrorMatching(/questions\.q\.type/)(error);
				assert.match(error.description, /box/);
				return true;
			},
		);
		assert.throws(() => validateQuestions({ q: {} }), protocolErrorMatching(/questions\.q\.type/));
	});

	test('noul needs instructions or at least one criteria outcome', () => {
		assert.throws(
			() => validateQuestions({ q: { type: 'noul' } }),
			protocolErrorMatching(/questions\.q/),
		);
		assert.throws(
			() => validateQuestions({ q: { type: 'noul', instructions: '  ', criteria: { true: '' } } }),
			protocolErrorMatching(/needs instructions/),
		);
		assert.throws(
			() => validateQuestions({ q: { type: 'noul', instructions: 'x', criteria: { maybe: 'y' } } }),
			protocolErrorMatching(/questions\.q\.criteria\.maybe/),
		);
		assert.doesNotThrow(() =>
			validateQuestions({ q: { type: 'noul', instructions: 'x', criteria: null } }),
		);
	});

	test('choice needs a non-empty label map', () => {
		for (const criteria of [undefined, [], {}, 'billing']) {
			assert.throws(
				() => validateQuestions({ q: { type: 'choice', criteria } }),
				protocolErrorMatching(/questions\.q\.criteria/),
			);
		}
		assert.throws(
			() => validateQuestions({ q: { type: 'choice', criteria: { ' ': null } } }),
			protocolErrorMatching(/empty label/),
		);
		assert.throws(
			() => validateQuestions({ q: { type: 'choice', criteria: { a: 42 } } }),
			protocolErrorMatching(/questions\.q\.criteria\.a/),
		);
	});

	test('score needs a list of at least two levels', () => {
		assert.throws(
			() => validateQuestions({ q: { type: 'score', criteria: ['only'] } }),
			protocolErrorMatching(/at least 2/),
		);
		assert.throws(
			() => validateQuestions({ q: { type: 'score', criteria: { a: 'b' } } }),
			protocolErrorMatching(/questions\.q\.criteria/),
		);
		assert.throws(
			() => validateQuestions({ q: { type: 'score', criteria: ['low', 3] } }),
			protocolErrorMatching(/questions\.q\.criteria\[1\]/),
		);
		// As in the SDK, `null` leaves a level undescribed and levels may be structured.
		assert.doesNotThrow(() =>
			validateQuestions({ q: { type: 'score', criteria: ['low', null, { label: 'high' }] } }),
		);
	});

	test('provider limits are left to the server, as in the SDK', () => {
		const labels = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`l${i}`, null]));
		const levels = Array.from({ length: 12 }, (_, i) => `level ${i}`);
		assert.doesNotThrow(() =>
			validateQuestions({
				topic: { type: 'choice', criteria: labels },
				rating: { type: 'score', criteria: levels },
			}),
		);
	});

	test('rejects non-entry instructions', () => {
		assert.throws(
			() => validateQuestions({ q: { type: 'noul', instructions: 42 } }),
			protocolErrorMatching(/questions\.q\.instructions/),
		);
	});
});

describe('parseQuestionsJson', () => {
	test('parses a JSON string and an object', () => {
		const map = { q: { type: 'score', criteria: ['a', 'b'] } };
		assert.deepEqual(parseQuestionsJson(JSON.stringify(map)), map);
		assert.deepEqual(parseQuestionsJson(map), map);
	});

	test('rejects invalid JSON, arrays and full requests', () => {
		assert.throws(() => parseQuestionsJson('{nope'), protocolErrorMatching(/not valid JSON/));
		assert.throws(() => parseQuestionsJson(''), protocolErrorMatching(/empty/));
		assert.throws(() => parseQuestionsJson('[]'), protocolErrorMatching(/expected a JSON object/));
		assert.throws(
			() =>
				parseQuestionsJson({
					model: 'jev-latest',
					state: 'x',
					questions: { q: { type: 'noul', instructions: 'x' } },
				}),
			protocolErrorMatching(/full request/),
		);
	});

	test('validates the parsed questions', () => {
		assert.throws(
			() => parseQuestionsJson('{"q": {"type": "choice", "criteria": {}}}'),
			protocolErrorMatching(/questions\.q\.criteria/),
		);
	});
});

describe('validate helpers', () => {
	test('questionPath quotes non-identifier IDs', () => {
		assert.equal(questionPath('priority', 'criteria'), 'questions.priority.criteria');
		assert.equal(questionPath('my id', 'criteria', 1), 'questions["my id"].criteria[1]');
	});

	test('isEntry / hasEntryContent', () => {
		assert.equal(isEntry('x'), true);
		assert.equal(isEntry(null), true);
		assert.equal(isEntry(['a', { b: 1 }]), true);
		assert.equal(isEntry([1, true, null]), true, 'arrays may hold any JSON value');
		assert.equal(isEntry(1), false);
		assert.equal(isEntry(true), false);
		assert.equal(isEntry(undefined), false);
		assert.equal(hasEntryContent(' '), false);
		assert.equal(hasEntryContent({}), false);
		assert.equal(hasEntryContent(['x']), true);
	});
});
