// Checks the rules the TypeSafe SDK enforces before sending, plus the value
// types of the standard, and reports the exact path of the offending field.
import type { DecisionType, EntryType, SystemOneQuestions } from './types';
import { SystemOneProtocolError } from './types';

export const SUPPORTED_QUESTION_TYPES: readonly DecisionType[] = ['noul', 'choice', 'score'];

export const MIN_SCORE_LEVELS = 2;

// Limits of the hosted TypeSafe API. Compatible servers may allow more.
export const HOSTED_MAX_CHOICE_LABELS = 255;
export const HOSTED_MAX_SCORE_LEVELS = 10;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Safe for keys such as `__proto__`. */
export function hasOwn<T extends object>(target: T, key: string): key is Extract<keyof T, string> {
	return Object.prototype.hasOwnProperty.call(target, key);
}

export function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

export function describeType(value: unknown): string {
	if (value === null) return 'null';
	if (Array.isArray(value)) return 'array';
	return typeof value;
}

/** E.g. `questions.priority.criteria` or `questions["my id"].criteria[1]`. */
export function questionPath(questionId: string, ...segments: Array<string | number>): string {
	let path = 'questions';
	for (const segment of [questionId, ...segments]) {
		if (typeof segment === 'number') path += `[${segment}]`;
		else
			path += /^[A-Za-z_$][\w$]*$/.test(segment) ? `.${segment}` : `[${JSON.stringify(segment)}]`;
	}
	return path;
}

/** A System One entry: text, null, a JSON object or array. Bare numbers and booleans are not. */
export function isEntry(value: unknown): value is EntryType {
	return value === null || typeof value === 'string' || typeof value === 'object';
}

/** Non-blank text, a non-empty array or object. */
export function hasEntryContent(value: unknown): boolean {
	if (typeof value === 'string') return value.trim() !== '';
	if (Array.isArray(value)) return value.length > 0;
	if (isPlainObject(value)) return Object.keys(value).length > 0;
	return false;
}

/** Parses a JSON string; returns other values unchanged. */
export function parseJsonInput(value: unknown, fieldName: string): unknown {
	if (typeof value !== 'string') return value;
	const text = value.trim();
	if (text === '') {
		throw new SystemOneProtocolError(
			`${fieldName} is empty`,
			`Provide valid JSON for ${fieldName}.`,
		);
	}
	let parseError: string;
	try {
		return JSON.parse(text) as unknown;
	} catch (error) {
		parseError = (error as Error).message;
	}
	// Outside the catch block: require-node-api-error only allows n8n errors there.
	throw new SystemOneProtocolError(
		`${fieldName} is not valid JSON`,
		`Could not parse ${fieldName}: ${parseError}`,
	);
}

function invalid(path: string, problem: string, description: string): never {
	throw new SystemOneProtocolError(`Invalid question: ${path} ${problem}`, description);
}

/** Only for the TypeSafe preset. */
export function prepareHostedQuestions(questions: SystemOneQuestions): SystemOneQuestions {
	let prepared: SystemOneQuestions | undefined;
	for (const [id, question] of Object.entries(questions)) {
		if (question.type === 'noul') continue;
		const isScore = question.type === 'score';
		const count = isScore ? question.criteria.length : Object.keys(question.criteria).length;
		const maximum = isScore ? HOSTED_MAX_SCORE_LEVELS : HOSTED_MAX_CHOICE_LABELS;
		if (count > maximum) {
			invalid(
				questionPath(id, 'criteria'),
				`exceeds the TypeSafe limit of ${maximum} ${isScore ? 'levels' : 'labels'} (received ${count})`,
				'Reduce the number of criteria for this question.',
			);
		}
		// The SDK permits null score levels. The hosted OpenAPI schema accepts
		// strings, objects or arrays, so send empty text for undescribed levels.
		if (isScore && question.criteria.includes(null)) {
			prepared ??= { ...questions };
			prepared[id] = { ...question, criteria: question.criteria.map((level) => level ?? '') };
		}
	}
	return prepared ?? questions;
}

export function validateQuestions(questions: SystemOneQuestions): void {
	const ids = Object.keys(questions);
	if (ids.length === 0) {
		throw new SystemOneProtocolError(
			'Invalid questions: at least one question is required',
			'Add a question keyed by an ID of your choice, e.g. {"refund": {"type": "noul", "instructions": "Does the customer ask for a refund?"}}.',
		);
	}
	for (const id of ids) validateQuestion(id, questions[id]);
}

function validateQuestion(id: string, question: unknown): void {
	if (id.trim() === '') {
		throw new SystemOneProtocolError(
			'Invalid question: question IDs must be non-empty strings',
			'Every question needs an ID (its key in the questions object). The ID is echoed as the key under `answers` in the result.',
		);
	}

	if (!isPlainObject(question)) {
		invalid(
			questionPath(id),
			`must be an object, got ${describeType(question)}`,
			'Each question is an object with a `type` ("noul", "choice" or "score"), optional `instructions` and `criteria`.',
		);
	}

	const type = question.type;
	if (typeof type !== 'string' || !(SUPPORTED_QUESTION_TYPES as readonly string[]).includes(type)) {
		const got = typeof type === 'string' ? `"${type}"` : describeType(type);
		const boxHint =
			type === 'box'
				? ' "box" questions need image assets and are not supported by this node.'
				: '';
		invalid(
			questionPath(id, 'type'),
			`must be one of "noul", "choice" or "score", got ${got}`,
			`Supported question types: "noul" (yes/no probability), "choice" (pick one label) and "score" (ordered rubric).${boxHint}`,
		);
	}

	if (question.instructions !== undefined && !isEntry(question.instructions)) {
		invalid(
			questionPath(id, 'instructions'),
			`must be text, a JSON object or an array, got ${describeType(question.instructions)}`,
			'Instructions may be a string, an object or an array. They can reference state paths with backticks, e.g. "Does `ticket.text` ask for a refund?".',
		);
	}

	if (type === 'noul') validateNoul(id, question);
	else if (type === 'choice') validateChoice(id, question);
	else validateScore(id, question);
}

