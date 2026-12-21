import type { IExecuteFunctions, INodeExecutionData, INodeProperties } from 'n8n-workflow';
import { updateDisplayOptions } from 'n8n-workflow';

import { executeDecision, optionalEntry, readLabel } from '../../shared/decision';
import {
	decisionOptionsProperty,
	inputModeProperty,
	modelProperty,
	stateProperties,
} from '../../shared/descriptions';
import type {
	DecisionType,
	EntryType,
	SystemOneQuestion,
	SystemOneQuestions,
} from '../../shared/types';
import { SystemOneProtocolError } from '../../shared/types';
import { isPlainObject, parseQuestionsJson, SUPPORTED_QUESTION_TYPES } from '../../shared/validate';

const QUESTIONS_JSON_EXAMPLE = JSON.stringify(
	{
		is_refund_request: {
			type: 'noul',
			instructions: 'Does the customer ask for their money back?',
		},
		topic: {
			type: 'choice',
			instructions: 'What is the message mainly about?',
			criteria: {
				billing: 'Payments, invoices or charges',
				shipping: 'Delivery, tracking or returns',
				other: null,
			},
		},
		urgency: {
			type: 'score',
			instructions: 'How urgent is the message?',
			criteria: ['Not urgent', 'Somewhat urgent', 'Very urgent'],
		},
	},
	null,
	2,
);

const properties: INodeProperties[] = [
	modelProperty,
	...stateProperties,
	inputModeProperty({
		name: 'questionsInputMode',
		displayName: 'Questions Input',
		description: 'How to define the questions',
		fieldsDescription: 'Add each question with its own fields',
		jsonDescription: 'Provide the standard questions object as JSON',
	}),
	{
		displayName: 'Questions',
		name: 'questionsUi',
		type: 'fixedCollection',
		placeholder: 'Add Question',
		typeOptions: {
			multipleValues: true,
			minRequiredFields: 1,
			sortable: true,
		},
		default: {},
		required: true,
		displayOptions: {
			show: {
				questionsInputMode: ['fields'],
			},
		},
		description:
			'Questions answered about the same input in one request. Each question is evaluated independently.',
		options: [
			{
				displayName: 'Question',
				name: 'question',
				values: [
					{
						displayName: 'Answer Type',
						name: 'type',
						type: 'options',
						noDataExpression: true,
						options: [
							{
								name: 'Choice',
								value: 'choice',
								description: 'Pick the best matching label from a list of options',
							},
							{
								name: 'Score',
								value: 'score',
								description: 'Rate the input on an ordered rubric of levels, lowest first',
							},
							{
								name: 'Yes/No (Noul)',
								value: 'noul',
								description: 'Probability that the answer to a yes/no question is yes',
							},
						],
						default: 'noul',
						description: 'The kind of question, which determines the answer format',
					},
					{
						displayName: 'ID',
						name: 'id',
						type: 'string',
						required: true,
						default: '',
						placeholder: 'e.g. is_refund_request',
						description:
							'Key of the answer under <code>answers</code> in the output. Must be unique and is never sent to the model.',
					},
					{
						displayName: 'Instructions',
						name: 'instructions',
						type: 'string',
						typeOptions: {
							rows: 2,
						},
						default: '',
						placeholder: 'e.g. Does `ticket.text` ask for a refund?',
						description:
							"Optional for choice and score. A yes/no question needs instructions, 'Yes Means' or 'No Means'. TypeSafe accepts expressions returning objects or arrays. Use text for Jeff-1.",
					},
					{
						displayName: 'Levels',
						name: 'scoreLevels',
						type: 'string',
						required: true,
						typeOptions: {
							rows: 4,
						},
						default: '',
						displayOptions: {
							show: {
								type: ['score'],
							},
						},
						placeholder: 'Not urgent\nSomewhat urgent\nVery urgent',
						description:
							'Enter at least two levels, lowest first, one per line. An expression can supply a JSON array. The score is the expected level index, starting at 0.',
					},
					{
						displayName: 'No Means',
						name: 'falseDescription',
						type: 'string',
						default: '',
						displayOptions: {
							show: {
								type: ['noul'],
							},
						},
						placeholder: 'e.g. The customer asks about anything else',
						description: 'Optional description of what a no answer means',
					},
					{
						displayName: 'Options',
						name: 'choiceOptions',
						type: 'string',
						required: true,
						typeOptions: {
							rows: 4,
						},
						default: '',
						displayOptions: {
							show: {
								type: ['choice'],
							},
						},
						placeholder:
							'billing: Payments, invoices or charges\nshipping: Delivery or tracking\nother',
						description:
							'Enter one option per line as <code>label</code> or <code>label: description</code>. An expression can supply a JSON object mapping labels to descriptions.',
					},
					{
						displayName: 'Yes Means',
						name: 'trueDescription',
						type: 'string',
						default: '',
						displayOptions: {
							show: {
								type: ['noul'],
							},
						},
						placeholder: 'e.g. The customer explicitly asks for their money back',
						description: 'Optional description of what a yes answer means',
					},
				],
			},
		],
	},
	{
		displayName: 'Questions (JSON)',
		name: 'questionsJson',
		type: 'json',
		default: QUESTIONS_JSON_EXAMPLE,
		required: true,
		displayOptions: {
			show: {
				questionsInputMode: ['json'],
			},
		},
		description:
			'The standard questions object keyed by question ID. Each entry contains a type (<code>noul</code>, <code>choice</code> or <code>score</code>), instructions and criteria.',
	},
	decisionOptionsProperty,
];

