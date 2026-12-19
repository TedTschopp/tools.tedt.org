# Validation log — 2026-12-19

Base: `ce35d7b3de9c3a32b560752726c7be0f5137ffd9`.
Runtime: Node 26.15.1, Chromium 156 / Playwright 1.64.1.

| Check | Result |
| --- | --- |
| `npm ci --cache /tmp/npm-cache` | Passed with committed lockfile; no lock changes. |
| `npm run build` | Passed: 112 tools, 244 HTML pages, 6,113 published files, zero missing-asset failures. Analytics check passed for 239 eligible HTML pages. |
| `npm test` | 222 tests passed, zero failures. Includes six model/storage contract tests. |
| Built `/ai-chat-window.html` browser suite | 30 passed, zero failures. Fresh/existing profiles, legacy IDs, custom IDs, reload/pending discovery, local provider, model requests, discovery and API errors, refusal/truncation/stream failures, custom fine-tune suffixes, interrupted/malformed streams, and final SSE/native Ollama frames without trailing newlines. |
| `git diff --check` | Passed. |
| Live API / production origin storage | Not run: no approved personal test credentials accessible; production traffic was not used. |

The browser test intercepts OpenAI, local-server and third-party requests and uses only
synthetic placeholders. It loads the generated page and its local module/assets from the
normal Astro preview server. There are no billable model calls in this suite.

Environment setup resolved without user action: default npm cache and Astro telemetry paths
were unwritable. Cache/config were redirected to `/tmp`, telemetry disabled for the command,
and the repository-required Node 26 runtime installed locally from the official Node release
with its published checksum verified. Chromium is local to `/workspace/playwright-browsers`.
Astro 7 preview runs as a daemon; tests use its explicit URL.

```sh
ASTRO_TELEMETRY_DISABLED=1 XDG_CACHE_HOME=/tmp/astro-cache XDG_CONFIG_HOME=/tmp/astro-config PATH=/workspace/node26/bin:$PATH npm run build
TOOLS_BASE_URL=http://127.0.0.1:4322 PLAYWRIGHT_BROWSERS_PATH=/workspace/playwright-browsers PATH=/workspace/node26/bin:$PATH npx playwright test tests/browser/ai-chat-window.spec.ts --reporter=list
```

Only the chat browser suite ran; unrelated tool browser/worker suites were not run because
this change does not alter their runtime paths. The normal build and Node suite passed.
Full logs are in the sibling `openai-retirement-project/validation/` handoff folder.

[Review findings and fixes](REVIEW.md) record the corrected custom-model filtering and stream completion behavior. Final verification logs are in the project handoff folder.
