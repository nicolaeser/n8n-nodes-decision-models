import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startMockServer } from './mock-system-one-server.mjs';
import { createContext, loadDist } from './helpers.mjs';

const transport = loadDist('nodes/DecisionModel/shared/transport');
const { resolveBaseUrl } = loadDist('nodes/DecisionModel/shared/baseUrl');
const { normalizeResponse } = loadDist('nodes/DecisionModel/shared/normalize');
const { DecisionModel } = loadDist('nodes/DecisionModel/DecisionModel.node');
const { searchModels } = loadDist('nodes/DecisionModel/methods/listSearch');

const MODEL = 'jeff-1';
const RLC_MODEL = { __rl: true, mode: 'id', value: MODEL };
const QUESTIONS = {
	refund: { type: 'noul', instructions: 'Does `ticket.text` ask for a refund?' },
	topic: { type: 'choice', criteria: { billing: 'Invoices', shipping: null } },
	urgency: { type: 'score', criteria: ['low', 'medium', 'high'] },
};

// Missing parameters fall back to the defaults the node passes to getNodeParameter.
const decision = (extra) => ({
	resource: 'decision',
	model: RLC_MODEL,
	stateSource: 'text',
	stateText: 'x',
	...extra,
});

async function runNode(context) {
	const node = new DecisionModel();
	const [items] = await node.execute.call(context);
	return items;
}

describe('base URL resolution', () => {
	test('provider presets and custom URLs', () => {
		assert.equal(resolveBaseUrl({ provider: 'typesafe' }), 'https://api.typesafe.ai');
		assert.equal(resolveBaseUrl({ provider: 'jeff' }), 'http://127.0.0.1:8079');
		assert.equal(resolveBaseUrl({}), 'https://api.typesafe.ai');
		for (const url of [
			'https://decisions.example.com',
			' https://decisions.example.com/ ',
			'https://decisions.example.com/v1',
			'https://decisions.example.com/v1/',
		]) {
			assert.equal(
				resolveBaseUrl({ provider: 'custom', baseUrl: url }),
				'https://decisions.example.com',
				url,
			);
		}
		assert.equal(
			resolveBaseUrl({ provider: 'custom', baseUrl: 'http://gpu-box:8000/llm/v1' }),
			'http://gpu-box:8000/llm',
		);
	});

	test('rejects missing or invalid custom URLs', () => {
		for (const baseUrl of ['', '   ', 'not a url', 'ftp://example.com', 'https://x.com/?a=1']) {
			assert.throws(
				() => resolveBaseUrl({ provider: 'custom', baseUrl }),
				(error) => error.name === 'SystemOneProtocolError',
				baseUrl,
			);
		}
	});
});

describe('transport helpers', () => {
	test('retry delay honours Retry-After and backs off exponentially', () => {
		const noJitter = () => 0;
		assert.equal(transport.computeRetryDelay(0, 1500), 1500);
		assert.equal(transport.computeRetryDelay(0, undefined, noJitter), 500);
		assert.equal(transport.computeRetryDelay(2, undefined, noJitter), 2000);
		assert.equal(transport.computeRetryDelay(10, undefined, noJitter), 5000);
		assert.equal(
			transport.computeRetryDelay(0, undefined, () => 1),
			375,
			'jitter shortens by up to 25 %',
		);
		// Like the SDK: a server wait above 60 s is not honoured, backoff is used instead.
		assert.equal(transport.computeRetryDelay(1, 60_000, noJitter), 60_000);
		assert.equal(transport.computeRetryDelay(1, 60_001, noJitter), 1000);
		assert.deepEqual(transport.resolveRequestBehavior({ maxRetries: 99, timeout: -1 }), {
			timeout: 60000,
			maxRetries: 10,
		});
	});

	test('normalizeModelList reads the standard shape and tolerates OpenAI and array shapes', () => {
		const ids = (body) => transport.normalizeModelList(body).map((m) => m.id);
		const card = { name: 'jev-latest', description: 'General-purpose', release_date: '2026-09-15' };
		// The standard: { models: [{ name, description, release_date }] }, entries kept unchanged.
		assert.deepEqual(transport.normalizeModelList({ models: [card] }), [
			{ id: 'jev-latest', data: card },
		]);
		assert.deepEqual(ids({ object: 'list', data: [{ id: 'a' }, { id: 'b' }] }), ['a', 'b']);
		assert.deepEqual(ids({ data: [{ id: 'a', name: 'Model A' }] }), ['a'], 'id wins over name');
		assert.deepEqual(transport.normalizeModelList(['a', { id: 'b' }, 'a']), [
			{ id: 'a', data: { name: 'a' } },
			{ id: 'b', data: { id: 'b' } },
		]);
		assert.deepEqual(ids('{"data":[{"id":"d"}]}'), ['d']);
		assert.deepEqual(ids({ code: 0, data: { models: [{ name: 'e' }] } }), ['e']);
		assert.throws(() => transport.normalizeModelList({ nope: true }));
		assert.throws(() => transport.normalizeModelList({ code: 7, message: 'No credits' }));
	});
});

