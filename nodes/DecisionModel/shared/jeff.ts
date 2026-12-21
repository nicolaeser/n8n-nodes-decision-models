/**
 * GestaltLabs' server has a narrower request schema and returns flat answers.
 * See scripts/jev_clf_server.py and jev_clf/schema.py in Gestalt-Lab/jeff.
 */
import type { DecisionModelProvider } from './baseUrl';
import type {
	EntryType,
	JeffNoulQuestion,
	PreparedQuestion,
	SystemOneQuestion,
	SystemOneQuestions,
	SystemOneState,
} from './types';
import { SystemOneProtocolError } from './types';
import {
	hasOwn,
	isFiniteNumber,
	isPlainObject,
	prepareHostedQuestions,
	questionPath,
} from './validate';

function jeffText(value: EntryType | undefined, path: string): string {
	if (value === undefined || value === null) return '';
	if (typeof value === 'string') return value;
	throw new SystemOneProtocolError(
		`Jeff-1 requires text at ${path}`,
		'Use a string for each instruction and description, or choose a provider supporting structured entries.',
	);
}

function jeffQuestion(id: string, question: SystemOneQuestion): PreparedQuestion {
	if (id === 'model' || id === 'latency_ms') {
		throw new SystemOneProtocolError(
			`Jeff-1 reserves the question ID "${id}"`,
			'Choose another ID to avoid overwriting the server response metadata.',
		);
	}

	const instructions = jeffText(question.instructions, questionPath(id, 'instructions'));
	switch (question.type) {
		case 'noul': {
			if (!question.criteria) return { ...question, instructions };
			// Jeff looks up the literal label names when rendering descriptions.
			const criteria: NonNullable<JeffNoulQuestion['criteria']> = {};
			for (const key of ['true', 'false'] as const) {
				const value = question.criteria[key];
				if (value !== undefined && value !== null) {
					criteria[key === 'true' ? 'yes' : 'no'] = jeffText(
						value,
						questionPath(id, 'criteria', key),
					);
				}
			}
			return { ...question, instructions, criteria };
		}
		case 'choice':
			for (const [label, entry] of Object.entries(question.criteria)) {
				jeffText(entry, questionPath(id, 'criteria', label));
			}
			return { ...question, instructions };
		case 'score':
			return {
				...question,
				instructions,
				criteria: question.criteria.map((level, index) =>
					jeffText(level, questionPath(id, 'criteria', index)),
				),
			};
	}
}

/** Adapt validated questions without changing the user input or the shared SDK schema. */
export function prepareQuestions(
	questions: SystemOneQuestions,
	provider: DecisionModelProvider,
	state?: SystemOneState,
): Record<string, PreparedQuestion> {
	if (provider === 'typesafe') return prepareHostedQuestions(questions);
	if (provider !== 'jeff') return questions;

	// Jeff joins only the content fields of message arrays. Other arrays
	// would silently lose some or all of the input.
	if (
		Array.isArray(state) &&
		(!state.every(
			(entry): entry is { content: string } =>
				isPlainObject(entry) && typeof entry.content === 'string',
		) ||
			!state.some((entry) => entry.content.trim() !== ''))
	) {
		throw new SystemOneProtocolError(
			'Jeff-1 expects a list of messages with text content',
			'Use objects with a "content" string, or wrap the array in a JSON object to keep it intact.',
		);
	}

	return Object.fromEntries(
		Object.entries(questions).map(([id, question]) => [id, jeffQuestion(id, question)]),
	);
}

/** Recognize Jeff's response shape even behind a custom gateway. Prefer standard maps. */
export function normalizeJeffResult(
	body: Record<string, unknown>,
	questions: SystemOneQuestions,
): Record<string, unknown> {
	if (typeof body.model !== 'string' || !isFiniteNumber(body.latency_ms)) return body;
	// A question may itself be named "answers". In Jeff's flat result the
	// value is a single typed answer, while in a standard result it is a map.
	const answersIsQuestion =
		hasOwn(questions, 'answers') &&
		isPlainObject(body.answers) &&
		typeof body.answers.type === 'string';
	if (hasOwn(body, 'answers') && !answersIsQuestion) return body;

	const entries = Object.entries(body);
	const answers = entries.filter(([key]) => hasOwn(questions, key));
	if (answers.length === 0) return body;
	return {
		...Object.fromEntries(entries.filter(([key]) => !hasOwn(questions, key))),
		answers: Object.fromEntries(answers),
	};
}
