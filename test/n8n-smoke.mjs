/**
 * Pack exactly what npm will ship, then import and execute a workflow in a
 * disposable n8n instance. All HTTP traffic stays on the container's loopback.
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { startMockServer } from './mock-system-one-server.mjs';

const image = process.env.N8N_IMAGE || 'docker.n8n.io/n8nio/n8n:2.50.16';

function runContainer() {
	const dir = mkdtempSync(join(tmpdir(), 'decision-model-'));
	try {
		const [pkg] = JSON.parse(
			execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', dir]),
		);
		execFileSync('tar', ['-xzf', join(dir, pkg.filename), '-C', dir]);
		// The custom extension loader discovers files by name. A community install
		// also needs matching manifest entries and resources in the tarball.
		const manifest = JSON.parse(readFileSync(join(dir, 'package/package.json'), 'utf8'));
		const files = new Set(pkg.files.map(({ path }) => path));
		assert.deepEqual(manifest.n8n.nodes, ['dist/nodes/DecisionModel/DecisionModel.node.js']);
		assert.deepEqual(manifest.n8n.credentials, [
			'dist/credentials/DecisionModelApi.credentials.js',
		]);
		for (const file of [
			...manifest.n8n.nodes,
			...manifest.n8n.credentials,
			'dist/nodes/DecisionModel/DecisionModel.node.json',
			'dist/icons/decisionModel.svg',
			'dist/icons/decisionModel.dark.svg',
		]) {
			assert.ok(files.has(file), `Missing npm package file: ${file}`);
		}
		execFileSync(
			'docker',
			[
				'run',
				'--rm',
				'--network',
				'none',
				'--entrypoint',
				'node',
				'-v',
				`${dir}/package:/opt/extensions/node_modules/${pkg.name}:ro`,
				'-v',
				`${resolve('test')}:/opt/test:ro`,
				'-e',
				'N8N_CUSTOM_EXTENSIONS=/opt/extensions',
				'-e',
				'N8N_DIAGNOSTICS_ENABLED=false',
				'-e',
				'N8N_VERSION_NOTIFICATIONS_ENABLED=false',
				'-e',
				'N8N_SSRF_ALLOWED_IP_RANGES=127.0.0.1/32',
				image,
				'/opt/test/n8n-smoke.mjs',
				'--inside',
			],
			{ stdio: 'inherit' },
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function runWorkflow() {
	const n8n = (...args) => promisify(execFile)('n8n', args, { timeout: 90000 });
	const server = await startMockServer({ jeff: true, requireKey: 'smoke-test' });
	const custom = await startMockServer({ envelope: true, requireKey: 'second-test' });
	const dir = mkdtempSync(join(tmpdir(), 'decision-import-'));
	try {
		const cred = { id: 'localJeffFixture', name: 'Local Jeff' };
		const gateway = { id: 'localGatewayFixture', name: 'Local gateway' };
		writeFileSync(
			join(dir, 'credentials.json'),
			JSON.stringify([
				{
					...cred,
					type: 'decisionModelApi',
					data: { provider: 'jeff', baseUrl: server.url, apiKey: 'smoke-test' },
				},
				{
					...gateway,
					type: 'decisionModelApi',
					data: { provider: 'custom', baseUrl: custom.url + '/v1/', apiKey: 'second-test' },
				},
			]),
		);
		const workflow = {
			id: 'decisionSmokeTest',
			name: 'Decision smoke test',
			active: false,
			settings: {},
			nodes: [
				{
					id: 'start',
					name: 'Start',
					type: 'n8n-nodes-base.manualTrigger',
					typeVersion: 1,
					position: [0, 0],
					parameters: {},
				},
				{
					id: 'catalog',
					name: 'Catalog',
					type: 'CUSTOM.decisionModel',
					typeVersion: 1,
					position: [240, 0],
					credentials: { decisionModelApi: cred },
					parameters: { resource: 'model', operation: 'getAll', returnAll: true },
				},
				{
					id: 'decide',
					name: 'Decision',
					type: 'CUSTOM.decisionModel',
					typeVersion: 1,
					position: [480, 0],
					credentials: { decisionModelApi: cred },
					parameters: {
						resource: 'decision',
						operation: 'multi',
						model: { __rl: true, mode: 'id', value: '={{ $json.name }}' },
						stateSource: 'text',
						stateText: 'Please refund the duplicate charge.',
						questionsInputMode: 'json',
						questionsJson: JSON.stringify({
							refund: {
								type: 'noul',
								instructions: 'Does the user request a refund?',
								criteria: { true: 'refund' },
							},
							topic: { type: 'choice', criteria: { billing: 'Billing', other: null } },
							urgency: { type: 'score', criteria: ['low', 'high'] },
						}),
					},
				},
				{
					id: 'classify',
					name: 'Classify',
					type: 'CUSTOM.decisionModel',
					typeVersion: 1,
					position: [720, 0],
					credentials: { decisionModelApi: gateway },
					parameters: {
						resource: 'decision',
						operation: 'choice',
						model: { __rl: true, mode: 'id', value: 'jev-latest' },
						stateSource: 'fields',
						stateFields: {
							values: [{ name: 'previous.decision', value: '={{ $json.answers.topic }}' }],
						},
						questionId: 'prototype',
						criteriaInputMode: 'json',
						criteriaJson: JSON.stringify({ constructor: 'Escalate', other: 'No action' }),
						options: { outputMode: 'mergeWithInput', outputField: 'next' },
					},
				},
			],
			connections: {
				Start: { main: [[{ node: 'Catalog', type: 'main', index: 0 }]] },
				Catalog: { main: [[{ node: 'Decision', type: 'main', index: 0 }]] },
				Decision: { main: [[{ node: 'Classify', type: 'main', index: 0 }]] },
			},
		};
		writeFileSync(join(dir, 'workflow.json'), JSON.stringify([workflow]));
		await n8n('import:credentials', '--input=' + join(dir, 'credentials.json'));
		await n8n('import:workflow', '--input=' + join(dir, 'workflow.json'));
		const { stdout } = await n8n('execute', '--id=' + workflow.id, '--rawOutput');
		assert.ok(stdout.includes('\n  "data":'), `Unexpected n8n output: ${stdout.slice(-2000)}`);
		const execution = JSON.parse(
			stdout.slice(stdout.indexOf('{\n'), stdout.lastIndexOf('\n}') + 2),
		);
		const [item] = execution.data.resultData.runData.Classify[0].data.main[0];
		assert.equal(server.server.stats.models, 1);
		assert.equal(server.server.stats.systemone, 1);
		const [request] = server.server.stats.requests;
		assert.equal(request.body.model, 'jeff-1');
		assert.deepEqual(request.body.questions.refund.criteria, { yes: 'refund' });
		assert.equal(custom.server.stats.systemone, 1);
		const [followUp] = custom.server.stats.requests;
		assert.deepEqual(followUp.body.state.previous.decision, item.json.answers.topic);
		assert.equal(followUp.body.questions.prototype.criteria.constructor, 'Escalate');
		assert.equal(typeof item.json.next.answers.prototype.probabilities.constructor, 'number');
		assert.equal(typeof item.json.answers.refund.noul, 'number');
		assert.ok(['billing', 'other'].includes(item.json.answers.topic.choice));
		assert.deepEqual(item.json.answers.urgency.legend, { 0: 'low', 1: 'high' });
		console.log('n8n executed the packed Decision Model node successfully.');
	} catch (error) {
		if (error.stdout) console.error(error.stdout);
		throw error;
	} finally {
		rmSync(dir, { recursive: true, force: true });
		await Promise.all([server.close(), custom.close()]);
	}
}

if (process.argv[2] === '--inside') await runWorkflow();
else runContainer();
