import type { ICredentialDataDecryptedObject, IDataObject } from 'n8n-workflow';

import { SystemOneProtocolError } from './types';

export type DecisionModelProvider = 'typesafe' | 'jeff' | 'custom';

export const PROVIDER_BASE_URLS: Readonly<
	Record<Exclude<DecisionModelProvider, 'custom'>, string>
> = {
	typesafe: 'https://api.typesafe.ai',
	jeff: 'http://127.0.0.1:8079',
};

type CredentialData = ICredentialDataDecryptedObject | IDataObject;

export function getProvider(credentials: CredentialData): DecisionModelProvider {
	const { provider } = credentials;
	// A partial import may have a custom address and token but no provider.
	// Never send that token to the default host.
	if (provider === undefined && (credentials.baseUrl === undefined || credentials.baseUrl === '')) {
		return 'typesafe';
	}
	if (provider === 'typesafe' || provider === 'jeff' || provider === 'custom') return provider;
	throw new SystemOneProtocolError(
		'Unknown provider in the Decision Model API credential',
		'Choose TypeSafe (Jev), Jeff-1 (Local Server) or Custom in the credential.',
	);
}

export function getApiKey(credentials: CredentialData): string {
	const key = credentials.apiKey;
	if (key === undefined) return '';
	if (typeof key !== 'string' || /[\r\n]/.test(key)) {
		throw new SystemOneProtocolError('The API key must be a single line of text');
	}
	return key.trim();
}

export function authHeaders(apiKey: string): IDataObject {
	return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

// The one validated request target for credential tests, model lists and decisions.
export function resolveBaseUrl(credentials: CredentialData): string {
	const provider = getProvider(credentials);
	if (provider === 'typesafe') return PROVIDER_BASE_URLS.typesafe;

	const input = credentials.baseUrl;
	if (provider === 'jeff' && (input === undefined || input === '')) return PROVIDER_BASE_URLS.jeff;
	if (typeof input !== 'string' || !input.trim()) {
		throw new SystemOneProtocolError(
			'No base URL set in the Decision Model API credential',
			'Enter the address of the System One server, e.g. https://decisions.example.com.',
		);
	}

	const url = input.trim();
	// Reject ambiguous URLs before WHATWG parsing can silently repair them.
	if (!/^https?:\/\/[^/]/i.test(url) || /[\s\\]/.test(url) || !URL.canParse(url)) {
		throw new SystemOneProtocolError(
			'The base URL in the Decision Model API credential is invalid',
			'Use a full HTTP or HTTPS address, e.g. https://decisions.example.com or http://127.0.0.1:8079.',
		);
	}
	const parsed = new URL(url);
	if (parsed.username || parsed.password) {
		throw new SystemOneProtocolError(
			'The base URL must not include a username or password',
			'Remove the login details from the URL and use the API Key field for Bearer authentication.',
		);
	}
	if (url.includes('?') || url.includes('#')) {
		throw new SystemOneProtocolError(
			'The base URL in the Decision Model API credential must not contain a query string or fragment',
		);
	}

	const prefix = parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '').replace(/\/+$/, '');
	return parsed.origin + prefix;
}
