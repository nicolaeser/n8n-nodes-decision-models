import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';

import { resolveRequestBehavior } from './transport';
import type { DecisionOptions, SystemOneResult } from './types';

export const DEFAULT_OUTPUT_FIELD = 'decision';
export const DEFAULT_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 32;

// Expressions may supply numbers as text.
function toNumber(value: unknown): number | undefined {
	const parsed =
		typeof value === 'number'
			? value
			: typeof value === 'string' && value.trim() !== ''
				? Number(value)
				: NaN;
	return Number.isFinite(parsed) ? parsed : undefined;
}

export function getDecisionOptions(
	this: IExecuteFunctions,
	itemIndex: number,
): Required<DecisionOptions> {
	const raw = this.getNodeParameter('options', itemIndex, {}) as IDataObject;

	return {
		outputMode: raw.outputMode === 'mergeWithInput' ? 'mergeWithInput' : 'answerOnly',
		outputField:
			typeof raw.outputField === 'string' && raw.outputField.trim() !== ''
				? raw.outputField.trim()
				: DEFAULT_OUTPUT_FIELD,
		concurrency: Math.min(
			MAX_CONCURRENCY,
			Math.max(1, Math.floor(toNumber(raw.concurrency) ?? DEFAULT_CONCURRENCY)),
		),
		...resolveRequestBehavior({
			timeout: toNumber(raw.timeout),
			maxRetries: toNumber(raw.maxRetries),
		}),
	};
}

/** Merge mode keeps the input JSON and binary data; `outputField` is a top-level key. */
export function buildDecisionOutput(
	this: IExecuteFunctions,
	itemIndex: number,
	result: SystemOneResult,
	options: Required<DecisionOptions>,
): INodeExecutionData {
	const resultJson = { ...result } as IDataObject;
	if (options.outputMode !== 'mergeWithInput') return { json: resultJson };

	const input = this.getInputData()[itemIndex];
	return {
		json: { ...input.json, [options.outputField]: resultJson },
		...(input.binary ? { binary: input.binary } : {}),
	};
}
