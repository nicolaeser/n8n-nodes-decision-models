import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createContext, loadDist, TEST_NODE } from './helpers.mjs';

const { Workflow } = createRequire(import.meta.url)('n8n-workflow');
const { DecisionModel } = loadDist('nodes/DecisionModel/DecisionModel.node');
const { systemOneRequest } = loadDist('nodes/DecisionModel/shared/transport');
const { searchModels } = loadDist('nodes/DecisionModel/methods/listSearch');
const node = new DecisionModel();
const parameters = {
	resource: 'decision',
	operation: 'noul',
	model: 'test',
	instructions: 'Is this a question?',
	questionId: 'answer',
	stateSource: 'inputItem',
	options: { concurrency: 2 },
};

describe('authenticated requests', () => {
	for (const resource of ['decision', 'model']) {
		test(`${resource} uses one credential snapshot per item, including retries`, async () => {
			const items = ['one', 'two'].map((tenant) => ({ json: { tenant } }));
			const nodeTypes = {
				getByName: () => node,
				getByNameAndVersion: () => node,
				getKnownTypes: () => ({}),
			};
			const workflow = new Workflow({
				nodes: [TEST_NODE],
				connections: {},
				active: false,
				nodeTypes,
			});
			const lookups = [];
			const context = createContext({
				items,
				parameters:
					resource === 'decision'
						? parameters
						: { resource: 'model', operation: 'getAll', returnAll: true },
				credentials(index) {
					lookups.push(index);
					return workflow.expression.getParameterValue(
						{
							provider: 'custom',
							baseUrl: '=https://{{ $json.tenant }}.invalid',
							apiKey: '=dummy-{{ $json.tenant }}',
						},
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
				},
			});
			const targets = [];
			const attempted = new Set();
			context.helpers.httpRequestWithAuthentication = async (type, options, additional) => {
				const data = additional.credentialsDecrypted.data;
				assert.equal(type, 'decisionModelApi');
				assert.equal(options.disableFollowRedirect, true);
				assert.equal(data.baseUrl, options.baseURL);
				targets.push([
					options.baseURL,
					data.apiKey,
					options.body ? JSON.parse(options.body).state.tenant : null,
				]);
				if (!attempted.has(data)) {
					attempted.add(data);
					return { statusCode: 429, headers: { 'Retry-After': '0' } };
				}
				const body = options.body
					? { answers: { answer: { type: 'noul', noul: 0.6 } } }
					: { models: [{ name: 'model' }] };
				return { statusCode: 200, body };
			};
			await workflow.expression.acquireIsolate?.();
			try {
				const [output] = await node.execute.call(context);
				assert.equal(output.length, 2);
				assert.deepEqual(lookups, [0, 1]);
				assert.deepEqual(
					targets.sort(),
					['one', 'two'].flatMap((tenant) =>
						Array(2).fill([
							`https://${tenant}.invalid`,
							`dummy-${tenant}`,
							resource === 'decision' ? tenant : null,
						]),
					),
				);
			} finally {
				await workflow.expression.releaseIsolate?.();
			}
		});
	}

	test('serializes the wire payload before the HTTP client can strip reserved keys', async () => {
		const payload = JSON.parse(
			'{"questions":{"constructor":{"type":"choice","criteria":{"__proto__":null,"yes":null}}},"state":{"prototype":"hello"},"model":"test"}',
		);
		const context = createContext({
			credentials: { provider: 'custom', baseUrl: 'https://host.invalid' },
		});
		context.helpers.httpRequestWithAuthentication = async (_type, options) => {
			assert.equal(typeof options.body, 'string');
			assert.equal(options.headers['Content-Type'], 'application/json');
			assert.deepEqual(JSON.parse(options.body), payload);
			return { statusCode: 200, body: {} };
		};
		await systemOneRequest.call(context, payload);
	});

	test('redacts API keys from gateway errors in Continue output', async () => {
		const context = createContext({
			items: [{ json: { tenant: 'one' } }],
			credentials: { provider: 'typesafe', apiKey: 'example-key' },
			parameters,
			continueOnFail: true,
		});
		for (const body of [
			{ code: 7, message: 'Invalid example-key' },
			{ error: { message: 'Invalid example-key' } },
			{ code: 0, data: { result: { error: 'Invalid example-key' } } },
		]) {
			context.helpers.httpRequestWithAuthentication = async () => ({ statusCode: 200, body });
			const [output] = await node.execute.call(context);
			assert.match(output[0].json.error, /Invalid/);
			assert.doesNotMatch(JSON.stringify(output), /example-key/);
		}
	});

	test('a Jeff server without a model list uses its actual catalogue ID', async () => {
		let lookups = 0;
		const context = createContext({
			credentials() {
				lookups++;
				return { provider: 'jeff' };
			},
		});
		context.helpers.httpRequestWithAuthentication = async () => ({ statusCode: 404 });
		assert.deepEqual(await searchModels.call(context), {
			results: [{ name: 'jeff-1', value: 'jeff-1' }],
		});
		assert.equal(lookups, 1);
	});
});
