# Changelog

## 0.1.0 (2026-12-21)

- Added the Decision Model node with yes/no probabilities, classification, rubric scoring and multiple questions in one request. The node also works as an AI agent tool.
- Added TypeSafe Jev, Jeff-1 and custom System One credentials, model discovery and manual model IDs.
- Added field and JSON input, structured expressions, typed answers, provider-specific validation and normalization of Jeff's flat responses.
- Preserved input ordering, item links and binary attachments in merge mode. Added bounded concurrency, timeouts, retry handling and cancellation.
- Bound credentials to each input item, disabled redirects and redacted API keys from provider errors.
- Added automated tests and a Docker smoke test that executes the packed module in n8n against two local servers.
