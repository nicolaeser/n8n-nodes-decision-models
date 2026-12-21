// Turns a System One response into the standard result: unwraps gateway
// envelopes and Jeff-1's flat answers, checks every answer strictly and keeps
// provider extension fields.
import { extractProviderErrorMessage } from './errors';
import { normalizeJeffResult } from './jeff';
import type {
	EntryType,
	PreparedQuestion,
	RawSystemOneCall,
	SystemOneAnswer,
	SystemOneQuestions,
	SystemOneResult,
	SystemOneUsage,
} from './types';
import { SystemOneProtocolError } from './types';
import { describeType, hasOwn, isEntry, isFiniteNumber, isPlainObject } from './validate';

interface ErrorContext {
	requestId?: string;
	statusCode?: number;
}

function protocolError(
	message: string,
	description: string,
	context: ErrorContext,
): SystemOneProtocolError {
	const parts: string[] = [];
	if (context.statusCode !== undefined) parts.push(`HTTP status: ${context.statusCode}`);
	if (context.requestId) parts.push(`Request ID: ${context.requestId}`);
	const suffix = parts.length > 0 ? ` (${parts.join(', ')})` : '';
	return new SystemOneProtocolError(message, `${description}${suffix}`);
}

function describeKeys(value: Record<string, unknown>): string {
	const keys = Object.keys(value);
	if (keys.length === 0) return 'Received an empty object.';
	const shown = keys.slice(0, 10).join(', ');
	return `Received top-level fields: ${shown}${keys.length > 10 ? ', …' : ''}.`;
}

function parseResponseBody(body: unknown, context: ErrorContext): unknown {
	if (typeof body !== 'string') return body;
	const text = body.trim();
	if (text === '') {
		throw protocolError(
			'The decision model returned an empty response',
			'Expected a System One result (JSON) from POST /v1/systemone. Check that the base URL points to a System One compatible server.',
			context,
		);
	}
	try {
		return JSON.parse(text) as unknown;
	} catch {
		throw protocolError(
			'The decision model returned a response that is not valid JSON',
			'Expected a System One result from POST /v1/systemone. Check the base URL of the server.',
			context,
		);
	}
}

/** Unwraps `{ code: 0, message, data: { result } }`; other bodies are returned unchanged. */
export function unwrapEnvelope(body: unknown, context: ErrorContext = {}): unknown {
	if (!isPlainObject(body) || typeof body.code !== 'number' || 'answers' in body) return body;

	const message =
		typeof body.message === 'string' && body.message.trim() !== '' ? body.message : undefined;
	if (body.code !== 0) {
		throw protocolError(
			`The decision model gateway rejected the request: ${message ?? `code ${body.code}`}`,
			`The gateway answered with code ${body.code}${message ? ` ("${message}")` : ''} instead of a result.`,
			context,
		);
	}

	const data = body.data;
	if (isPlainObject(data)) {
		if (isPlainObject(data.result)) return data.result;
		// Some gateways put the result directly under `data`.
		if ('answers' in data) return data;
	}
	throw protocolError(
		'The decision model gateway response contains no result',
		'Expected the System One result under `data.result` of the gateway envelope.',
		context,
	);
}

function normalizeUsage(usage: unknown, context: ErrorContext): SystemOneUsage {
	if (usage === undefined || usage === null) return { input_tokens: null, output_tokens: null };
	if (!isPlainObject(usage)) {
		throw protocolError(
			'The decision model returned invalid usage data',
			'Expected an object with input_tokens and output_tokens.',
			context,
		);
	}
	const count = (field: string): number | null => {
		const value = usage[field];
		if (value === undefined || value === null) return null;
		if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
			throw protocolError(
				`The decision model returned an invalid usage.${field}`,
				'Token counts must be non-negative integers or null.',
				context,
			);
		}
		return value;
	};
	return { ...usage, input_tokens: count('input_tokens'), output_tokens: count('output_tokens') };
}

// Allow a percentage point of error for providers that round the reported distribution.
const ROUNDING_TOLERANCE = 0.01 + Number.EPSILON;

