import { NodeOperationError } from 'n8n-workflow';
import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';

import type { EntryType, SystemOneState } from './types';
import { describeType, hasEntryContent, hasOwn, isPlainObject, parseJsonInput } from './validate';

type StateSource = 'text' | 'fields' | 'json' | 'inputItem';

interface StateField {
	name?: unknown;
	value?: unknown;
}

// Path segments that would modify object prototypes instead of creating fields.
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function getModel(this: IExecuteFunctions, itemIndex: number): string {
	const raw = this.getNodeParameter('model', itemIndex, '', { extractValue: true }) as unknown;
	const model = typeof raw === 'string' ? raw.trim() : '';

	if (model === '') {
		throw new NodeOperationError(this.getNode(), 'No model selected', {
			itemIndex,
			description:
				'Select a model from the list or enter a model ID, e.g. "jev-latest" or "jeff-1"',
		});
	}

	return model;
}

export function getState(this: IExecuteFunctions, itemIndex: number): SystemOneState {
	const source = this.getNodeParameter('stateSource', itemIndex, 'text') as StateSource;

	switch (source) {
		case 'text':
			return getTextState.call(this, itemIndex);
		case 'fields':
			return getFieldsState.call(this, itemIndex);
		case 'json':
			return getJsonState.call(this, itemIndex);
		case 'inputItem':
			return getInputItemState.call(this, itemIndex);
		default:
			throw new NodeOperationError(this.getNode(), `Unsupported state source "${String(source)}"`, {
				itemIndex,
			});
	}
}

function getTextState(this: IExecuteFunctions, itemIndex: number): SystemOneState {
	const value = this.getNodeParameter('stateText', itemIndex, '') as unknown;
	// An expression may resolve to an object or array; keep it as structured state.
	const state =
		isPlainObject(value) || Array.isArray(value) ? (value as SystemOneState) : String(value ?? '');
	return ensureNotEmpty.call(this, state, itemIndex);
}

function getFieldsState(this: IExecuteFunctions, itemIndex: number): SystemOneState {
	const fields = this.getNodeParameter('stateFields.values', itemIndex, []) as StateField[];
	const state: IDataObject = {};
	// Only containers created for dot notation may be extended. An object supplied
	// by an expression can refer directly to another item's JSON.
	const containers = new WeakSet<object>();

	for (const [position, field] of fields.entries()) {
		const name = typeof field.name === 'string' ? field.name.trim() : '';
		if (name === '') {
			throw new NodeOperationError(this.getNode(), `State field ${position + 1} has no name`, {
				itemIndex,
				description: 'Enter a name for every state field or remove the empty field',
			});
		}

		setPath.call(this, state, containers, name, toEntry(field.value), itemIndex);
	}

	return ensureNotEmpty.call(this, state, itemIndex);
}

function getJsonState(this: IExecuteFunctions, itemIndex: number): SystemOneState {
	const raw = this.getNodeParameter('stateJson', itemIndex, '{}') as unknown;
	// A blank field is reported as an empty state below rather than as invalid JSON.
	const value =
		typeof raw === 'string' && raw.trim() === '' ? '' : parseJsonInput(raw, 'State (JSON)');

	if (typeof value === 'string' || isPlainObject(value) || Array.isArray(value)) {
		return ensureNotEmpty.call(this, value as SystemOneState, itemIndex);
	}

	throw new NodeOperationError(
		this.getNode(),
		'State (JSON) must be a JSON object, array or string',
		{
			itemIndex,
			description: `Received ${describeType(value)}. Wrap single values in an object, e.g. {"value": 42}.`,
		},
	);
}

function getInputItemState(this: IExecuteFunctions, itemIndex: number): SystemOneState {
	return ensureNotEmpty.call(this, this.getInputData()[itemIndex].json, itemIndex);
}

function ensureNotEmpty(
	this: IExecuteFunctions,
	state: SystemOneState,
	itemIndex: number,
): SystemOneState {
	if (!hasEntryContent(state)) {
		throw new NodeOperationError(this.getNode(), 'The state is empty', {
			itemIndex,
			description:
				'The model needs input to decide on. Provide text, at least one field, non-empty JSON or a non-empty input item.',
		});
	}
	return state;
}

/** Keeps field values predictable: strings stay strings, expression results keep their JSON type. */
function toEntry(value: unknown): EntryType | number | boolean {
	if (value === undefined) return '';
	if (
		value === null ||
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean'
	) {
		return value;
	}
	if (Array.isArray(value)) return value;
	if (isPlainObject(value)) return value as IDataObject;
	return String(value);
}

/** Sets `value` at a dot-notation `path` such as `ticket.text`. */
function setPath(
	this: IExecuteFunctions,
	target: IDataObject,
	containers: WeakSet<object>,
	path: string,
	value: EntryType | number | boolean,
	itemIndex: number,
): void {
	const segments = path.split('.').map((segment) => segment.trim());

	if (segments.some((segment) => segment === '' || FORBIDDEN_KEYS.has(segment))) {
		throw new NodeOperationError(this.getNode(), `Invalid state field name "${path}"`, {
			itemIndex,
			description:
				'Use names like "text" or "ticket.text": no empty segments and no reserved names (__proto__, constructor, prototype)',
		});
	}

	let current = target;
	for (const segment of segments.slice(0, -1)) {
		const next = current[segment];
		if (!hasOwn(current, segment)) {
			const created: IDataObject = {};
			containers.add(created);
			current[segment] = created;
			current = created;
		} else if (isPlainObject(next) && containers.has(next)) {
			current = next as IDataObject;
		} else {
			throw conflictError.call(this, path, itemIndex);
		}
	}

	const leaf = segments[segments.length - 1];
	if (hasOwn(current, leaf)) {
		throw conflictError.call(this, path, itemIndex);
	}
	current[leaf] = value;
}

function conflictError(this: IExecuteFunctions, path: string, itemIndex: number) {
	return new NodeOperationError(this.getNode(), `State field "${path}" is defined more than once`, {
		itemIndex,
		description:
			'Each state field name must be unique and cannot be both a value and a parent of nested fields (e.g. "ticket" and "ticket.text")',
	});
}
