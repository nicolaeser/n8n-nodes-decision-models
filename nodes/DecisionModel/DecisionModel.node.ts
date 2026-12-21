import {
	NodeConnectionTypes,
	NodeOperationError,
	type IExecuteFunctions,
	type INodeExecutionData,
	type INodeType,
	type INodeTypeDescription,
} from 'n8n-workflow';

import { decisionDescription, decisionOperations } from './actions/decision';
import { modelDescription, modelOperations } from './actions/model';
import { searchModels } from './methods/listSearch';
import { toNodeError } from './shared/errors';
import { DEFAULT_CONCURRENCY, getDecisionOptions } from './shared/output';
import { testDecisionModelApi, throwIfExecutionCancelled } from './shared/transport';
import type { DecisionModelResource, OperationExecute } from './shared/types';
import { hasOwn } from './shared/validate';

const router: Record<DecisionModelResource, Record<string, OperationExecute>> = {
	decision: decisionOperations,
	model: modelOperations,
};

function resolveOperation(
	this: IExecuteFunctions,
	resource: string,
	operation: string,
	itemIndex: number,
): OperationExecute {
	if (!hasOwn(router, resource)) {
		throw new NodeOperationError(this.getNode(), `The resource "${resource}" is not supported`, {
			itemIndex,
		});
	}
	const operations = router[resource];
	if (!hasOwn(operations, operation)) {
		throw new NodeOperationError(
			this.getNode(),
			`The operation "${operation}" is not supported for resource "${resource}"`,
			{ itemIndex },
		);
	}
	return operations[operation];
}

/** Read from item 0, decision resource only. */
function getConcurrency(this: IExecuteFunctions, itemCount: number): number {
	if (itemCount === 0) return DEFAULT_CONCURRENCY;
	try {
		const resource = this.getNodeParameter('resource', 0) as string;
		if (resource !== 'decision') return DEFAULT_CONCURRENCY;
		return getDecisionOptions.call(this, 0).concurrency;
	} catch {
		// Invalid parameters surface per item when the operation runs.
		return DEFAULT_CONCURRENCY;
	}
}

export class DecisionModel implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Decision Model',
		name: 'decisionModel',
		icon: {
			light: 'file:../../icons/decisionModel.svg',
			dark: 'file:../../icons/decisionModel.dark.svg',
		},
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Ask yes/no, choice and score questions to decision models that implement the System One standard (TypeSafe Jev, Jeff-1 and compatible servers)',
		defaults: {
			name: 'Decision Model',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'decisionModelApi',
				required: true,
				testedBy: 'testDecisionModelApi',
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Decision',
						value: 'decision',
					},
					{
						name: 'Model',
						value: 'model',
					},
				],
				default: 'decision',
			},
			...decisionDescription,
			...modelDescription,
		],
	};

	methods = {
		credentialTest: {
			testDecisionModelApi,
		},
		listSearch: {
			searchModels,
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		throwIfExecutionCancelled(this);
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const concurrency = getConcurrency.call(this, items.length);

		const runItem = async (itemIndex: number) => {
			const resource = this.getNodeParameter('resource', itemIndex) as string;
			const operation = this.getNodeParameter('operation', itemIndex) as string;
			const execute = resolveOperation.call(this, resource, operation, itemIndex);
			return await execute.call(this, itemIndex);
		};

		for (let start = 0; start < items.length; start += concurrency) {
			const end = Math.min(start + concurrency, items.length);
			const indexes = Array.from({ length: end - start }, (_, i) => start + i);
			const outcomes = await Promise.allSettled(indexes.map(runItem));
			// Cancellation takes precedence over Continue On Fail for individual items.
			throwIfExecutionCancelled(this);

			// Input order keeps the output order and the first reported error deterministic.
			for (const [position, outcome] of outcomes.entries()) {
				const itemIndex = indexes[position];
				const pairedItem = { item: itemIndex };
				if (outcome.status === 'fulfilled') {
					for (const item of outcome.value) returnData.push({ ...item, pairedItem });
					continue;
				}
				const nodeError = toNodeError(this.getNode(), outcome.reason, itemIndex);
				if (!this.continueOnFail()) throw nodeError;
				returnData.push({ json: { error: nodeError.message }, pairedItem });
			}
		}

		return [returnData];
	}
}
