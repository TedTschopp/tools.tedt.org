# Local diff review — AI Chat Window

Reviewed the complete migration diff, repository README, source and generated-route contract,
model selection/storage behavior, discovery, request profiles, stream handling and tests.
Both findings are fixed locally on `codex/openai-2027-retirement`.

| Finding | Trigger and consequence | Fix and regression evidence |
| --- | --- | --- |
| High: custom model selection discarded | An otherwise eligible fine-tuned model whose organization or chosen name contains `pro`, `search` or `image` was classified by that suffix as a non-chat model. Rebuilding the selector could overwrite the saved selection with a built-in. | Check capability exclusions on the base model only; preserve the full opaque ID. Unit tests for three names failed before this fix. The built-page browser test verifies the exact saved ID is sent unchanged. This tests ID preservation, not live availability of a fixture model. |
| Medium: incomplete stream reported complete | EOF discarded the last unterminated line, so a final token-limit/error frame could be lost. A connection ending after partial output, malformed JSON, or an empty response could still show `Completed.` | Process the final buffered line, require a completion signal and visible text, report malformed/error/length/refusal frames, preserve partial output, and cancel/release the reader. New browser regressions cover EOF, malformed data, no text, final error/length frames and valid final frames without a newline. |

Native Ollama's `done: true` is accepted as its completion signal and its final NDJSON line
works without a trailing newline. The original OpenAI-compatible local-provider path still
passes. No reasoning parameters or model migrations are added to local-provider requests.

The full 30-case browser suite exercises the actual built `/ai-chat-window.html` route with
all external traffic intercepted, alongside 222 passing Node tests and the normal build.
[TEST-LOG.md](TEST-LOG.md) records commands and results. Unrelated generated catalog/route
drift from the normal build is restored, retaining the scoped source/asset changes.

No account key, live model request, public-origin storage, release, push, merge or deployment
was used. Live account access, streaming CORS, model quality, latency and spending remain
outside this offline review and are still unverified.
