# Self-hosted deployment branch

This branch tracks the v2.3.7 application source. Build the application with the root Dockerfile. Host configuration, credentials, release promotion and backups belong to the operator's deployment environment.

- Anthropic native searches keep their citations and no longer enter the application tool dispatcher. [Upstream PR #22807](https://github.com/lobehub/lobehub/pull/22807)
- OpenAI Responses tools retain compatible schemas for ordinary requests and tool-search declarations. [Upstream PR #23978](https://github.com/lobehub/lobehub/pull/23978)
- Long-lived messaging connections can forward events through `INTERNAL_APP_URL`. The Discord callback override still takes precedence. QQ delivery diagnostics record event categories and response status.
- Model and messenger attachment reads can use the configured internal application and S3 endpoints for owned files. Signed object reads retain the public Host, path and query for storage-side verification. Browser clients use the original public URLs.

The deployment branch's GitHub Actions workflow runs focused protocol, callback and attachment tests. Build and promotion remain explicit operations.
