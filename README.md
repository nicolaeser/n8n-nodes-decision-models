<img src="icons/decisionModel.svg" alt="" width="64" height="64">

# n8n-nodes-decision-models

An n8n node for System One decision models such as TypeSafe Jev and Jeff-1. Ask yes/no questions, classify input and score it on a rubric. You get typed JSON probabilities back that you can route on with **If** or **Switch**. Several questions about the same input go out in one request. The node also works as an AI agent tool.

Image inputs and `box` questions are not supported yet.

## Installation

On a self-hosted n8n instance, open **Settings → Community Nodes**, select **Install** and enter `n8n-nodes-decision-models`. See the [n8n installation guide](https://docs.n8n.io/integrations/community-nodes/installation/).

## Credentials

Create a **Decision Model API** credential and select a provider.

| Provider              | Base URL                               | Model example          | API key          |
| --------------------- | -------------------------------------- | ---------------------- | ---------------- |
| TypeSafe (Jev)        | `https://api.typesafe.ai`              | `jev-latest`           | TypeSafe API key |
| Jeff-1 (Local Server) | `http://127.0.0.1:8079`, editable      | `jeff-1`               | Optional         |
| Custom                | Your server, including any path prefix | An ID from that server | Optional         |

The node calls `/v1/systemone` and `/v1/models` below the base URL, and removes a trailing `/v1`. Enter the key without the `Bearer ` prefix. URLs with embedded credentials, query strings or fragments are rejected, and redirects are not followed. **Test** calls `GET /v1/models`. If your server only implements inference, skip the test and set **Model** to **ID**.

When n8n runs in Docker and Jeff-1 on the host, use `http://host.docker.internal:8079` and bind Jeff to an interface the container can reach. On Linux, start n8n with `--add-host=host.docker.internal:host-gateway`. Keep the **Jeff-1** preset when you change the address, so that the node keeps using Jeff's request format.

## Operations

| Operation                         | Returns                                       | Expression                          |
| --------------------------------- | --------------------------------------------- | ----------------------------------- |
| Decision → Ask Yes/No (Noul)      | Probability of yes, from 0 to 1               | `{{ $json.answers.answer.noul }}`   |
| Decision → Classify (Choice)      | Most likely label, with probabilities         | `{{ $json.answers.answer.choice }}` |
| Decision → Score (Rubric)         | Probability-weighted level index, lowest is 0 | `{{ $json.answers.answer.score }}`  |
| Decision → Ask Multiple Questions | One answer per question ID                    | `{{ $json.answers.topic.choice }}`  |
| Model → Get Many                  | One item per model                            |                                     |

Single-question operations use the question ID `answer` by default. Enter questions and criteria with fields, or as JSON in the System One format. **State Source** sets the input the model judges: **Text**, **Fields**, **JSON** or **Entire Input Item**. Dot-separated field names build nested objects. Binary data is never sent.

## Example: route a support ticket

Add **Decision Model** after a node that outputs a `message` field. Select **Decision → Ask Multiple Questions**, set **State** to `{{ $json.message }}` and **Questions Input** to **Using JSON**:

```json
{
	"refund": {
		"type": "noul",
		"instructions": "Does the customer ask for a refund?",
		"criteria": { "true": "Requests money back", "false": "Only asks about policy" }
	},
	"topic": {
		"type": "choice",
		"criteria": { "billing": "Charges and invoices", "other": null }
	},
	"urgency": {
		"type": "score",
		"criteria": ["Can wait", "Needs attention today", "Service blocked"]
	}
}
```

The result for a billing ticket looks like this:

```json
{
	"model": "jev-latest",
	"answers": {
		"refund": { "type": "noul", "noul": 0.94 },
		"topic": {
			"type": "choice",
			"choice": "billing",
			"confidence": 0.91,
			"probabilities": { "billing": 0.91, "other": 0.09 }
		},
		"urgency": {
			"type": "score",
			"score": 1.3,
			"confidence": 0.5,
			"probabilities": { "0": 0.1, "1": 0.5, "2": 0.4 },
			"legend": { "0": "Can wait", "1": "Needs attention today", "2": "Service blocked" }
		}
	},
	"usage": { "input_tokens": 84, "output_tokens": 3 }
}
```

Route on `{{ $json.answers.topic.choice }}` in **Switch**, or flag refunds in **If** with `{{ $json.answers.refund.noul >= 0.9 }}`.

The node validates every answer before it reaches your workflow. Each question needs an answer of the right type. Probabilities must be in range and sum to 1, within 0.01. Labels and levels must match the request. Extra provider fields such as `latency_ms` are passed through.

## Options

- **Output Mode**: **Result Only** (default) or **Merge With Input Item**, which writes the result to **Output Field** (`decision`) and keeps binary data.
- **Concurrency**: Parallel requests, from 1 (default) to 32. Output order and item links are preserved.
- **Timeout**: Per attempt, 60 seconds by default.
- **Max Retries**: 2 by default. Retries connection errors and HTTP 408, 429 and 5xx, honoring `Retry-After` for up to 60 seconds. A retried request may be billed again.

With **On Error → Continue**, a failed item outputs an `error` field instead of stopping the workflow.

## Provider notes

- **TypeSafe** accepts up to 255 labels per choice question and 10 levels per score question.
- **Jeff-1**: The node converts requests to Jeff's format and Jeff's flat responses back to the standard result. `model` and `latency_ms` can't be used as question IDs. Array state must be a list of messages with string `content`; wrap other arrays in an object.
- **Custom** servers receive the standard System One request unchanged. Standard results, gateway envelopes and flat Jeff-style answers are accepted.

Reference contracts: [TypeSafe SDK](https://www.npmjs.com/package/@typesafe-ai/sdk), [TypeSafe OpenAPI schema](https://api.typesafe.ai/openapi.json), [Jeff-1 server](https://github.com/Gestalt-Lab/jeff/blob/main/scripts/jev_clf_server.py).

## Development

Requires Node.js 24. `npm run test:n8n` also needs Docker.

```sh
npm ci
npm run lint
npm test          # build, then unit and integration tests
npm run test:n8n  # run the packed node in a real n8n container
```

`npm run dev` starts n8n with the node loaded. `JEFF=1 node test/mock-system-one-server.mjs` starts a local test server on `127.0.0.1:8079`. Leave out `JEFF=1` for a generic System One server.

## Release

GitHub Actions publishes to npm with provenance, which n8n requires for verified community nodes. Set up [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for `publish.yml`, or add an `NPM_TOKEN` secret to the `main` environment. Update `CHANGELOG.md`, then run `npm run release` on a clean `main` or `master` branch. Pushing the version tag, for example `0.1.0`, starts the publish workflow.

## Credits

The node icon was designed by Claude (Anthropic).

## License

[MIT](LICENSE.md)
