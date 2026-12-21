import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, test } from 'node:test';
import { createContext, loadDist, TEST_NODE } from './helpers.mjs';

const { NodeHelpers, Workflow } = createRequire(import.meta.url)('n8n-workflow');
const { DecisionModel } = loadDist('nodes/DecisionModel/DecisionModel.node');
const { getState } = loadDist('nodes/DecisionModel/shared/state');
const { getDecisionOptions, MAX_CONCURRENCY } = loadDist('nodes/DecisionModel/shared/output');

const node = new DecisionModel();
const parameters = {
	resource: 'decision',
	operation: 'noul',
	model: { __rl: true, mode: 'id', value: 'test-model' },
	stateSource: 'text',
	stateText: 'Can I get a refund?',
	questionId: 'answer',
	instructions: 'Refund?',
	criteriaInputMode: 'fields',
};
const credentials = { provider: 'custom', baseUrl: 'https://decision.example.invalid' };

function contextFor(extra = {}, options = {}) {
	return createContext({ credentials, parameters: { ...parameters, ...extra }, ...options });
}

// Evaluate individual parameters with n8n's expression engine so object references,
// arrays and input item indices behave as they do during an execution.
async function withExpressions(t, extra, items) {
	const context = contextFor(extra, { items });
	const workflow = new Workflow({
		nodes: [{ ...TEST_NODE, parameters: { ...parameters, ...extra } }],
		connections: {},
		active: false,
		nodeTypes: {
			getByName: () => node,
			getByNameAndVersion: () => node,
			getKnownTypes: () => ({}),
		},
	});
	await workflow.expression.acquireIsolate?.();
	t.after(async () => await workflow.expression.releaseIsolate?.());
	const read = context.getNodeParameter;
	context.getNodeParameter = (name, index, ...args) =>
		workflow.expression.getParameterValue(
			read(name, index, ...args),
			null,
			0,
			index,
			TEST_NODE.name,
			items,
			'manual',
			{},
			undefined,
			false,
			{},
		);
	return context;
}

function captureRequests(context, answer) {
	const requests = [];
	context.helpers.httpRequestWithAuthentication = async (_type, options) => {
		const body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
		requests.push(body);
		return {
			statusCode: 200,
			body: {
				model: body.model,
				answers: { answer },
				usage: { input_tokens: 10, output_tokens: 1 },
			},
		};
	};
	return requests;
}

describe('Decision Model expressions', () => {
	test('rejects overlapping paths in either order without changing the original item', async (t) => {
		const parent = { name: 'ticket', value: '={{ $json.ticket }}' };
		const child = { name: 'ticket.topic', value: 'refund' };
		for (const values of [
			[parent, child],
			[child, parent],
		]) {
			const items = [{ json: { ticket: { text: 'Original' } } }];
			const context = await withExpressions(
				t,
				{ stateSource: 'fields', stateFields: { values } },
				items,
			);
			assert.throws(() => getState.call(context, 0), /defined more than once/);
			assert.deepEqual(items[0].json, { ticket: { text: 'Original' } });
		}
	});

	test('builds sibling fields and preserves each JSON value type', async (t) => {
		const ticket = { count: 2, open: false, note: null, tags: ['refund'], details: { id: 17 } };
		const values = Object.keys(ticket).map((key) => ({
			name: 'ticket.' + key,
			value: '={{ $json.' + key + ' }}',
		}));
		const context = await withExpressions(t, { stateSource: 'fields', stateFields: { values } }, [
			{ json: ticket },
		]);
		assert.deepEqual(getState.call(context, 0), { ticket });
	});

	for (const [operation, extra, answer] of [
		['noul', {}, { type: 'noul', noul: 0.9 }],
		[
			'choice',
			{ choiceOptions: { option: [{ label: 'yes' }, { label: 'no' }] } },
			{ type: 'choice', choice: 'yes', confidence: 0.9, probabilities: { yes: 0.9, no: 0.1 } },
		],
		[
			'score',
			{ scoreLevels: { level: [{ description: 'low' }, { description: '={{ $json.level }}' }] } },
			{ type: 'score', score: 0.9, confidence: 0.9, probabilities: { 0: 0.1, 1: 0.9 } },
		],
		[
			'multi',
			{
				questionsInputMode: 'fields',
				questionsUi: {
					question: [
						{
							id: 'answer',
							type: 'score',
							instructions: '={{ $json.question }}',
							scoreLevels: '={{ $json.levels }}',
						},
					],
				},
			},
			{ type: 'score', score: 0.9, confidence: 0.9, probabilities: { 0: 0.1, 1: 0.9 } },
		],
	]) {
		test(operation + ' preserves structured instructions and levels on the wire', async (t) => {
			const items = [{ en: 'Refund?' }, ['Refund?', 'Check the ticket']].map((question) => ({
				json: { question, level: { label: 'high' }, levels: ['low', { label: 'high' }] },
			}));
			const context = await withExpressions(
				t,
				{
					operation,
					instructions: '={{ $json.question }}',
					...extra,
				},
				items,
			);
			const requests = captureRequests(context, answer);
			await node.execute.call(context);
			assert.equal(requests.length, items.length);
			for (const [index, item] of items.entries()) {
				const question = requests[index].questions.answer;
				assert.deepEqual(question.instructions, item.json.question);
				if (answer.type === 'score') assert.deepEqual(question.criteria, item.json.levels);
			}
		});
	}
});

