import type { INodeProperties } from 'n8n-workflow';

import type { ModelOperation, OperationExecute } from '../../shared/types';
import * as getAll from './getAll.operation';

export const modelOperations: Record<ModelOperation, OperationExecute> = {
	getAll: getAll.execute,
};

export const modelDescription: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: {
			show: {
				resource: ['model'],
			},
		},
		options: [
			{
				name: 'Get Many',
				value: 'getAll',
				description: 'Retrieve a list of the models the server offers',
				action: 'Get many models',
			},
		],
		default: 'getAll',
	},
	...getAll.description,
];
