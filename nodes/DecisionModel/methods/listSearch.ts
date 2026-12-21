import type {
	ILoadOptionsFunctions,
	INodeListSearchItems,
	INodeListSearchResult,
} from 'n8n-workflow';

import { getProvider } from '../shared/baseUrl';
import { getHttpStatus, toNodeError } from '../shared/errors';
import { listModels } from '../shared/transport';
import { CREDENTIAL_TYPE, type SystemOneModel } from '../shared/types';

// Offered when a preset server has no `GET /v1/models` endpoint.
const PRESET_MODELS = { typesafe: 'jev-latest', jeff: 'jeff-1' };

function textField(model: SystemOneModel, field: string): string {
	const value = model.data[field];
	return typeof value === 'string' ? value.trim() : '';
}

function toListItem(model: SystemOneModel): INodeListSearchItems {
	const name = textField(model, 'name');
	const description = textField(model, 'description');
	return {
		name: name && name !== model.id ? `${name} (${model.id})` : model.id,
		value: model.id,
		...(description ? { description } : {}),
	};
}

export async function searchModels(
	this: ILoadOptionsFunctions,
	filter?: string,
): Promise<INodeListSearchResult> {
	const needle = (filter ?? '').trim().toLowerCase();
	const credentials = await this.getCredentials(CREDENTIAL_TYPE);

	let models: SystemOneModel[];
	try {
		// Shown in the editor, so keep the wait short.
		models = await listModels.call(this, { timeout: 20_000, maxRetries: 1, credentials });
	} catch (error) {
		// Other failures (bad API key, unreachable server) are shown instead of an empty list.
		if (![404, 405, 501].includes(getHttpStatus(error) ?? 0)) {
			throw toNodeError(this.getNode(), error);
		}
		const provider = getProvider(credentials);
		models = provider === 'custom' ? [] : [{ id: PRESET_MODELS[provider], data: {} }];
	}

	const results = models
		.map(toListItem)
		.filter(
			(item) =>
				!needle ||
				item.name.toLowerCase().includes(needle) ||
				String(item.value).toLowerCase().includes(needle),
		)
		.sort((a, b) =>
			a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
		);

	return { results };
}