describe('transport against the mock server', () => {
	let mock;
	let keyed;
	let envelope;
	let standard;
	before(async () => {
		mock = await startMockServer({ extensions: true });
		keyed = await startMockServer({ requireKey: 'secret' });
		envelope = await startMockServer({ envelope: true });
		standard = await startMockServer({ modelsFormat: 'standard' });
	});
	after(async () => {
		await Promise.all([mock.close(), keyed.close(), envelope.close(), standard.close()]);
	});

	const custom = (server, extra = {}) => ({
		provider: 'custom',
		baseUrl: `${server.url}/v1/`,
		...extra,
	});

	test('systemOneRequest + normalizeResponse return the standard result', async () => {
		const context = createContext({ credentials: custom(mock) });
		const call = await transport.systemOneRequest.call(context, {
			model: MODEL,
			state: { ticket: { text: 'Refund please' } },
			questions: QUESTIONS,
		});
		assert.equal(call.statusCode, 200);
		assert.match(call.requestId, /^mock-/);

		const [request] = context.requests;
		assert.equal(request.url, `${mock.url}/v1/systemone`);
		assert.equal(request.method, 'POST');
		assert.equal(request.headers.Authorization, undefined, 'no key -> no Authorization header');
		assert.deepEqual(request.body, {
			model: MODEL,
			state: { ticket: { text: 'Refund please' } },
			questions: QUESTIONS,
		});

		const result = normalizeResponse(call, QUESTIONS);
		assert.equal(result.model, MODEL);
		assert.deepEqual(Object.keys(result.answers).sort(), ['refund', 'topic', 'urgency']);
		assert.equal(typeof result.answers.refund.noul, 'number');
		assert.equal(typeof result.answers.topic.x_label_mass, 'number', 'extensions pass through');
		assert.equal(result.elapsedMs, 12);
	});

	test('sends the API key as a Bearer token', async () => {
		const ok = createContext({ credentials: custom(keyed, { apiKey: 'secret' }) });
		const call = await transport.systemOneRequest.call(ok, {
			model: MODEL,
			state: 'x',
			questions: QUESTIONS,
		});
		assert.equal(call.statusCode, 200);
		assert.equal(ok.requests[0].headers.Authorization, 'Bearer secret');

		const wrong = createContext({ credentials: custom(keyed, { apiKey: 'wrong' }) });
		await assert.rejects(
			transport.systemOneRequest.call(wrong, { model: MODEL, state: 'x', questions: QUESTIONS }),
			(error) => {
				assert.equal(error.name, 'NodeApiError');
				assert.equal(error.httpCode, '401');
				assert.match(error.description, /Invalid or missing API key/);
				assert.doesNotMatch(JSON.stringify(error.description), /wrong/, 'key is not leaked');
				return true;
			},
		);
	});

	test('unwraps the gateway envelope', async () => {
		const context = createContext({ credentials: custom(envelope) });
		const call = await transport.systemOneRequest.call(context, {
			model: MODEL,
			state: 'x',
			questions: QUESTIONS,
		});
		const result = normalizeResponse(call, QUESTIONS);
		assert.equal(result.model, MODEL);
		assert.equal('code' in result, false);
		assert.deepEqual(Object.keys(result.answers).sort(), ['refund', 'topic', 'urgency']);
	});

	test('retries transient errors (529) and gives up after maxRetries', async () => {
		const context = createContext({ credentials: custom(mock) });
		const request = { model: MODEL, state: 'retry __flaky_2__', questions: QUESTIONS };
		const call = await transport.systemOneRequest.call(context, request, { maxRetries: 2 });
		assert.equal(call.statusCode, 200);
		assert.equal(context.requests.length, 3);

		const failing = createContext({ credentials: custom(mock) });
		await assert.rejects(
			transport.systemOneRequest.call(
				failing,
				{ model: MODEL, state: 'retry2 __flaky_5__', questions: QUESTIONS },
				{ maxRetries: 1 },
			),
			(error) => error.name === 'NodeApiError' && error.httpCode === '529',
		);
		assert.equal(failing.requests.length, 2);
	});

	test('does not retry 422 and reports the provider message and request id', async () => {
		const context = createContext({ credentials: custom(mock) });
		await assert.rejects(
			transport.systemOneRequest.call(
				context,
				{ model: MODEL, state: '__error_422__', questions: QUESTIONS },
				{ maxRetries: 3 },
			),
			(error) => {
				assert.equal(error.httpCode, '422');
				assert.match(error.description, /refused/i);
				assert.match(error.description, /mock-\d+/);
				return true;
			},
		);
		assert.equal(context.requests.length, 1);
	});

	test('times out per attempt', async () => {
		const context = createContext({ credentials: custom(mock) });
		await assert.rejects(
			transport.systemOneRequest.call(
				context,
				{ model: MODEL, state: '__slow_500__', questions: QUESTIONS },
				{ timeout: 100, maxRetries: 0 },
			),
			(error) => error.name === 'NodeApiError' && /did not respond/.test(error.message),
		);
	});

	test('connection refused gives a helpful error', async () => {
		const closed = await startMockServer();
		await closed.close();
		const context = createContext({ credentials: custom(closed) });
		await assert.rejects(
			transport.systemOneRequest.call(
				context,
				{ model: MODEL, state: 'x', questions: QUESTIONS },
				{ maxRetries: 0 },
			),
			(error) => error.name === 'NodeApiError' && /connect/i.test(error.message),
		);
	});

	test('listModels and searchModels', async () => {
		const context = createContext({ credentials: custom(mock) });
		const models = await transport.listModels.call(context);
		assert.deepEqual(
			models.map((m) => m.id),
			['jeff-1', 'jev-latest'],
		);
		const { results } = await searchModels.call(context, 'jeff');
		assert.deepEqual(
			results.map((r) => r.value),
			['jeff-1'],
		);
	});

	test('searchModels with the standard model list shows the description', async () => {
		const context = createContext({ credentials: custom(standard) });
		const { results } = await searchModels.call(context);
		assert.deepEqual(results, [
			{
				name: 'jeff-1',
				value: 'jeff-1',
				description: 'Mock decision model jeff-1',
			},
			{
				name: 'jev-latest',
				value: 'jev-latest',
				description: 'Mock decision model jev-latest',
			},
		]);
	});

	test('searchModels offers the preset model when the server has no model list', async () => {
		// The mock answers 404 for unknown paths, like a server without GET /v1/models.
		const prefixed = { provider: 'custom', baseUrl: `${mock.url}/missing` };
		const none = await searchModels.call(createContext({ credentials: prefixed }));
		assert.deepEqual(none.results, []);

		await assert.rejects(
			searchModels.call(createContext({ credentials: custom(keyed, { apiKey: 'wrong' }) })),
			(error) => error.name === 'NodeApiError' && error.httpCode === '401',
		);
	});
});

