import type { IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';

import { normalizeResponse } from './normalize';
import { buildDecisionOutput, getDecisionOptions } from './output';
import { getModel, getState } from './state';
import { systemOneRequest } from './transport';
import {
	DEFAULT_QUESTION_ID,
	SystemOneProtocolError,
	type EntryType,
	type SystemOneQuestions,
} from './types';
import { isEntry, validateQuestions } from './validate';

// Expression results can be structured even when the editor uses a text field.
export function optionalEntry(value: unknown, field: string): NonNullable<EntryType> | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === 'string') return value.trim() || undefined;
	if (isEntry(value)) return value;
	throw new SystemOneProtocolError(`${field} must be text, a JSON object or an array`);
}

// IDs and labels may be scalars from expressions; objects have no meaningful string form.
export function readLabel(value: unknown, field: string): string {
	if (value === undefined || value === null) return '';
	if (typeof value === 'object') {
		throw new SystemOneProtocolError(`${field} must be a single value`);
	}
	return String(value).trim();
}

export function getQuestionId(this: IExecuteFunctions, itemIndex: number): string {
	const questionId = readLabel(
		this.getNodeParameter('questionId', itemIndex, DEFAULT_QUESTION_ID),
		'Question ID',
	);
	if (questionId === '') {
		throw new SystemOneProtocolError(
			'Question ID is empty',
			"Enter a 'Question ID'. It is the key of the answer under answers in the output.",
		);
	}
	return questionId;
}

/** The round trip shared by the decision operations, which only differ in their questions. */
export async function executeDecision(
	this: IExecuteFunctions,
	itemIndex: number,
	questions: SystemOneQuestions,
): Promise<INodeExecutionData[]> {
	validateQuestions(questions);
	const model = getModel.call(this, itemIndex);
	const state = getState.call(this, itemIndex);
	const options = getDecisionOptions.call(this, itemIndex);

	const call = await systemOneRequest.call(this, { model, state, questions }, options, itemIndex);
	const result = normalizeResponse(call, questions, model);

	return [buildDecisionOutput.call(this, itemIndex, result, options)];
}