describe('Decision Model execution', () => {
	test('keeps binary data only on merge, never forwards attachments or mutates input', async () => {
		const items = [
			{
				json: { id: 123 },
				binary: { file: { data: 'AA==', mimeType: 'application/octet-stream' } },
			},
		];
		const original = structuredClone(items);
		for (const outputMode of ['mergeWithInput', 'answerOnly']) {
			const context = contextFor({ stateSource: 'inputItem', options: { outputMode } }, { items });
			const requests = captureRequests(context, { type: 'noul', noul: 0.9 });
			const [[item]] = await node.execute.call(context);
			assert.deepEqual(requests[0].state, { id: 123 });
			assert.deepEqual(item.pairedItem, { item: 0 });
			if (outputMode === 'mergeWithInput') {
				assert.deepEqual(item.binary, items[0].binary);
				assert.equal(item.json.id, 123);
				assert.equal(item.json.decision.answers.answer.noul, 0.9);
			} else {
				assert.equal('binary' in item, false);
				assert.equal('id' in item.json, false);
				assert.equal(item.json.answers.answer.noul, 0.9);
			}
			assert.deepEqual(items, original);
		}
	});

	test('stops before dispatch and between batches even with Continue enabled', async () => {
		for (const alreadyCancelled of [true, false]) {
			const context = contextFor(
				{ options: { concurrency: 1, maxRetries: 0 } },
				{
					items: Array.from({ length: 10 }, () => ({ json: {} })),
					continueOnFail: true,
				},
			);
			const controller = new AbortController();
			context.getExecutionCancelSignal = () => controller.signal;
			let calls = 0;
			context.helpers.httpRequestWithAuthentication = async () => {
				calls++;
				controller.abort();
				throw controller.signal.reason;
			};
			if (alreadyCancelled) controller.abort();
			await assert.rejects(node.execute.call(context), /cancel/i);
			assert.equal(calls, alreadyCancelled ? 0 : 1);
		}
	});

	test('enforces concurrency limits even for expression values', () => {
		for (const [value, expected] of [
			['-1', 1],
			['15.5', 15],
			['n/a', 1],
			[100000, MAX_CONCURRENCY],
		]) {
			const context = contextFor({ options: { concurrency: value } });
			assert.equal(getDecisionOptions.call(context, 0).concurrency, expected);
		}
	});
});

test('the editor flags missing rows only for visible collections', () => {
	const issues = (extra) =>
		NodeHelpers.getNodeParametersIssues(
			node.description.properties,
			{ ...TEST_NODE, parameters: { ...parameters, ...extra } },
			node.description,
		);
	for (const [field, extra] of [
		['choiceOptions', { operation: 'choice', choiceOptions: {} }],
		['scoreLevels', { operation: 'score', scoreLevels: { level: [{ description: 'low' }] } }],
		['questionsUi', { operation: 'multi', questionsInputMode: 'fields', questionsUi: {} }],
		['stateFields', { stateSource: 'fields', stateFields: {} }],
	]) {
		assert.ok(issues(extra)?.parameters?.[field]?.length, field);
	}
	assert.equal(
		issues({ operation: 'score', criteriaInputMode: 'json', criteriaJson: '["low","high"]' }),
		null,
	);
	assert.equal(
		issues({
			operation: 'multi',
			questionsInputMode: 'fields',
			questionsUi: {
				question: [
					{ id: 'q1', type: 'noul', instructions: 'Refund?' },
					{ id: 'q2', type: 'score', scoreLevels: 'low\nhigh' },
				],
			},
		}),
		null,
	);
});
