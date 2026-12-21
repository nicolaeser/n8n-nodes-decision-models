import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadDist, protocolErrorMatching } from './helpers.mjs';

const multi = loadDist('nodes/DecisionModel/actions/decision/multi.operation');
const { validateQuestions } = loadDist('nodes/DecisionModel/shared/validate');

describe('multi operation line parsers', () => {
	test('splitLines trims and drops blank lines (LF and CRLF)', () => {
		assert.deepEqual(multi.splitLines(' a \r\n\n b\n  \n'), ['a', 'b']);
	});

	test('parseChoiceOptionLines builds the standard criteria map', () => {
		const criteria = multi.parseChoiceOptionLines(
			'billing: Invoices, payments: refunds\nshipping\n other :  \n',
		);
		assert.deepEqual(criteria, {
			billing: 'Invoices, payments: refunds',
			shipping: null,
			other: null,
		});
		assert.deepEqual(Object.keys(criteria), ['billing', 'shipping', 'other']);
	});

	test('parseChoiceOptionLines rejects empty and duplicate labels', () => {
		assert.throws(
			() => multi.parseChoiceOptionLines(': no label', 'topic'),
			protocolErrorMatching(/without a label in question "topic"/),
		);
		assert.throws(
			() => multi.parseChoiceOptionLines('a\na: again'),
			protocolErrorMatching(/Duplicate choice option "a"/),
		);
	});

	test('parseChoiceOptionLines keeps __proto__ as a plain label', () => {
		const criteria = multi.parseChoiceOptionLines('__proto__: odd\nnormal');
		assert.deepEqual(Object.keys(criteria), ['__proto__', 'normal']);
		assert.equal(Object.getPrototypeOf(criteria), Object.prototype);
	});
});

describe('multi operation question builders', () => {
	test('preserves structured expression values and rejects invalid identifiers', () => {
		const questions = multi.buildQuestionsFromFields([
			{
				id: 'check',
				type: 'noul',
				trueDescription: { example: 'refund' },
				falseDescription: ['other'],
			},
			{
				id: 'topic',
				type: 'choice',
				choiceOptions: { billing: { covers: ['invoices'] }, other: null },
			},
		]);
		assert.deepEqual(questions.check.criteria, { true: { example: 'refund' }, false: ['other'] });
		assert.deepEqual(questions.topic.criteria, { billing: { covers: ['invoices'] }, other: null });
		assert.doesNotThrow(() => validateQuestions(questions));
		assert.throws(
			() => multi.buildQuestionsFromFields([{ id: { name: 'q' }, instructions: 'Why?' }]),
			protocolErrorMatching(/Question ID/),
		);
	});

	test('builds standard questions of each type', () => {
		const questions = multi.buildQuestionsFromFields([
			{ id: 'refund', type: 'noul', instructions: 'Does the customer ask for a refund?' },
			{ id: 'spam', type: 'noul', instructions: '', trueDescription: 'Advertising' },
			{ id: 'topic', type: 'choice', instructions: ' ', choiceOptions: 'billing: Invoices\nother' },
			{ id: 'urgency', type: 'score', scoreLevels: 'low\nhigh' },
		]);
		assert.deepEqual(questions, {
			refund: { type: 'noul', instructions: 'Does the customer ask for a refund?' },
			spam: { type: 'noul', criteria: { true: 'Advertising' } },
			topic: { type: 'choice', criteria: { billing: 'Invoices', other: null } },
			urgency: { type: 'score', criteria: ['low', 'high'] },
		});
		assert.doesNotThrow(() => validateQuestions(questions));
	});

	test('rejects missing, empty and duplicate IDs and unsupported types', () => {
		assert.throws(() => multi.buildQuestionsFromFields([]), protocolErrorMatching(/No questions/));
		assert.throws(
			() => multi.buildQuestionsFromFields([{ id: ' ', type: 'noul', instructions: 'x' }]),
			protocolErrorMatching(/has no ID/),
		);
		assert.throws(
			() =>
				multi.buildQuestionsFromFields([
					{ id: 'a', type: 'noul', instructions: 'x' },
					{ id: 'a', type: 'noul', instructions: 'y' },
				]),
			protocolErrorMatching(/Duplicate question ID "a"/),
		);
		assert.throws(
			() => multi.buildQuestionsFromFields([{ id: 'q', type: 'box' }]),
			protocolErrorMatching(/Unsupported question type "box"/),
		);
	});
});
