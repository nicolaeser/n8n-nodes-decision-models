#!/usr/bin/env node
/**
 * Zero-dependency mock of a System One compatible decision model server.
 *
 * Endpoints:
 *   POST /v1/systemone  standard request -> standard SystemOneResult
 *   GET  /v1/models     OpenAI-style list: { object: 'list', data: [{ id, ... }] }, or with
 *                       MODELS_FORMAT=standard the standard { models: [{ name, description, release_date }] }
 *   GET  /health        { status: 'ok' }
 *
 * Answers are deterministic (derived from a hash of the state, question ID and
 * criteria), so the same request always returns the same result.
 *
 * Run standalone:   node test/mock-system-one-server.mjs
 * Environment:
 *   PORT=8079            port to listen on (0 = random)
 *   HOST=127.0.0.1       interface to bind
 *   ENVELOPE=1           wrap results as { code: 0, message: 'ok', data: { result, creditsUsed } }
 *   REQUIRE_KEY=secret   require `Authorization: Bearer secret` on /v1/* endpoints
 *   MODELS=a,b           known model IDs (default: jeff-1,jev-latest)
 *   MODELS_FORMAT=standard  answer GET /v1/models in the standard (TypeSafe) shape
 *   JEFF=1               emulate the GestaltLabs local server request and response format
 *   EXTENSIONS=1         add provider extension fields (elapsedMs, x_label_mass)
 *
 * Special state text (anywhere in the JSON-serialised state) triggers errors:
 *   __error_400__  400 bad request          __error_422__  422 decision_refused
 *   __error_429__  429 rate limited          __error_503__  503 no worker available
 *   __error_529__  529 overloaded            __flaky_<n>__  fail with 529 n times per state, then succeed
 *   __envelope_error__  200 with envelope { code: 1001, message } (ENVELOPE mode)
 *   __malformed__  200 with a result missing the answers
 *   __no_model__   200 with a result that leaves out `model` (lenient provider)
 *   __slow_<ms>__  delay the response by <ms> milliseconds
 * Error responses carry `Retry-After: 0` so retry tests stay fast.
 */
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const DEFAULT_MODELS = ['jeff-1', 'jev-latest'];
const MAX_CHOICE_LABELS = 255;
const MAX_SCORE_LEVELS = 10;

class RequestError extends Error {
	constructor(status, message, code, param) {
		super(message);
		this.status = status;
		this.code = code;
		this.param = param;
	}
}