function checkAnswer(
	id: string,
	answer: unknown,
	question: PreparedQuestion,
	context: ErrorContext,
): SystemOneAnswer {
	const path = `answers.${id}`;
	const invalid = (problem: string) =>
		protocolError(
			`The decision model returned an invalid answer for question "${id}": ${problem}`,
			`Expected a System One ${question.type} answer at ${path}.`,
			context,
		);

	if (!isPlainObject(answer)) {
		throw invalid(`expected an object, got ${describeType(answer)}`);
	}
	if (answer.type !== undefined && answer.type !== question.type) {
		throw invalid(`expected type "${question.type}"`);
	}

	const numberInRange = (value: unknown, field: string, maximum = 1): number => {
		if (!isFiniteNumber(value) || value < 0 || value > maximum) {
			throw invalid(`${path}.${field} must be a number between 0 and ${maximum}`);
		}
		return value;
	};
	if (question.type === 'noul') {
		return { ...answer, type: 'noul', noul: numberInRange(answer.noul, 'noul') };
	}

	const labels = Object.keys(question.criteria);
	const readDistribution = () => {
		const confidence = numberInRange(answer.confidence, 'confidence');
		const probabilities = answer.probabilities;
		if (!isPlainObject(probabilities) || Object.keys(probabilities).length !== labels.length) {
			throw invalid(
				`${path}.probabilities must map every requested label or level to a probability`,
			);
		}
		let sum = 0;
		for (const label of labels) {
			if (!hasOwn(probabilities, label)) {
				throw invalid(`${path}.probabilities is missing "${label}"`);
			}
			sum += numberInRange(probabilities[label], `probabilities[${JSON.stringify(label)}]`);
		}
		if (Math.abs(sum - 1) > ROUNDING_TOLERANCE) {
			throw invalid(`${path}.probabilities must sum to approximately 1`);
		}
		return { confidence, probabilities: probabilities as Record<string, number> };
	};

	if (question.type === 'choice') {
		const choice = answer.choice;
		if (typeof choice !== 'string' || !hasOwn(question.criteria, choice)) {
			throw invalid(`${path}.choice must be one of the requested labels`);
		}
		const { probabilities, confidence } = readDistribution();
		if (labels.some((label) => probabilities[label] > probabilities[choice])) {
			throw invalid(`${path}.choice must have the highest probability`);
		}
		return { ...answer, type: 'choice', choice, probabilities, confidence };
	}

	const score = numberInRange(answer.score, 'score', question.criteria.length - 1);
	const { probabilities, confidence } = readDistribution();
	const expectedScore = labels.reduce(
		(sum, label) => sum + Number(label) * probabilities[label],
		0,
	);
	if (Math.abs(score - expectedScore) > ROUNDING_TOLERANCE * (labels.length - 1)) {
		throw invalid(`${path}.score does not match the probability-weighted level index`);
	}
	const legend =
		answer.legend ?? Object.fromEntries(question.criteria.map((level, i) => [String(i), level]));
	if (
		!isPlainObject(legend) ||
		Object.keys(legend).length !== labels.length ||
		!labels.every((label) => hasOwn(legend, label) && isEntry(legend[label]))
	) {
		throw invalid(`${path}.legend must describe every requested level by its index`);
	}
	return {
		...answer,
		type: 'score',
		score,
		probabilities,
		confidence,
		legend: legend as Record<string, EntryType>,
	};
}

/**
 * Checks the body against the standard result: every question answered, no
 * unrequested answers. `requestModel` fills `model` when the provider omits it.
 */
export function normalizeResponse(
	call: RawSystemOneCall,
	questions: SystemOneQuestions,
	requestModel?: string,
): SystemOneResult {
	const context: ErrorContext = { requestId: call.requestId, statusCode: call.statusCode };
	const result = unwrapEnvelope(parseResponseBody(call.body, context), context);

	if (!isPlainObject(result)) {
		throw protocolError(
			`The decision model returned an unexpected response: expected a JSON object, got ${describeType(result)}`,
			'Expected a System One result { model, answers, usage } from POST /v1/systemone.',
			context,
		);
	}

	const body = normalizeJeffResult(result, questions);
	const answers = body.answers;
	if (!isPlainObject(answers)) {
		const providerMessage = answers === undefined ? extractProviderErrorMessage(body) : undefined;
		if (providerMessage !== undefined) {
			throw protocolError(
				`The decision model returned no answers: ${providerMessage}`,
				`The response contains no answers. ${describeKeys(body)}`,
				context,
			);
		}
		throw protocolError(
			`The decision model returned an invalid result: answers must be an object, got ${describeType(answers)}`,
			`Expected a System One result { model, answers, usage } with one answer per question ID. ${describeKeys(body)}`,
			context,
		);
	}

	const quote = (ids: string[]) => ids.map((id) => `"${id}"`).join(', ');
	const missing = Object.keys(questions).filter((id) => !hasOwn(answers, id));
	if (missing.length > 0) {
		const received = Object.keys(answers);
		throw protocolError(
			`The decision model returned no answer for question${missing.length > 1 ? 's' : ''} ${quote(missing)}`,
			`Every question ID sent must appear under \`answers\`. Received answers for: ${received.length > 0 ? quote(received) : 'none'}.`,
			context,
		);
	}

	const unexpected = Object.keys(answers).find((id) => !hasOwn(questions, id));
	if (unexpected !== undefined) {
		throw protocolError(
			`The decision model returned an unrequested answer for "${unexpected}"`,
			'Only the requested question IDs should appear under answers.',
			context,
		);
	}

	// Object.fromEntries keeps keys like "__proto__" as plain data properties.
	const checkedAnswers = Object.fromEntries(
		Object.entries(questions).map(([id, question]) => [
			id,
			checkAnswer(id, answers[id], call.questions?.[id] ?? question, context),
		]),
	);

	// The provider may resolve an alias to a different model name.
	const model =
		typeof body.model === 'string' && body.model.trim() !== '' ? body.model : requestModel;
	if (!model?.trim()) {
		throw protocolError(
			'The decision model returned no model name',
			'Provide a model ID in the request or the System One response.',
			context,
		);
	}
	return {
		...body,
		model,
		answers: checkedAnswers,
		usage: normalizeUsage(body.usage, context),
	};
}
