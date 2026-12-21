import type { INodeProperties } from 'n8n-workflow';

import type { DecisionOperation, OperationExecute } from '../../shared/types';
import * as choice from './choice.operation';
import * as multi from './multi.operation';
import * as noul from './noul.operation';
import * as score from './score.operation';

export const decisionOperations: Record<DecisionOperation, OperationExecute> = {
	noul: noul.execute,
	choice: choice.execute,
	score: score.execute,
	multi: multi.execute,
};

export const decisionDescription: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: {
			show: {
				resource: ['decision'],
			},
		},
		options: [
			{
				name: 'Ask Multiple Questions',
				value: 'multi',
				description:
					'Ask several yes/no, choice and score questions about the same input in one request',
				action: 'Ask multiple questions',
			},
			{
				name: 'Ask Yes/No (Noul)',
				value: 'noul',
				description: 'Get the probability that the answer to a yes/no question is yes',
				action: 'Ask yes or no question',
			},
			{
				name: 'Classify (Choice)',
				value: 'choice',
				description: 'Pick the best matching label from a list of options',
				action: 'Classify into one of several options',
			},
			{
				name: 'Score (Rubric)',
				value: 'score',
				description: 'Rate the input on an ordered rubric of levels, lowest first',
				action: 'Score against rubric',
			},
		],
		default: 'choice',
	},
	...noul.description,
	...choice.description,
	...score.description,
	...multi.description,
];