function isPlainObject(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// SDK `EntryType` without assets: text, null, a JSON object or array.
function isEntry(value) {
	return value === null || typeof value === 'string' || typeof value === 'object';
}

function isNonEmptyEntry(value) {
	if (typeof value === 'string') return value.trim().length > 0;
	if (Array.isArray(value)) return value.length > 0;
	return isPlainObject(value);
}

function invalid(message, param) {
	return new RequestError(422, message, 'invalid_request', param);
}

/** Validates a System One request body like a real server. Throws RequestError. */
function validateSystemOneRequest(body, models) {
	if (!isPlainObject(body)) {
		throw new RequestError(400, 'Request body must be a JSON object', 'invalid_request');
	}
	if (typeof body.model !== 'string' || body.model.trim() === '') {
		throw invalid('model must be a non-empty string', 'model');
	}
	if (models.length > 0 && !models.includes(body.model)) {
		throw new RequestError(404, `Unknown model: ${body.model}`, 'model_not_found', 'model');
	}
	if (!(typeof body.state === 'string' || Array.isArray(body.state) || isPlainObject(body.state))) {
		throw invalid('state must be a string, object or array', 'state');
	}
	if (!isPlainObject(body.questions) || Object.keys(body.questions).length === 0) {
		throw invalid('questions must be a non-empty object', 'questions');
	}
	for (const [id, question] of Object.entries(body.questions)) {
		const path = `questions.${id}`;
		if (!isPlainObject(question)) throw invalid(`${path} must be an object`, path);
		if (question.instructions !== undefined && !isEntry(question.instructions)) {
			throw invalid(
				`${path}.instructions must be a string, object or array`,
				`${path}.instructions`,
			);
		}
		const { criteria } = question;
		if (question.type === 'noul') {
			if (criteria !== undefined && criteria !== null && !isPlainObject(criteria)) {
				throw invalid(
					`${path}.criteria must be an object with "true" and/or "false"`,
					`${path}.criteria`,
				);
			}
			const extra = Object.keys(criteria ?? {}).find((key) => key !== 'true' && key !== 'false');
			if (extra) {
				throw invalid(
					`${path}.criteria only accepts "true" and "false"`,
					`${path}.criteria.${extra}`,
				);
			}
			if (
				!isNonEmptyEntry(question.instructions) &&
				!isNonEmptyEntry(criteria?.true) &&
				!isNonEmptyEntry(criteria?.false)
			) {
				throw invalid(`${path} needs instructions or criteria`, path);
			}
		} else if (question.type === 'choice') {
			const labels = isPlainObject(criteria) ? Object.keys(criteria) : [];
			if (labels.length === 0 || labels.length > MAX_CHOICE_LABELS) {
				throw invalid(
					`${path}.criteria must have 1 to ${MAX_CHOICE_LABELS} labels`,
					`${path}.criteria`,
				);
			}
			const bad = labels.find((label) => label.trim() === '' || !isEntry(criteria[label]));
			if (bad !== undefined) {
				throw invalid(`${path}.criteria.${bad} is invalid`, `${path}.criteria.${bad}`);
			}
		} else if (question.type === 'score') {
			// SDK `ScoreCriteria`: `null` leaves a level undescribed.
			if (
				!Array.isArray(criteria) ||
				criteria.length < 2 ||
				criteria.length > MAX_SCORE_LEVELS ||
				!criteria.every(isEntry)
			) {
				throw invalid(
					`${path}.criteria must be 2 to ${MAX_SCORE_LEVELS} levels (strings, objects, arrays or null)`,
					`${path}.criteria`,
				);
			}
		} else {
			throw invalid(`${path}.type must be one of noul, choice, score`, `${path}.type`);
		}
	}
}

/** Deterministic pseudo-random weights in (0, 1] derived from a seed. */
function weights(seed, count) {
	const result = [];
	for (let i = 0; i < count; i++) {
		const digest = createHash('sha256').update(`${seed}#${i}`).digest();
		result.push((digest.readUInt32BE(0) + 1) / 0x100000000);
	}
	return result;
}

function round(value) {
	return Math.round(value * 1e6) / 1e6;
}

function distribution(seed, count) {
	// Sharpen the distribution so one option clearly wins.
	const raw = weights(seed, count).map((w) => w ** 4);
	const total = raw.reduce((sum, w) => sum + w, 0);
	return raw.map((w) => round(w / total));
}

/** Deterministic standard answers for a validated request. */
function answerQuestions(request, { extensions = false } = {}) {
	const stateKey = JSON.stringify(request.state);
	const answers = Object.create(null);
	for (const [id, question] of Object.entries(request.questions)) {
		const seed = `${stateKey}|${id}|${JSON.stringify(question)}`;
		if (question.type === 'noul') {
			answers[id] = { type: 'noul', noul: round(weights(seed, 1)[0]) };
		} else if (question.type === 'choice') {
			const labels = Object.keys(question.criteria);
			const probs = distribution(seed, labels.length);
			const probabilities = Object.fromEntries(labels.map((label, i) => [label, probs[i]]));
			let best = 0;
			probs.forEach((p, i) => {
				if (p > probs[best]) best = i;
			});
			answers[id] = {
				type: 'choice',
				choice: labels[best],
				probabilities,
				confidence: probs[best],
			};
			if (extensions) answers[id].x_label_mass = round(0.9 + probs[best] / 10);
		} else {
			const levels = question.criteria;
			const probs = distribution(seed, levels.length);
			let best = 0;
			probs.forEach((p, i) => {
				if (p > probs[best]) best = i;
			});
			answers[id] = {
				type: 'score',
				score: round(probs.reduce((sum, p, i) => sum + p * i, 0)),
				probabilities: Object.fromEntries(probs.map((p, i) => [String(i), p])),
				legend: Object.fromEntries(levels.map((level, i) => [String(i), level])),
				confidence: probs[best],
			};
		}
	}
	const result = {
		model: request.model,
		answers,
		usage: {
			input_tokens: Math.ceil(JSON.stringify(request).length / 4),
			output_tokens: Object.keys(request.questions).length,
		},
	};
	if (extensions) result.elapsedMs = 12;
	return result;
}

// Mirrors Gestalt-Lab/jeff scripts/jev_clf_server.py. Keep this independent
// of the node's adapter so tests catch wire-format regressions.
function jeffResult(body) {
	if (
		!isPlainObject(body?.questions) ||
		!Object.keys(body.questions).length ||
		body.state == null
	) {
		throw new RequestError(422, 'Missing state or questions', 'invalid_request');
	}
	for (const [id, question] of Object.entries(body.questions)) {
		const { type, instructions, criteria } = question;
		const valid = {
			noul:
				criteria == null ||
				(isPlainObject(criteria) && Object.values(criteria).every((v) => typeof v === 'string')),
			choice:
				isPlainObject(criteria) &&
				Object.keys(criteria).length > 0 &&
				Object.values(criteria).every((v) => v === null || typeof v === 'string'),
			score:
				Array.isArray(criteria) &&
				criteria.length > 0 &&
				criteria.every((v) => typeof v === 'string'),
		};
		if (typeof instructions !== 'string' || valid[type] !== true) {
			throw new RequestError(422, 'Invalid Jeff question', 'invalid_request', id);
		}
	}
	const { answers } = answerQuestions(body);
	for (const [id, answer] of Object.entries(answers)) {
		answer.readout = answer.type === 'score' ? 'whole_sequence' : 'first_token';
		if (answer.type === 'score') {
			delete answer.legend;
			answer.criteria = body.questions[id].criteria;
		}
	}
	return { model: 'Qwen/Qwen3-4B-Instruct-2507+Jeff-1', latency_ms: 4.1, ...answers };
}

function readBody(req) {
	return new Promise((resolveBody, reject) => {
		const chunks = [];
		req.on('data', (chunk) => chunks.push(chunk));
		req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}

const SIMULATED_ERRORS = {
	__error_400__: [400, 'Bad request', 'bad_request'],
	__error_422__: [422, 'The model refused to decide', 'decision_refused'],
	__error_429__: [429, 'Rate limit exceeded', 'rate_limited'],
	__error_503__: [503, 'No worker available', 'no_worker'],
	__error_529__: [529, 'Model overloaded', 'overloaded'],
};

/**
 * @param {{ jeff?: boolean, envelope?: boolean, requireKey?: string, models?: string[], modelsFormat?: 'openai' | 'standard', extensions?: boolean, log?: boolean }} [options]
 */
function createMockServer(options = {}) {
	const models = options.models ?? DEFAULT_MODELS;
	const flakyCounts = new Map();
	let requestCounter = 0;
	const stats = { systemone: 0, models: 0, health: 0, requests: [] };

	const server = createServer(async (req, res) => {
		requestCounter += 1;
		const requestId = `mock-${requestCounter}`;
		const url = new URL(req.url ?? '/', 'http://localhost');
		const send = (status, payload, headers = {}) => {
			res.writeHead(status, {
				'content-type': 'application/json',
				'x-request-id': requestId,
				...headers,
			});
			res.end(JSON.stringify(payload));
			if (options.log) {
				process.stdout.write(`${req.method} ${url.pathname} -> ${status} (${requestId})\n`);
			}
		};
		const sendError = (status, message, code, param, headers = {}) =>
			send(status, { error: { message, code, ...(param ? { param } : {}) } }, headers);

		try {
			if (req.method === 'GET' && url.pathname === '/health') {
				stats.health += 1;
				send(200, { status: 'ok' });
				return;
			}

			if (url.pathname.startsWith('/v1/') && options.requireKey) {
				if (req.headers.authorization !== `Bearer ${options.requireKey}`) {
					sendError(401, 'Invalid or missing API key', 'invalid_api_key');
					return;
				}
			}

			if (req.method === 'GET' && url.pathname === '/v1/models') {
				stats.models += 1;
				if (options.jeff) {
					send(200, { models: [{ name: 'jeff-1', type: 'choice|noul|score', context: 32768 }] });
					return;
				}
				if (options.modelsFormat === 'standard') {
					send(200, {
						models: models.map((name) => ({
							name,
							description: `Mock decision model ${name}`,
							release_date: '2026-01-01',
						})),
					});
					return;
				}
				send(200, {
					object: 'list',
					data: models.map((id) => ({ id, object: 'model', owned_by: 'mock' })),
				});
				return;
			}

			if (req.method === 'POST' && url.pathname === '/v1/systemone') {
				stats.systemone += 1;
				const raw = await readBody(req);
				let body;
				try {
					body = JSON.parse(raw);
				} catch {
					sendError(400, 'Request body is not valid JSON', 'invalid_json');
					return;
				}
				stats.requests.push({ headers: req.headers, body });

				const stateText = JSON.stringify(body?.state ?? '');
				const slow = /__slow_(\d+)__/.exec(stateText);
				if (slow) await new Promise((r) => setTimeout(r, Number(slow[1])));

				for (const [marker, [status, message, code]] of Object.entries(SIMULATED_ERRORS)) {
					if (stateText.includes(marker)) {
						sendError(status, message, code, undefined, { 'retry-after': '0' });
						return;
					}
				}
				const flaky = /__flaky_(\d+)__/.exec(stateText);
				if (flaky) {
					const failures = flakyCounts.get(stateText) ?? 0;
					if (failures < Number(flaky[1])) {
						flakyCounts.set(stateText, failures + 1);
						sendError(529, 'Model overloaded', 'overloaded', undefined, { 'retry-after': '0' });
						return;
					}
				}

				try {
					if (options.jeff) {
						send(200, jeffResult(body));
						return;
					}
					validateSystemOneRequest(body, models);
				} catch (error) {
					if (error instanceof RequestError) {
						sendError(error.status, error.message, error.code, error.param);
						return;
					}
					throw error;
				}

				if (stateText.includes('__malformed__')) {
					send(200, { model: body.model, usage: { input_tokens: 1, output_tokens: 0 } });
					return;
				}

				const result = answerQuestions(body, { extensions: options.extensions });
				if (stateText.includes('__no_model__')) delete result.model;
				if (options.envelope) {
					if (stateText.includes('__envelope_error__')) {
						send(200, { code: 1001, message: 'Insufficient credits' });
						return;
					}
					send(200, { code: 0, message: 'ok', data: { result, creditsUsed: 1 } });
					return;
				}
				send(200, result);
				return;
			}

			sendError(404, `Not found: ${req.method} ${url.pathname}`, 'not_found');
		} catch (error) {
			sendError(500, error instanceof Error ? error.message : 'Internal error', 'internal_error');
		}
	});

	server.stats = stats;
	return server;
}

/**
 * Starts the mock server and resolves once it is listening.
 * @returns {Promise<{ server: import('node:http').Server, url: string, port: number, close: () => Promise<void> }>}
 */
export async function startMockServer(options = {}) {
	const server = createMockServer(options);
	const host = options.host ?? '127.0.0.1';
	await new Promise((resolveListen, reject) => {
		server.once('error', reject);
		server.listen(options.port ?? 0, host, () => resolveListen());
	});
	const address = server.address();
	const port = typeof address === 'object' && address ? address.port : Number(options.port);
	return {
		server,
		port,
		url: `http://${host}:${port}`,
		close: () =>
			new Promise((resolveClose) => {
				server.closeAllConnections?.();
				server.close(() => resolveClose());
			}),
	};
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	const env = process.env;
	const { url } = await startMockServer({
		port: Number(env.PORT ?? 8079),
		host: env.HOST ?? '127.0.0.1',
		jeff: env.JEFF === '1',
		envelope: env.ENVELOPE === '1',
		requireKey: env.REQUIRE_KEY || undefined,
		models: env.MODELS
			? env.MODELS.split(',')
					.map((m) => m.trim())
					.filter(Boolean)
			: undefined,
		modelsFormat: env.MODELS_FORMAT === 'standard' ? 'standard' : 'openai',
		extensions: env.EXTENSIONS === '1',
		log: true,
	});
	process.stdout.write(`Mock System One server listening on ${url}\n`);
}
