/**
 * Test helpers: load the compiled modules from dist/ (run `npm run build` first,
 * `npm test` does that) and a minimal n8n context for the transport.
 */
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { NodeApiError } = require('n8n-workflow');

/** Requires a compiled module, e.g. `loadDist('nodes/DecisionModel/shared/validate')`. */
export function loadDist(modulePath) {
	const file = join(root, 'dist', `${modulePath}.js`);
	if (!existsSync(file)) {
		throw new Error(`${file} not found. Run "npm run build" before the tests (npm test does).`);
	}
	return require(file);
}

/** A minimal INode for error constructors. */
export const TEST_NODE = {
	id: 'test-node',
	name: 'Decision Model',
	type: 'n8n-nodes-decision-models.decisionModel',
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
};

/** Asserts that `fn` throws a SystemOneProtocolError whose message matches `pattern`. */
export function protocolErrorMatching(pattern) {
	return (error) => {
		if (error?.name !== 'SystemOneProtocolError') {
			throw new Error(`Expected SystemOneProtocolError, got ${error?.name}: ${error?.message}`);
		}
		if (pattern && !pattern.test(error.message)) {
			throw new Error(`Message "${error.message}" does not match ${pattern}`);
		}
		return true;
	};
}

/**
 * Minimal stand-in for n8n's `httpRequestWithAuthentication` built on fetch:
 * applies the compiled credential's `authenticate`, resolves `baseURL` + `url`,
 * honours `timeout`, `json`, `returnFullResponse` and `ignoreHttpStatusErrors`
 * like n8n does. As in n8n-core, anything the request throws is wrapped in a
 * NodeApiError, so connection errors arrive with the code in `httpCode`.
 */
export function createHttpHelper(credentials, log = []) {
	const { DecisionModelApi } = loadDist('credentials/DecisionModelApi.credentials');
	const credentialType = new DecisionModelApi();
	return async function httpRequestWithAuthentication(
		credentialTypeName,
		requestOptions,
		additional,
	) {
		if (credentialTypeName !== credentialType.name) {
			throw new Error(`Unexpected credential type ${credentialTypeName}`);
		}
		try {
			// n8n-core converts the request target (requestPath) to a string first.
			// n8n otherwise looks up the credential again without an item index.
			const resolved =
				additional?.credentialsDecrypted?.data ??
				(typeof credentials === 'function' ? await credentials(0) : credentials);
			const options = await credentialType.authenticate(resolved, {
				...requestOptions,
				url: String(requestOptions.url),
			});
			return await sendRequest(options, log);
		} catch (error) {
			throw new NodeApiError(TEST_NODE, error);
		}
	};
}

async function sendRequest(options, log) {
	const url = `${options.baseURL ?? ''}${options.url}`;
	const headers = { ...(options.headers ?? {}) };
	let body;
	if (options.body !== undefined) {
		body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
	}
	log.push({ method: options.method ?? 'GET', url, headers, body: body && JSON.parse(body) });
	const signal = options.timeout ? AbortSignal.timeout(options.timeout) : undefined;
	let response;
	try {
		response = await fetch(url, {
			method: options.method ?? 'GET',
			headers,
			body,
			signal,
			redirect: options.disableFollowRedirect ? 'manual' : 'follow',
		});
	} catch (error) {
		if (error?.name === 'TimeoutError') {
			throw Object.assign(new Error(`timeout of ${options.timeout}ms exceeded`), {
				code: 'ECONNABORTED',
			});
		}
		// axios reports the socket error code at the top level; fetch nests it in `cause`.
		throw Object.assign(new Error(error?.cause?.message ?? error?.message), {
			code: error?.cause?.code,
		});
	}
	const text = await response.text();
	let parsed = text;
	if (options.json && text) {
		try {
			parsed = JSON.parse(text);
		} catch {
			parsed = text;
		}
	}
	const responseHeaders = Object.fromEntries(response.headers.entries());
	if (response.status >= 400 && !options.ignoreHttpStatusErrors) {
		throw Object.assign(new Error(`Request failed with status code ${response.status}`), {
			response: { status: response.status, data: parsed, headers: responseHeaders },
		});
	}
	if (options.returnFullResponse) {
		return {
			statusCode: response.status,
			statusMessage: response.statusText,
			headers: responseHeaders,
			body: parsed,
		};
	}
	return parsed;
}

function getPath(object, path) {
	return path.split('.').reduce((value, key) => (value == null ? undefined : value[key]), object);
}

/**
 * Minimal IExecuteFunctions / ILoadOptionsFunctions for running the compiled
 * node or transport outside n8n. `parameters` may be an object (same for every
 * item) or a function `(itemIndex) => object`.
 */
export function createContext({
	credentials,
	parameters = {},
	items = [{ json: {} }],
	continueOnFail = false,
	log = [],
} = {}) {
	const parametersFor = typeof parameters === 'function' ? parameters : () => parameters;
	return {
		requests: log,
		getInputData: () => items,
		getNode: () => TEST_NODE,
		continueOnFail: () => continueOnFail,
		getCredentials: async (type, itemIndex = 0) => {
			if (type !== 'decisionModelApi') throw new Error(`Unexpected credential type ${type}`);
			return typeof credentials === 'function' ? credentials(itemIndex) : credentials;
		},
		getNodeParameter(name, itemIndex, fallback, options) {
			let value = getPath(parametersFor(itemIndex), name);
			if (value === undefined) {
				if (arguments.length < 3) throw new Error(`Could not get parameter "${name}"`);
				value = fallback;
			}
			if (options?.extractValue && value && typeof value === 'object' && value.__rl) {
				return value.value;
			}
			return value;
		},
		helpers: { httpRequestWithAuthentication: createHttpHelper(credentials, log) },
	};
}