function validateNoul(id: string, question: Record<string, unknown>): void {
	const criteria = question.criteria;
	let hasOutcome = false;

	if (criteria !== undefined && criteria !== null) {
		if (!isPlainObject(criteria)) {
			invalid(
				questionPath(id, 'criteria'),
				`must be an object with "true" and/or "false", got ${describeType(criteria)}`,
				'Noul criteria optionally describe what yes and no mean, e.g. {"true": "The customer asks for a refund", "false": "Any other request"}.',
			);
		}
		for (const [key, outcome] of Object.entries(criteria)) {
			if (key !== 'true' && key !== 'false') {
				invalid(
					questionPath(id, 'criteria', key),
					'is not allowed; noul criteria only accept "true" and "false"',
					'Use "true" to describe what yes means and "false" to describe what no means.',
				);
			}
			if (outcome !== undefined && !isEntry(outcome)) {
				invalid(
					questionPath(id, 'criteria', key),
					`must be text, a JSON object, an array or null, got ${describeType(outcome)}`,
					'Outcome descriptions may be a string, an object or an array.',
				);
			}
			if (hasEntryContent(outcome)) hasOutcome = true;
		}
	}

	if (!hasOutcome && !hasEntryContent(question.instructions)) {
		invalid(
			questionPath(id),
			'needs instructions or at least one criteria outcome',
			'A noul question asks a yes/no question. Provide `instructions` (e.g. "Does the customer ask for a refund?") and/or describe the `criteria` "true" or "false" outcome.',
		);
	}
}

function validateChoice(id: string, question: Record<string, unknown>): void {
	const criteria = question.criteria;
	const path = questionPath(id, 'criteria');

	if (!isPlainObject(criteria)) {
		invalid(
			path,
			`must be an object mapping labels to descriptions, got ${describeType(criteria)}`,
			'Choice criteria map each option label to a description (or null), e.g. {"billing": "Payment or invoice questions", "technical": null}.',
		);
	}

	const labels = Object.keys(criteria);
	if (labels.length === 0) {
		invalid(
			path,
			'must contain at least one label',
			'Add the labels the model may choose from, e.g. {"billing": null, "technical": null}.',
		);
	}

	for (const label of labels) {
		if (label.trim() === '') {
			invalid(
				path,
				'contains an empty label',
				'Every choice label must be a non-empty string; the chosen label is returned as `choice` in the answer.',
			);
		}
		if (!isEntry(criteria[label])) {
			invalid(
				questionPath(id, 'criteria', label),
				`must be text, a JSON object, an array or null, got ${describeType(criteria[label])}`,
				'Label descriptions may be a string, an object, an array, or null when the label speaks for itself.',
			);
		}
	}
}

function validateScore(id: string, question: Record<string, unknown>): void {
	const criteria = question.criteria;
	const path = questionPath(id, 'criteria');

	if (!Array.isArray(criteria)) {
		invalid(
			path,
			`must be an array of levels ordered from lowest to highest, got ${describeType(criteria)}`,
			'Score criteria list the rubric levels lowest first, e.g. ["Not urgent", "Somewhat urgent", "Very urgent"].',
		);
	}

	if (criteria.length < MIN_SCORE_LEVELS) {
		invalid(
			path,
			`must contain at least ${MIN_SCORE_LEVELS} levels, got ${criteria.length}`,
			`Score questions need at least ${MIN_SCORE_LEVELS} ordered levels, lowest first, e.g. ["Not urgent", "Somewhat urgent", "Very urgent"].`,
		);
	}

	criteria.forEach((level: unknown, index: number) => {
		if (!isEntry(level)) {
			invalid(
				questionPath(id, 'criteria', index),
				`must be text, a JSON object, an array or null, got ${describeType(level)}`,
				'Describe each rubric level, ordered from lowest (index 0) to highest, or use null to leave a level undescribed. The answer `score` is the expected level index.',
			);
		}
	});
}

/** Parses and validates the Questions (JSON) parameter. */
export function parseQuestionsJson(value: unknown): SystemOneQuestions {
	const parsed = parseJsonInput(value, 'Questions JSON');

	if (!isPlainObject(parsed)) {
		throw new SystemOneProtocolError(
			`Invalid questions: expected a JSON object keyed by question ID, got ${describeType(parsed)}`,
			'Questions JSON is the standard System One questions map, e.g. {"priority": {"type": "score", "criteria": ["low", "medium", "high"]}, "refund": {"type": "noul", "instructions": "Does the customer ask for a refund?"}}.',
		);
	}

	if (isPlainObject(parsed.questions) && !('type' in parsed.questions)) {
		throw new SystemOneProtocolError(
			'Invalid questions: expected only the questions map, not a full request',
			'Questions JSON should contain just the object keyed by question ID (the value of `questions` in a System One request). Model and state are set by their own parameters.',
		);
	}

	const questions = parsed as unknown as SystemOneQuestions;
	validateQuestions(questions);
	return questions;
}
