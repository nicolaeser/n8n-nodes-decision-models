// Shared by the decision operations, which add their own display options.
import type { INodeProperties } from 'n8n-workflow';

import { DEFAULT_CONCURRENCY, DEFAULT_OUTPUT_FIELD, MAX_CONCURRENCY } from './output';
import { DEFAULT_MAX_RETRIES, DEFAULT_TIMEOUT_MS, MAX_MAX_RETRIES } from './transport';
import { DEFAULT_QUESTION_ID } from './types';

export const modelProperty: INodeProperties = {
	displayName: 'Model',
	name: 'model',
	type: 'resourceLocator',
	default: { mode: 'list', value: '' },
	required: true,
	description:
		"The decision model to use. The list comes from the server's <code>GET /v1/models</code> endpoint, e.g. <code>jev-latest</code> (TypeSafe) or <code>jeff-1</code> (Jeff-1 local server).",
	modes: [
		{
			displayName: 'From List',
			name: 'list',
			type: 'list',
			placeholder: 'Select a model...',
			typeOptions: {
				searchListMethod: 'searchModels',
				searchable: true,
			},
		},
		{
			displayName: 'ID',
			name: 'id',
			type: 'string',
			placeholder: 'e.g. jev-latest',
		},
	],
};

export const stateProperties: INodeProperties[] = [
	{
		displayName: 'State Source',
		name: 'stateSource',
		type: 'options',
		noDataExpression: true,
		options: [
			{
				name: 'Entire Input Item',
				value: 'inputItem',
				description: 'Send the JSON of the incoming item as the state',
			},
			{
				name: 'Fields',
				value: 'fields',
				description: 'Build a JSON object from name/value pairs',
			},
			{
				name: 'JSON',
				value: 'json',
				description: 'Provide the state as a JSON object, array or string',
			},
			{
				name: 'Text',
				value: 'text',
				description: 'Send plain text as the state',
			},
		],
		default: 'text',
		description:
			'The input the model evaluates. Every question in the request is answered against this state.',
	},
	{
		displayName: 'State',
		name: 'stateText',
		type: 'string',
		typeOptions: {
			rows: 4,
		},
		required: true,
		default: '',
		placeholder: 'e.g. Hi, I was charged twice for my order. Can I get my money back?',
		description: 'The text the model evaluates, e.g. a message, document or transcript',
		displayOptions: {
			show: {
				stateSource: ['text'],
			},
		},
	},
	{
		displayName: 'State Fields',
		name: 'stateFields',
		type: 'fixedCollection',
		placeholder: 'Add Field',
		default: {},
		required: true,
		typeOptions: {
			multipleValues: true,
			minRequiredFields: 1,
			sortable: true,
		},
		description:
			'Fields of the state object. Use dot notation in the name to nest values (e.g. <code>ticket.text</code>), and reference them in instructions with backticks, e.g. "Does `ticket.text` ask for a refund?".',
		displayOptions: {
			show: {
				stateSource: ['fields'],
			},
		},
		options: [
			{
				displayName: 'Field',
				name: 'values',
				values: [
					{
						displayName: 'Name',
						name: 'name',
						type: 'string',
						required: true,
						default: '',
						placeholder: 'e.g. ticket.text',
						description: 'Name of the field. Use dot notation to nest values.',
					},
					{
						displayName: 'Value',
						name: 'value',
						type: 'string',
						default: '',
						description: 'Value of the field',
					},
				],
			},
		],
	},
	{
		displayName: 'State (JSON)',
		name: 'stateJson',
		type: 'json',
		required: true,
		default: '{}',
		description:
			'The state as a JSON object, array or string. Jeff-1 reads arrays as messages with a text <code>content</code> field. Wrap other arrays in an object.',
		displayOptions: {
			show: {
				stateSource: ['json'],
			},
		},
	},
];

export const questionIdProperty: INodeProperties = {
	displayName: 'Question ID',
	name: 'questionId',
	type: 'string',
	required: true,
	default: DEFAULT_QUESTION_ID,
	placeholder: `e.g. ${DEFAULT_QUESTION_ID}`,
	description:
		'Key for this question in the request and its answer under <code>answers</code> in the output',
};

export function inputModeProperty(config: {
	name: string;
	displayName: string;
	description: string;
	fieldsDescription: string;
	jsonDescription: string;
}): INodeProperties {
	return {
		displayName: config.displayName,
		name: config.name,
		type: 'options',
		noDataExpression: true,
		options: [
			{
				name: 'Using Fields Below',
				value: 'fields',
				description: config.fieldsDescription,
			},
			{
				name: 'Using JSON',
				value: 'json',
				description: config.jsonDescription,
			},
		],
		default: 'fields',
		description: config.description,
	};
}

export const decisionOptionsProperty: INodeProperties = {
	displayName: 'Options',
	name: 'options',
	type: 'collection',
	placeholder: 'Add Option',
	default: {},
	options: [
		{
			displayName: 'Concurrency',
			name: 'concurrency',
			type: 'number',
			typeOptions: {
				minValue: 1,
				maxValue: MAX_CONCURRENCY,
				numberPrecision: 0,
			},
			default: DEFAULT_CONCURRENCY,
			description:
				'Number of items sent to the API in parallel. The value of the first item applies to the whole run.',
		},
		{
			displayName: 'Max Retries',
			name: 'maxRetries',
			type: 'number',
			typeOptions: {
				minValue: 0,
				maxValue: MAX_MAX_RETRIES,
				numberPrecision: 0,
			},
			default: DEFAULT_MAX_RETRIES,
			description:
				'How often to retry a request that failed with a connection error, timeout, rate limit or server error (408, 429, 5xx). Retries back off exponentially and honour the Retry-After header.',
		},
		{
			displayName: 'Output Field',
			name: 'outputField',
			type: 'string',
			default: DEFAULT_OUTPUT_FIELD,
			description:
				"Top-level field of the input item the result is written to. Dots are not treated as nesting. Only used when 'Output Mode' is 'Merge With Input Item'.",
			displayOptions: {
				show: {
					outputMode: ['mergeWithInput'],
				},
			},
		},
		{
			displayName: 'Output Mode',
			name: 'outputMode',
			type: 'options',
			options: [
				{
					name: 'Merge With Input Item',
					value: 'mergeWithInput',
					description:
						'Keep input fields and binary attachments and add the result under the output field',
				},
				{
					name: 'Result Only',
					value: 'answerOnly',
					description: 'Output the result as returned by the model: model, answers and usage',
				},
			],
			default: 'answerOnly',
			description: 'What each output item contains',
		},
		{
			displayName: 'Timeout',
			name: 'timeout',
			type: 'number',
			typeOptions: {
				minValue: 1,
				numberPrecision: 0,
			},
			default: DEFAULT_TIMEOUT_MS,
			description:
				'Time in milliseconds to wait for a response before an attempt is aborted. Each retry gets the full time again.',
		},
	],
};