export const description: INodeProperties[] = updateDisplayOptions(
	{
		show: {
			resource: ['decision'],
			operation: ['multi'],
		},
	},
	properties,
);

interface QuestionFieldEntry {
	id?: unknown;
	type?: unknown;
	instructions?: unknown;
	trueDescription?: unknown;
	falseDescription?: unknown;
	choiceOptions?: unknown;
	scoreLevels?: unknown;
}

export function splitLines(text: string): string[] {
	return text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

/** One option per line: `label` or `label: description`, split at the first colon. */
export function parseChoiceOptionLines(
	text: string,
	questionId = '',
): Record<string, string | null> {
	const where = questionId ? ` in question "${questionId}"` : '';
	const criteria: Array<[string, string | null]> = [];
	const seen = new Set<string>();
	for (const line of splitLines(text)) {
		const colon = line.indexOf(':');
		const label = (colon === -1 ? line : line.slice(0, colon)).trim();
		const description = colon === -1 ? '' : line.slice(colon + 1).trim();
		if (!label) {
			throw new SystemOneProtocolError(
				`Choice option without a label${where}: "${line}"`,
				'Write each option as "label" or "label: description".',
			);
		}
		if (seen.has(label)) {
			throw new SystemOneProtocolError(
				`Duplicate choice option "${label}"${where}`,
				'Each option label must be unique within a question.',
			);
		}
		seen.add(label);
		criteria.push([label, description || null]);
	}
	// Object.fromEntries keeps labels such as "__proto__" as plain keys.
	return Object.fromEntries(criteria);
}

function buildQuestion(id: string, entry: QuestionFieldEntry): SystemOneQuestion {
	const type = readLabel(entry.type ?? 'noul', 'Answer type');
	if (!(SUPPORTED_QUESTION_TYPES as readonly string[]).includes(type)) {
		throw new SystemOneProtocolError(
			`Unsupported question type "${type}" in question "${id}"`,
			`Use one of: ${SUPPORTED_QUESTION_TYPES.join(', ')}.`,
		);
	}
	const instructions = optionalEntry(entry.instructions, `Instructions for "${id}"`);
	const withInstructions = instructions ? { instructions } : {};

	switch (type as DecisionType) {
		case 'noul': {
			const trueDescription = optionalEntry(entry.trueDescription, `Yes description for "${id}"`);
			const falseDescription = optionalEntry(entry.falseDescription, `No description for "${id}"`);
			const criteria: { true?: EntryType; false?: EntryType } = {};
			if (trueDescription) criteria.true = trueDescription;
			if (falseDescription) criteria.false = falseDescription;
			return {
				type: 'noul',
				...withInstructions,
				...(trueDescription || falseDescription ? { criteria } : {}),
			};
		}
		// Expressions may supply the criteria as JSON instead of lines of text.
		case 'choice':
			return {
				type: 'choice',
				...withInstructions,
				criteria: isPlainObject(entry.choiceOptions)
					? (entry.choiceOptions as Record<string, EntryType>)
					: parseChoiceOptionLines(
							readLabel(entry.choiceOptions, `Choice options for "${id}"`),
							id,
						),
			};
		case 'score':
			return {
				type: 'score',
				...withInstructions,
				criteria: Array.isArray(entry.scoreLevels)
					? (entry.scoreLevels as EntryType[])
					: splitLines(readLabel(entry.scoreLevels, `Score levels for "${id}"`)),
			};
	}
}

/** Per-type rules (labels, level count, ...) are left to `validateQuestions`. */
export function buildQuestionsFromFields(entries: QuestionFieldEntry[]): SystemOneQuestions {
	if (entries.length === 0) {
		throw new SystemOneProtocolError(
			'No questions defined',
			"Add at least one question to 'Questions', or switch 'Questions Input' to 'Using JSON'.",
		);
	}
	const questions: Array<[string, SystemOneQuestion]> = [];
	const seen = new Set<string>();
	entries.forEach((entry, index) => {
		const id = readLabel(entry.id, 'Question ID');
		if (!id) {
			throw new SystemOneProtocolError(
				`Question ${index + 1} has no ID`,
				'Every question needs a unique ID; it becomes the key under `answers` in the output.',
			);
		}
		if (seen.has(id)) {
			throw new SystemOneProtocolError(
				`Duplicate question ID "${id}"`,
				'Question IDs must be unique within a request.',
			);
		}
		seen.add(id);
		questions.push([id, buildQuestion(id, entry)]);
	});
	return Object.fromEntries(questions);
}

export async function execute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const inputMode = this.getNodeParameter('questionsInputMode', itemIndex, 'fields') as string;
	const questions =
		inputMode === 'json'
			? parseQuestionsJson(this.getNodeParameter('questionsJson', itemIndex, ''))
			: buildQuestionsFromFields(
					this.getNodeParameter('questionsUi.question', itemIndex, []) as QuestionFieldEntry[],
				);

	return await executeDecision.call(this, itemIndex, questions);
}