describe('Decision Model node against the mock server', () => {
	let mock;
	let standard;
	before(async () => {
		mock = await startMockServer();
		standard = await startMockServer({ modelsFormat: 'standard' });
	});
	after(() => Promise.all([mock.close(), standard.close()]));

	const credentials = () => ({ provider: 'custom', baseUrl: mock.url });
	const contextFor = (parameters, options = {}) =>
		createContext({ credentials: credentials(), parameters, ...options });

	test('Classify (Choice) with field input, one item per input item', async () => {
		const texts = ['Where is my parcel?', 'Invoice wrong'];
		const context = contextFor(
			(i) =>
				decision({
					operation: 'choice',
					stateText: texts[i],
					questionId: 'topic',
					instructions: 'What is the message about?',
					choiceOptions: {
						option: [
							{ label: 'billing', description: 'Invoices and payments' },
							{ label: 'shipping', description: '' },
						],
					},
				}),
			{ items: texts.map((text) => ({ json: { text } })) },
		);
		const items = await runNode(context);
		assert.equal(items.length, 2);
		items.forEach((item, i) => {
			assert.deepEqual(item.pairedItem, { item: i });
			assert.deepEqual(Object.keys(item.json).sort(), ['answers', 'model', 'usage']);
			assert.ok(['billing', 'shipping'].includes(item.json.answers.topic.choice));
		});
		assert.deepEqual(context.requests[0].body, {
			model: MODEL,
			state: 'Where is my parcel?',
			questions: {
				topic: {
					type: 'choice',
					instructions: 'What is the message about?',
					criteria: { billing: 'Invoices and payments', shipping: null },
				},
			},
		});
	});

	test('Ask Yes/No (Noul) with JSON state and merge-with-input output', async () => {
		const context = contextFor(
			decision({
				operation: 'noul',
				stateSource: 'json',
				stateJson: '{"ticket": {"text": "I want my money back"}}',
				questionId: 'refund',
				instructions: 'Does `ticket.text` ask for a refund?',
				options: { outputMode: 'mergeWithInput', outputField: 'decision' },
			}),
			{ items: [{ json: { id: 7 } }] },
		);
		const [item] = await runNode(context);
		assert.equal(item.json.id, 7);
		assert.equal(typeof item.json.decision.answers.refund.noul, 'number');
		assert.deepEqual(context.requests[0].body.questions, {
			refund: { type: 'noul', instructions: 'Does `ticket.text` ask for a refund?' },
		});
		assert.deepEqual(context.requests[0].body.state, { ticket: { text: 'I want my money back' } });
	});

	test('Score (Rubric) with JSON levels', async () => {
		const context = contextFor(
			decision({
				operation: 'score',
				questionId: 'severity',
				criteriaInputMode: 'json',
				criteriaJson: '["Cosmetic", "Workaround exists", "Blocking"]',
			}),
		);
		const [item] = await runNode(context);
		const answer = item.json.answers.severity;
		assert.ok(answer.score >= 0 && answer.score <= 2);
		assert.deepEqual(answer.legend, { 0: 'Cosmetic', 1: 'Workaround exists', 2: 'Blocking' });
		assert.deepEqual(context.requests[0].body.questions, {
			severity: { type: 'score', criteria: ['Cosmetic', 'Workaround exists', 'Blocking'] },
		});
	});

	test('Ask Multiple Questions with JSON and fields input', async () => {
		const multi = (extra) =>
			contextFor(decision({ operation: 'multi', stateText: 'Refund for invoice 42!', ...extra }));
		const json = multi({ questionsInputMode: 'json', questionsJson: JSON.stringify(QUESTIONS) });
		const [jsonItem] = await runNode(json);
		assert.deepEqual(Object.keys(jsonItem.json.answers).sort(), ['refund', 'topic', 'urgency']);
		assert.deepEqual(json.requests[0].body.questions, QUESTIONS);

		const fields = multi({
			questionsInputMode: 'fields',
			questionsUi: {
				question: [
					{ id: 'refund', type: 'noul', instructions: 'Does `ticket.text` ask for a refund?' },
					{ id: 'topic', type: 'choice', choiceOptions: 'billing: Invoices\nshipping' },
					{ id: 'urgency', type: 'score', scoreLevels: 'low\nmedium\nhigh' },
				],
			},
		});
		const [fieldsItem] = await runNode(fields);
		assert.deepEqual(fields.requests[0].body.questions, QUESTIONS);
		assert.deepEqual(fieldsItem.json.answers, jsonItem.json.answers, 'same request, same answers');
	});

	test('Model -> Get Many passes entries through unchanged', async () => {
		const items = await runNode(
			contextFor({ resource: 'model', operation: 'getAll', returnAll: true }),
		);
		assert.deepEqual(
			items.map((item) => item.json),
			[
				{ id: 'jeff-1', object: 'model', owned_by: 'mock' },
				{ id: 'jev-latest', object: 'model', owned_by: 'mock' },
			],
		);
		assert.deepEqual(
			items.map((item) => item.pairedItem),
			[{ item: 0 }, { item: 0 }],
		);

		const limited = createContext({
			credentials: { provider: 'custom', baseUrl: standard.url },
			parameters: { resource: 'model', operation: 'getAll', returnAll: false, limit: 1 },
		});
		assert.deepEqual(
			(await runNode(limited)).map((item) => item.json),
			[{ name: 'jeff-1', description: 'Mock decision model jeff-1', release_date: '2026-01-01' }],
		);
	});

	test('fills the model from the request when the provider leaves it out', async () => {
		const context = contextFor(
			decision({ operation: 'noul', stateText: '__no_model__', instructions: 'Is it fine?' }),
		);
		const [item] = await runNode(context);
		assert.deepEqual(Object.keys(item.json).sort(), ['answers', 'model', 'usage']);
		assert.equal(item.json.model, MODEL);
	});

	test('criteria as JSON are sent in the standard format', async () => {
		const run = async (parameters) => {
			const context = contextFor(
				decision({
					stateSource: 'inputItem',
					questionId: 'q',
					instructions: ' ',
					criteriaInputMode: 'json',
					...parameters,
				}),
				{ items: [{ json: { text: 'Refund please' } }] },
			);
			await runNode(context);
			return context.requests[0].body;
		};

		const noul = await run({
			operation: 'noul',
			criteriaJson: '{ "true": " Asks for money back ", "false": "" }',
		});
		assert.deepEqual(noul.state, { text: 'Refund please' });
		assert.deepEqual(noul.questions, {
			q: { type: 'noul', criteria: { true: 'Asks for money back' } },
		});

		const choice = await run({
			operation: 'choice',
			criteriaJson: { billing: { covers: ['invoices'] }, other: '' },
		});
		assert.deepEqual(choice.questions, {
			q: { type: 'choice', criteria: { billing: { covers: ['invoices'] }, other: null } },
		});

		const score = await run({
			operation: 'score',
			criteriaJson: '[" low ", null, " ", {"is": "high"}]',
		});
		assert.deepEqual(score.questions, {
			q: { type: 'score', criteria: ['low', null, '', { is: 'high' }] },
		});
	});

	test('invalid input names the parameter or field path and sends nothing', async () => {
		const failing = async (parameters, pattern) => {
			const context = contextFor(decision({ questionId: 'q', ...parameters }));
			await assert.rejects(runNode(context), (error) => {
				assert.equal(error.name, 'NodeOperationError');
				assert.equal(error.context.itemIndex, 0);
				assert.match(`${error.message} ${error.description ?? ''}`, pattern);
				return true;
			});
			assert.equal(context.requests.length, 0);
		};

		await failing({ operation: 'noul' }, /Instructions or criteria are required/);
		await failing(
			{ operation: 'noul', criteriaInputMode: 'json', criteriaJson: '{"yes": "x"}' },
			/questions\.q\.criteria\.yes/,
		);
		await failing({ operation: 'choice', choiceOptions: {} }, /At least one option is required/);
		await failing(
			{ operation: 'choice', choiceOptions: { option: [{ label: 'a' }, { label: ' a ' }] } },
			/used more than once/,
		);
		await failing(
			{ operation: 'choice', criteriaInputMode: 'json', criteriaJson: '{nope' },
			/Options \(JSON\) is not valid JSON/,
		);
		await failing(
			{
				operation: 'score',
				scoreLevels: { level: [{ description: 'low' }, { description: ' ' }] },
			},
			/Level 2 has no description/,
		);
		await failing(
			{ operation: 'score', criteriaInputMode: 'json', criteriaJson: '{"a": 1}' },
			/Levels \(JSON\) must be a JSON array/,
		);
		await failing(
			{ operation: 'score', criteriaInputMode: 'json', criteriaJson: '["only one level"]' },
			/at least 2 levels/,
		);
		await failing({ operation: 'noul', questionId: ' ' }, /Question ID is empty/);
	});

	test('concurrency keeps output order', async () => {
		const texts = ['__slow_80__ a', 'b', '__slow_40__ c', 'd', 'e'];
		const context = contextFor(
			(i) =>
				decision({
					operation: 'noul',
					stateText: texts[i],
					instructions: 'Is it urgent?',
					options: { concurrency: 3 },
				}),
			{ items: texts.map((text) => ({ json: { text } })) },
		);
		const items = await runNode(context);
		assert.deepEqual(
			items.map((item) => item.pairedItem.item),
			[0, 1, 2, 3, 4],
		);
	});

	test('continueOnFail returns the error per item; otherwise the node throws', async () => {
		const parameters = (i) =>
			decision({
				operation: 'noul',
				stateText: i === 1 ? '__error_422__' : 'fine',
				instructions: 'Is it fine?',
				options: { maxRetries: 0 },
			});
		const items = [{ json: {} }, { json: {} }];

		const output = await runNode(contextFor(parameters, { items, continueOnFail: true }));
		assert.equal(output.length, 2);
		assert.equal(typeof output[0].json.answers.answer.noul, 'number');
		assert.equal(typeof output[1].json.error, 'string');
		assert.deepEqual(output[1].pairedItem, { item: 1 });

		await assert.rejects(runNode(contextFor(parameters, { items })), (error) => {
			assert.equal(error.name, 'NodeApiError');
			assert.equal(error.context.itemIndex, 1);
			return true;
		});
	});
});

