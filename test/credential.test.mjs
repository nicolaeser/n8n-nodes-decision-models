import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, loadDist } from './helpers.mjs';

const { DecisionModelApi } = loadDist('credentials/DecisionModelApi.credentials');
const { DecisionModel } = loadDist('nodes/DecisionModel/DecisionModel.node');
const { resolveBaseUrl } = loadDist('nodes/DecisionModel/shared/baseUrl');
const { listModels } = loadDist('nodes/DecisionModel/shared/transport');

const credential = new DecisionModelApi();
const node = new DecisionModel();
const registered = node.description.credentials.find(({ name }) => name === credential.name);
const testCredential = node.methods.credentialTest[registered.testedBy];

describe('Decision Model API credential', () => {
	test('the API key is a password field and the credential test is registered', () => {
		const apiKey = credential.properties.find((property) => property.name === 'apiKey');
		assert.equal(apiKey.typeOptions.password, true);
		assert.equal(typeof testCredential, 'function');
	});

	test('sends the API key as a Bearer token only when one is set', async () => {
		const request = { url: '/v1/models', headers: { Accept: 'application/json' } };
		const withKey = await credential.authenticate({ apiKey: ' secret ' }, request);
		assert.deepEqual(withKey.headers, {
			Accept: 'application/json',
			Authorization: 'Bearer secret',
		});
		assert.deepEqual(request.headers, { Accept: 'application/json' }, 'input is not mutated');

		for (const credentials of [{}, { apiKey: '' }, { apiKey: '   ' }]) {
			const withoutKey = await credential.authenticate(credentials, request);
			assert.equal('Authorization' in withoutKey.headers, false);
		}
	});

	test('probes the same target and uses the same Bearer header as execution', async () => {
		for (const data of [
			{ provider: 'typesafe', apiKey: ' key ' },
			{ provider: 'jeff' },
			{ provider: 'jeff', baseUrl: 'http://host.docker.internal:8079/v1/' },
			{ provider: 'custom', baseUrl: 'https://example.invalid/decisions/V1///', apiKey: ' key ' },
		]) {
			let sent;
			const request = async (options) => {
				sent = options;
				return { statusCode: 200, body: { models: [{ name: 'model' }] } };
			};
			const result = await testCredential.call({ helpers: { request } }, { data });
			assert.equal(result.status, 'OK');
			assert.equal(sent.uri, `${resolveBaseUrl(data)}/v1/models`);
			assert.equal(sent.method, 'GET');
			assert.equal(sent.followRedirect, false);
			assert.deepEqual(sent.headers, (await credential.authenticate(data, {})).headers);
		}
		assert.equal(
			resolveBaseUrl({ provider: 'jeff', baseUrl: 'http://host.docker.internal:8079/v1/' }),
			'http://host.docker.internal:8079',
		);
	});

	test('invalid providers, user info and ambiguous URLs never dispatch a request', async () => {
		let attempts = 0;
		const request = async () => {
			attempts++;
		};
		for (const invalid of [
			{ baseUrl: 'https://other.invalid' },
			...['custom ', 'unknown', '', false, null].map((provider) => ({ provider })),
			...[
				'https://user:example-key@host.test/',
				'https://user@host.test',
				'https:host.test',
				'https:////host.test',
				'https://host.test/redirect?example-key',
				'https://host.test#',
				'https://host.test/with spaces',
				'https://host.test\\@other.test',
			].map((baseUrl) => ({ provider: 'custom', baseUrl })),
			{ provider: 'jeff', baseUrl: 'https://user:example-key@host.test/' },
			{ provider: 'typesafe', apiKey: 'example-key\nextra-header' },
		]) {
			const data = { apiKey: 'example-key', ...invalid };
			const result = await testCredential.call({ helpers: { request } }, { data });
			assert.equal(result.status, 'Error');
			assert.doesNotMatch(result.message, /example-key/);
			const context = createContext({ credentials: data });
			context.helpers.httpRequestWithAuthentication = request;
			await assert.rejects(
				listModels.call(context),
				(error) => !error.message.includes('example-key'),
			);
		}
		assert.equal(attempts, 0);
	});

	test('detects gateway errors, HTML, invalid model lists and unsupported endpoints', async () => {
		const data = { provider: 'custom', baseUrl: 'https://example.invalid', apiKey: 'example-key' };
		for (const response of [
			{ statusCode: 200, body: { code: 7, message: 'Invalid key example-key' } },
			{ statusCode: 200, body: { error: 'Invalid key example-key', data: [] } },
			{
				statusCode: 200,
				body: { code: 0, data: { result: { error: 'Invalid key', models: [] } } },
			},
			{ statusCode: 200, body: '<html>Login</html>' },
			{ statusCode: 200, body: { models: [{ unexpected: 'model' }] } },
			{ statusCode: 302, body: {} },
			{ statusCode: 401, body: { error: 'Invalid key example-key' } },
			{ statusCode: 404 },
			new Error('Request failed for example-key'),
		]) {
			const request = async () => {
				if (response instanceof Error) throw response;
				return response;
			};
			const result = await testCredential.call({ helpers: { request } }, { data });
			assert.equal(result.status, 'Error');
			assert.doesNotMatch(result.message, /example-key/);
			if (response.statusCode === 404) assert.match(result.message, /model ID/);
		}
	});
});
