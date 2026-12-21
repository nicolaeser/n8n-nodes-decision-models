import type { IExecuteFunctions, INodeExecutionData, INodeProperties } from 'n8n-workflow';
import { updateDisplayOptions } from 'n8n-workflow';

import { executeDecision, getQuestionId, optionalEntry } from '../../shared/decision';
import {
	decisionOptionsProperty,
	inputModeProperty,
	modelProperty,
	questionIdProperty,
	stateProperties,
} from '../../shared/descriptions';
import type { EntryType, ScoreQuestion } from '../../shared/types';
import { SystemOneProtocolError } from '../../shared/types';
import { HOSTED_MAX_SCORE_LEVELS, MIN_SCORE_LEVELS, parseJsonInput } from '../../shared/validate';

const properties: INodeProperties[] = [
	modelProperty,
	...stateProperties,
	questionIdProperty,
	{
		displayName: 'Instructions',
		name: 'instructions',
		type: 'string',
		typeOptions: { rows: 3 },
		default: '',
		placeholder: 'e.g. How severe is the reported issue?',
		description:
			'What the model rates, e.g. "How urgent is `ticket.text`?". TypeSafe accepts expressions returning objects or arrays. Use text for Jeff-1.',
	},
	inputModeProperty({
		name: 'criteriaInputMode',
		displayName: 'Levels Input',
		description: 'How to define the ordered levels of the rubric',
		fieldsDescription: 'Add each level in its own field, lowest first',
		jsonDescription: 'Provide the standard criteria array as JSON, lowest first',
	}),
	{
		displayName: 'Levels',
		name: 'scoreLevels',
		type: 'fixedCollection',
		typeOptions: {
			multipleValues: true,
			minRequiredFields: MIN_SCORE_LEVELS,
			sortable: true,
		},
		placeholder: 'Add Level',
		default: {},
		required: true,
		displayOptions: {
			show: {
				criteriaInputMode: ['fields'],
			},
		},
		description: `Ordered levels of the rubric, lowest first. At least two are required; the hosted TypeSafe API accepts up to ${HOSTED_MAX_SCORE_LEVELS}. The position of a level is its index in the result, starting at 0.`,
		options: [
			{
				displayName: 'Level',
				name: 'level',
				values: [
					{
						displayName: 'Description',
						name: 'description',
						type: 'string',
						required: true,
						default: '',
						placeholder: 'e.g. Cosmetic; no impact to functionality',
						description: 'What this level means. The model only sees the description.',
					},
				],
			},
		],
	},
	{
		displayName: 'Levels (JSON)',
		name: 'criteriaJson',
		type: 'json',
		default:
			'[\n  "Cosmetic; no impact to functionality",\n  "Broken feature, but a workaround exists",\n  "Blocking issue; no workaround exists"\n]',
		required: true,
		displayOptions: {
			show: {
				criteriaInputMode: ['json'],
			},
		},
		description: `Level descriptions ordered lowest first. Provide at least two levels. Use text for portability across providers. TypeSafe accepts up to ${HOSTED_MAX_SCORE_LEVELS} levels and supports JSON objects and arrays. Jeff-1 uses text descriptions.`,
	},
	{
		displayName:
			"The result's <code>score</code> is the probability-weighted expected level index (0 = first level), so it can fall between two levels, e.g. 1.48. <code>legend</code> maps each index to its level and <code>probabilities</code> gives the probability of each level.",
		name: 'scoreResultNotice',
		type: 'notice',
		default: '',
	},
	decisionOptionsProperty,
];

export const description: INodeProperties[] = updateDisplayOptions(
	{ show: { resource: ['decision'], operation: ['score'] } },
	properties,
);

function readLevelsFields(this: IExecuteFunctions, itemIndex: number): EntryType[] {
	const entries = this.getNodeParameter('scoreLevels.level', itemIndex, []) as Array<{
		description?: unknown;
	}>;

	return entries.map((entry, position) => {
		const level = optionalEntry(entry.description, `Level ${position + 1}`);
		if (!level) {
			throw new SystemOneProtocolError(
				`Level ${position + 1} has no description`,
				"Enter a description for every level in 'Levels' or remove the empty level",
			);
		}
		return level;
	});
}

// Keeps each entry's JSON type and position; the question validation reports invalid levels.
function readLevelsJson(this: IExecuteFunctions, itemIndex: number): EntryType[] {
	const parsed = parseJsonInput(
		this.getNodeParameter('criteriaJson', itemIndex, '') as unknown,
		'Levels (JSON)',
	);
	if (!Array.isArray(parsed)) {
		throw new SystemOneProtocolError(
			'Levels (JSON) must be a JSON array',
			'Use the standard score criteria format, ordered lowest first, e.g. ["Low", "Medium", "High"]',
		);
	}
	return parsed.map((level: unknown) =>
		typeof level === 'string' ? level.trim() : level,
	) as EntryType[];
}

function buildScoreQuestion(this: IExecuteFunctions, itemIndex: number): ScoreQuestion {
	const instructions = optionalEntry(
		this.getNodeParameter('instructions', itemIndex, ''),
		'Instructions',
	);
	const mode = this.getNodeParameter('criteriaInputMode', itemIndex, 'fields') as 'fields' | 'json';
	const criteria =
		mode === 'json' ? readLevelsJson.call(this, itemIndex) : readLevelsFields.call(this, itemIndex);

	return { type: 'score', ...(instructions ? { instructions } : {}), criteria };
}

export async function execute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const questionId = getQuestionId.call(this, itemIndex);
	return await executeDecision.call(this, itemIndex, {
		[questionId]: buildScoreQuestion.call(this, itemIndex),
	});
}
