import type { IExecuteFunctions, INodeExecutionData, INodeProperties } from 'n8n-workflow';
import { updateDisplayOptions } from 'n8n-workflow';

import { executeDecision, getQuestionId, optionalEntry, readLabel } from '../../shared/decision';
import {
	decisionOptionsProperty,
	inputModeProperty,
	modelProperty,
	questionIdProperty,
	stateProperties,
} from '../../shared/descriptions';
import type { ChoiceQuestion } from '../../shared/types';
import { SystemOneProtocolError } from '../../shared/types';
import { HOSTED_MAX_CHOICE_LABELS, isPlainObject, parseJsonInput } from '../../shared/validate';

type ChoiceCriteria = ChoiceQuestion['criteria'];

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
		placeholder: 'e.g. Which department should handle this support ticket?',
		description:
			'Ask the model to pick one option, e.g. "Which language is `snippet.code` written in?". TypeSafe accepts expressions returning objects or arrays. Use text for Jeff-1.',
	},
	inputModeProperty({
		name: 'criteriaInputMode',
		displayName: 'Options Input',
		description: 'How to define the options the model picks from',
		fieldsDescription: 'Add each option with a label and an optional description',
		jsonDescription: 'Provide the standard criteria object as JSON',
	}),
	{
		displayName: 'Options to Choose From',
		name: 'choiceOptions',
		type: 'fixedCollection',
		typeOptions: {
			multipleValues: true,
			minRequiredFields: 1,
			sortable: true,
		},
		placeholder: 'Add Option',
		default: {},
		required: true,
		description: `The full list of options the model picks from, each with a label and an optional description. The hosted TypeSafe API accepts up to ${HOSTED_MAX_CHOICE_LABELS} options.`,
		hint: 'Add a catch-all option such as "other" if the list might not cover every input',
		displayOptions: {
			show: {
				criteriaInputMode: ['fields'],
			},
		},
		options: [
			{
				displayName: 'Option',
				name: 'option',
				values: [
					{
						displayName: 'Label',
						name: 'label',
						type: 'string',
						required: true,
						default: '',
						placeholder: 'e.g. billing',
						description:
							'Name of the option. The model sees it and returns it as the choice, so keep it short and descriptive.',
					},
					{
						displayName: 'Description',
						name: 'description',
						type: 'string',
						typeOptions: { rows: 2 },
						default: '',
						placeholder: 'e.g. Invoices, charges, refunds or payment methods',
						description:
							'What the option covers, to tell it apart from the other options. Leave empty when the label speaks for itself.',
					},
				],
			},
		],
	},
	{
		displayName: 'Options (JSON)',
		name: 'criteriaJson',
		type: 'json',
		default:
			'{\n  "billing": "Invoices, charges, refunds or payment methods",\n  "technical": "Bugs, errors or how-to questions",\n  "other": null\n}',
		required: true,
		description: `The standard choice criteria object: <code>{ "label": "description" }</code>. Use <code>null</code> as the description when the label speaks for itself. Descriptions may also be objects or arrays. The hosted TypeSafe API accepts up to ${HOSTED_MAX_CHOICE_LABELS} options.`,
		displayOptions: {
			show: {
				criteriaInputMode: ['json'],
			},
		},
	},
	decisionOptionsProperty,
];

export const description: INodeProperties[] = updateDisplayOptions(
	{ show: { resource: ['decision'], operation: ['choice'] } },
	properties,
);

/**
 * Labels are trimmed and must be unique, a blank description becomes `null`.
 * Other values are kept so the question validation reports them with their path.
 */
function toCriteria(pairs: Array<[label: string, description: unknown]>): ChoiceCriteria {
	const criteria: Array<[string, unknown]> = [];
	const seen = new Set<string>();
	pairs.forEach(([rawLabel, rawDescription], position) => {
		const label = rawLabel.trim();
		if (label === '') {
			throw new SystemOneProtocolError(
				`Option ${position + 1} has no label`,
				'Enter a label for every option or remove the empty option',
			);
		}
		if (seen.has(label)) {
			throw new SystemOneProtocolError(
				`The option label "${label}" is used more than once`,
				'Each option needs a unique label',
			);
		}
		seen.add(label);
		const text = typeof rawDescription === 'string' ? rawDescription.trim() : rawDescription;
		criteria.push([label, text === '' || text === undefined ? null : text]);
	});
	// Object.fromEntries defines own properties, so labels such as "__proto__" stay plain keys.
	return Object.fromEntries(criteria) as ChoiceCriteria;
}

function readCriteriaJson(this: IExecuteFunctions, itemIndex: number): ChoiceCriteria {
	const parsed = parseJsonInput(
		this.getNodeParameter('criteriaJson', itemIndex, '') as unknown,
		'Options (JSON)',
	);
	if (!isPlainObject(parsed)) {
		throw new SystemOneProtocolError(
			'Options (JSON) must be a JSON object',
			'Use the standard choice criteria format: { "label": "description", "other": null }',
		);
	}
	return toCriteria(Object.entries(parsed));
}

function readCriteriaFields(this: IExecuteFunctions, itemIndex: number): ChoiceCriteria {
	const entries = this.getNodeParameter('choiceOptions.option', itemIndex, []) as Array<{
		label?: unknown;
		description?: unknown;
	}>;
	return toCriteria(
		entries.map((entry) => [readLabel(entry.label, 'Option label'), entry.description]),
	);
}

function buildChoiceQuestion(this: IExecuteFunctions, itemIndex: number): ChoiceQuestion {
	const instructions = optionalEntry(
		this.getNodeParameter('instructions', itemIndex, ''),
		'Instructions',
	);
	const mode = this.getNodeParameter('criteriaInputMode', itemIndex, 'fields') as 'fields' | 'json';
	const criteria =
		mode === 'json'
			? readCriteriaJson.call(this, itemIndex)
			: readCriteriaFields.call(this, itemIndex);

	if (Object.keys(criteria).length === 0) {
		throw new SystemOneProtocolError(
			'At least one option is required',
			mode === 'json'
				? "Add the options the model picks from to 'Options (JSON)'"
				: "Add the options the model picks from to 'Options to Choose From'",
		);
	}

	return { type: 'choice', ...(instructions ? { instructions } : {}), criteria };
}

export async function execute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const questionId = getQuestionId.call(this, itemIndex);
	return await executeDecision.call(this, itemIndex, {
		[questionId]: buildChoiceQuestion.call(this, itemIndex),
	});
}
