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
import type { NoulQuestion } from '../../shared/types';
import { SystemOneProtocolError } from '../../shared/types';
import { hasEntryContent, isEntry, isPlainObject, parseJsonInput } from '../../shared/validate';

type NoulCriteria = NonNullable<NoulQuestion['criteria']>;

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
		placeholder: 'e.g. Is the customer asking to speak to a human agent?',
		description:
			'Ask about one condition, e.g. "Does `ticket.text` ask for a refund?". Optional when criteria are set. TypeSafe accepts expressions returning objects or arrays. Use text for Jeff-1.',
	},
	inputModeProperty({
		name: 'criteriaInputMode',
		displayName: 'Criteria Input',
		description: 'How to define the optional criteria that clarify what yes and no mean',
		fieldsDescription: 'Describe what yes and no mean in separate fields',
		jsonDescription: 'Provide the standard criteria object as JSON',
	}),
	{
		displayName: 'Criteria',
		name: 'noulCriteria',
		type: 'collection',
		placeholder: 'Add Criterion',
		default: {},
		description:
			'Optional descriptions of what a yes and a no mean. Add them when the boundary between yes and no is subtle.',
		displayOptions: {
			show: {
				criteriaInputMode: ['fields'],
			},
		},
		options: [
			{
				displayName: 'Yes Means',
				name: 'true',
				type: 'string',
				typeOptions: { rows: 2 },
				default: '',
				placeholder: 'e.g. Mentions a prior attempt, ticket, or that they have asked before',
				description: 'What a yes (<code>true</code>) answer means',
			},
			{
				displayName: 'No Means',
				name: 'false',
				type: 'string',
				typeOptions: { rows: 2 },
				default: '',
				placeholder: 'e.g. No sign of any previous contact',
				description: 'What a no (<code>false</code>) answer means',
			},
		],
	},
	{
		displayName: 'Criteria (JSON)',
		name: 'criteriaJson',
		type: 'json',
		default: '{\n  "true": "",\n  "false": ""\n}',
		description:
			'The standard noul criteria object: <code>{ "true": "...", "false": "..." }</code>. Each description may be a string, object or array; empty ones are left out.',
		displayOptions: {
			show: {
				criteriaInputMode: ['json'],
			},
		},
	},
	decisionOptionsProperty,
];

export const description: INodeProperties[] = updateDisplayOptions(
	{ show: { resource: ['decision'], operation: ['noul'] } },
	properties,
);

/**
 * Drops outcomes without content and trims text. Unknown keys and invalid
 * values are kept so the question validation reports them with their path.
 */
function withoutEmptyOutcomes(criteria: Record<string, unknown>): NoulCriteria {
	const described: Array<[string, unknown]> = [];
	for (const [outcome, value] of Object.entries(criteria)) {
		if (value === undefined || (isEntry(value) && !hasEntryContent(value))) continue;
		described.push([outcome, typeof value === 'string' ? value.trim() : value]);
	}
	return Object.fromEntries(described) as NoulCriteria;
}

function readCriteriaJson(this: IExecuteFunctions, itemIndex: number): NoulCriteria {
	const raw = this.getNodeParameter('criteriaJson', itemIndex, '') as unknown;
	if (typeof raw === 'string' && raw.trim() === '') return {};

	const parsed = parseJsonInput(raw, 'Criteria (JSON)');
	if (parsed === null) return {};
	if (!isPlainObject(parsed)) {
		throw new SystemOneProtocolError(
			'Criteria (JSON) must be a JSON object',
			'Use the standard noul criteria format: { "true": "...", "false": "..." }',
		);
	}
	return withoutEmptyOutcomes(parsed);
}

function readCriteriaFields(this: IExecuteFunctions, itemIndex: number): NoulCriteria {
	const fields = this.getNodeParameter('noulCriteria', itemIndex, {}) as Record<string, unknown>;
	return withoutEmptyOutcomes({ true: fields.true, false: fields.false });
}

function buildNoulQuestion(this: IExecuteFunctions, itemIndex: number): NoulQuestion {
	const instructions = optionalEntry(
		this.getNodeParameter('instructions', itemIndex, ''),
		'Instructions',
	);
	const mode = this.getNodeParameter('criteriaInputMode', itemIndex, 'fields') as 'fields' | 'json';
	const criteria =
		mode === 'json'
			? readCriteriaJson.call(this, itemIndex)
			: readCriteriaFields.call(this, itemIndex);

	const hasCriteria = Object.keys(criteria).length > 0;
	if (!instructions && !hasCriteria) {
		throw new SystemOneProtocolError(
			'Instructions or criteria are required',
			"Enter the yes/no question in 'Instructions', or describe what yes or no means in 'Criteria'",
		);
	}

	const question: NoulQuestion = { type: 'noul' };
	if (instructions) question.instructions = instructions;
	if (hasCriteria) question.criteria = criteria;
	return question;
}

export async function execute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const questionId = getQuestionId.call(this, itemIndex);
	return await executeDecision.call(this, itemIndex, {
		[questionId]: buildNoulQuestion.call(this, itemIndex),
	});
}
