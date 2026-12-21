import type { IAuthenticate, ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

import { authHeaders, getApiKey, PROVIDER_BASE_URLS } from '../nodes/DecisionModel/shared/baseUrl';

export class DecisionModelApi implements ICredentialType {
	name = 'decisionModelApi';

	displayName = 'Decision Model API';

	icon: Icon = {
		light: 'file:../icons/decisionModel.svg',
		dark: 'file:../icons/decisionModel.dark.svg',
	};

	// The README covers every provider (TypeSafe, Jeff-1, custom servers), not only TypeSafe.
	documentationUrl = 'https://www.npmjs.com/package/n8n-nodes-decision-models#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'Provider',
			name: 'provider',
			type: 'options',
			options: [
				{
					name: 'TypeSafe (Jev)',
					value: 'typesafe',
					description: `Hosted TypeSafe AI API at ${PROVIDER_BASE_URLS.typesafe}`,
				},
				{
					name: 'Jeff-1 (Local Server)',
					value: 'jeff',
					description: `Jeff-1 server, defaults to ${PROVIDER_BASE_URLS.jeff}`,
				},
				{
					name: 'Custom (Any System One Compatible Server)',
					value: 'custom',
					description:
						'Any server that implements the System One standard, e.g. NVIDIA Dynamo or llama.cpp llama-server',
				},
			],
			default: 'typesafe',
			description: 'Which decision model server to connect to',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: '',
			placeholder: 'e.g. https://decisions.example.com',
			description:
				'Origin of the System One compatible server, without the /v1 suffix. The node calls /v1/systemone and /v1/models on this server.',
			hint: `Required for Custom. Leave blank for Jeff-1 at ${PROVIDER_BASE_URLS.jeff}. A trailing slash or /v1 is removed automatically.`,
			displayOptions: {
				show: {
					provider: ['custom', 'jeff'],
				},
			},
		},
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			description:
				'Sent as a Bearer token in the Authorization header. Leave empty for servers without authentication, such as a local Jeff-1 server.',
		},
	];

	authenticate: IAuthenticate = async (credentials, requestOptions) => ({
		...requestOptions,
		headers: { ...requestOptions.headers, ...authHeaders(getApiKey(credentials)) },
	});
}
