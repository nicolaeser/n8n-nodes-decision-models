// System One wire types, mirroring the TypeSafe SDK (`@typesafe-ai/sdk`, `src/types.ts`)
// without image assets (`box` questions are not supported).
import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';

export type DecisionType = 'noul' | 'choice' | 'score';

export type EntryType = string | IDataObject | unknown[] | null;

export type SystemOneState = NonNullable<EntryType>;

export interface NoulQuestion {
	type: 'noul';
	instructions?: EntryType;
	criteria?: { true?: EntryType; false?: EntryType } | null;
}

export interface ChoiceQuestion {
	type: 'choice';
	instructions?: EntryType;
	criteria: Record<string, EntryType>;
}

export interface ScoreQuestion {
	type: 'score';
	instructions?: EntryType;
	/** Ordered levels, lowest first. */
	criteria: EntryType[];
}

export type SystemOneQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;

export type SystemOneQuestions = Record<string, SystemOneQuestion>;

export interface SystemOneRequest {
	model: string;
	state: SystemOneState;
	questions: SystemOneQuestions;
}

/** Jeff's server uses literal yes/no keys where System One uses true/false. */
export interface JeffNoulQuestion {
	type: 'noul';
	instructions: string;
	criteria?: { yes?: string; no?: string } | null;
}

export type PreparedQuestion = SystemOneQuestion | JeffNoulQuestion;

export interface NoulAnswer {
	type: 'noul';
	noul: number;
}

export interface ChoiceAnswer {
	type: 'choice';
	choice: string;
	confidence: number;
	probabilities: Record<string, number>;
}

export interface ScoreAnswer {
	type: 'score';
	/** Probability-weighted expected level index. */
	score: number;
	confidence: number;
	probabilities: Record<string, number>;
	legend: Record<string, EntryType>;
}

// Providers may add extension fields (e.g. Dynamo's `x_label_mass`); they are passed through.
export type SystemOneAnswer = (NoulAnswer | ChoiceAnswer | ScoreAnswer) & Record<string, unknown>;

export interface SystemOneUsage {
	input_tokens: number | null;
	output_tokens: number | null;
}

export interface SystemOneResult {
	model: string;
	answers: Record<string, SystemOneAnswer>;
	usage: SystemOneUsage;
	[extension: string]: unknown;
}

export interface RawSystemOneCall {
	body: unknown;
	/** Questions actually sent when the provider needs a different wire representation. */
	questions?: Record<string, PreparedQuestion>;
	statusCode?: number;
	requestId?: string;
}

/**
 * Thrown by helpers without n8n context for invalid input or responses. The
 * execute loop converts it into a NodeOperationError with the item index.
 */
export class SystemOneProtocolError extends Error {
	constructor(
		message: string,
		readonly description?: string,
	) {
		super(message);
		this.name = 'SystemOneProtocolError';
	}
}

export interface SystemOneModel {
	/** The value to send as `model`. */
	id: string;
	/** The entry as returned by the server. */
	data: IDataObject;
}

export interface RequestBehaviorOptions {
	timeout?: number;
	maxRetries?: number;
}

export interface DecisionOptions extends RequestBehaviorOptions {
	outputMode?: 'answerOnly' | 'mergeWithInput';
	outputField?: string;
	concurrency?: number;
}

export type DecisionModelResource = 'decision' | 'model';
export type DecisionOperation = 'noul' | 'choice' | 'score' | 'multi';
export type ModelOperation = 'getAll';

export const CREDENTIAL_TYPE = 'decisionModelApi';

export const DEFAULT_QUESTION_ID = 'answer';

export type OperationExecute = (
	this: IExecuteFunctions,
	itemIndex: number,
) => Promise<INodeExecutionData[]>;