describe('Provider contracts', () => {
	test('Jeff-1 accepts all three primitives together and returns flat answers', async (t) => {
		const mock = await startMockServer({ jeff: true });
		t.after(mock.close);
		const context = createContext({
			credentials: { provider: 'jeff', baseUrl: mock.url },
			parameters: decision({
				operation: 'multi',
				stateText: 'Refund for the second charge',
				questionsInputMode: 'json',
				questionsJson: {
					...QUESTIONS,
					refund: { ...QUESTIONS.refund, criteria: { true: 'refund', false: 'no refund' } },
				},
			}),
		});
		const { results } = await searchModels.call(context);
		assert.deepEqual(results, [{ name: 'jeff-1', value: 'jeff-1' }]);
		const [{ json }] = await runNode(context);
		const { questions } = mock.server.stats.requests[0].body;
		assert.deepEqual(questions.refund.criteria, { yes: 'refund', no: 'no refund' });
		assert.equal(questions.topic.instructions, '');
		assert.equal(questions.urgency.instructions, '');
		assert.match(json.model, /Jeff-1/);
		assert.equal(json.latency_ms, 4.1);
		assert.equal(json.answers.refund.readout, 'first_token');
		assert.equal(typeof json.answers.refund.noul, 'number');
		assert.ok(['billing', 'shipping'].includes(json.answers.topic.choice));
		assert.deepEqual(json.answers.urgency.legend, { 0: 'low', 1: 'medium', 2: 'high' });
		assert.deepEqual(json.usage, { input_tokens: null, output_tokens: null });
		assert.equal('refund' in json, false);
	});

	test('dynamic credentials keep parallel requests and retries isolated by input item', async (t) => {
		const servers = [];
		for (const requireKey of ['first', 'second']) {
			const mock = await startMockServer({ requireKey });
			t.after(mock.close);
			servers.push(mock);
		}
		const calls = [];
		const context = createContext({
			credentials: (i) => {
				calls.push(i);
				return { provider: 'custom', baseUrl: servers[i].url, apiKey: ['first', 'second'][i] };
			},
			items: [{ json: { ticket: 'A' } }, { json: { ticket: 'B __flaky_1__' } }],
			parameters: decision({
				operation: 'noul',
				questionId: 'refund',
				instructions: 'Is this a refund?',
				stateSource: 'inputItem',
				options: { concurrency: 2 },
			}),
		});
		const items = await runNode(context);
		assert.deepEqual(
			items.map((item) => item.pairedItem.item),
			[0, 1],
		);
		assert.deepEqual(calls.sort(), [0, 1]);
		assert.deepEqual(
			servers.map(({ server }) => server.stats.requests.map((req) => req.body.state.ticket)),
			[['A'], ['B __flaky_1__', 'B __flaky_1__']],
		);
	});

	test('question IDs, labels and state keys survive JSON serialization', async (t) => {
		const mock = await startMockServer();
		t.after(mock.close);
		const questions = JSON.parse(
			'{"__proto__":{"type":"choice","criteria":{"prototype":"a","constructor":"b"}}}',
		);
		const state = { constructor: 'text', prototype: 'example' };
		const context = createContext({
			credentials: { provider: 'custom', baseUrl: mock.url },
			parameters: decision({
				operation: 'multi',
				stateSource: 'json',
				stateJson: state,
				questionsInputMode: 'json',
				questionsJson: JSON.stringify(questions),
			}),
		});
		const [item] = await runNode(context);
		const [received] = mock.server.stats.requests;
		assert.match(received.headers['content-type'], /^application\/json/);
		assert.deepEqual(received.body, { model: MODEL, state, questions });
		assert.equal(Object.hasOwn(item.json.answers, '__proto__'), true);
	});
});
