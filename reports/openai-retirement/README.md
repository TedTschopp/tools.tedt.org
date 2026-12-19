# AI Chat Window: OpenAI API retirement migration

Prepared 2026-12-19, local branch `codex/openai-2027-retirement`, base
`ce35d7b3de9c3a32b560752726c7be0f5137ffd9`. This is separate from the YesterdAI edition gap.
The maintained source is `tool-src/tools/ai-chat-window.html`; the tested built route is
`/ai-chat-window.html`. Nothing was pushed, merged or published, and no credentials changed.

## Confirmed choices and requests

The [deprecation page](https://developers.openai.com/api/docs/deprecations) identifies the
January 14, 2027 retirement of the four former GPT-4 built-ins. The other two former choices,
`o3-mini` and `o4-mini`, already retired in October 2026. Their saved aliases and dated
snapshots recover gracefully, including plain IDs and namespaced `provider::model` IDs.

| Former choices | New built-in choice | Request profile |
| --- | --- | --- |
| GPT-4o mini, GPT-4o, GPT-4.1 mini, GPT-4.1 | GPT-6 Luna (default) | `reasoning_effort: none`, 4,096 completion tokens |
| o4-mini | GPT-6.1 Terra | `reasoning_effort: none`, 4,096 completion tokens |
| o3-mini | GPT-6.2 Sol | `reasoning_effort: low`, 8,192 completion tokens |

Official model pages confirm text and streaming through Chat Completions for
[Luna](https://developers.openai.com/api/docs/models/gpt-6-luna),
[Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra), and
[Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol).
The application retains `POST https://api.openai.com/v1/chat/completions`, `messages`,
`stream: true` and the existing SSE response parser. Known GPT-6 models use `developer`
for the system instructions, an explicit effort and `max_completion_tokens`. All requests
omit temperature. No tools are sent. Sol requires nonzero effort; its token limit includes
reasoning, so live tests must check for truncation. Partial output remains available when
length limits, refusals, filtering or stream errors occur, and submit becomes usable again.
EOF processes the last buffered line; a completion signal and visible text are required for
success. Malformed or interrupted streams report failure and release their reader.

The [deployment checklist](https://developers.openai.com/api/docs/guides/deployment-checklist)
recommends Responses for new projects and for reasoning with tools. This existing text-only
client remains on the supported endpoint. A future endpoint migration should be evaluated
separately. All three built-in parameter profiles have mocked browser coverage.

## Storage and discovery

- Namespace migration runs first, retaining the existing `openai_prompt_*` to
  `ai_chat_window_*` migration behavior. Current and legacy plain model IDs recover.
- Only affected OpenAI selections are replaced. The same model name on the local provider
  remains local. Valid custom selections keep their exact IDs and request behavior; fine-tune
  organization/name suffixes are opaque and do not determine the endpoint capability.
- Original changed model identifiers are saved once in `ai_chat_window_model_migration_v1`.
  This record contains no keys, drafts or history. A short notice explains an active replacement.
- Drafts, prompt history, API-key storage, provider filter, local API style and base URL are
  preserved. The model selector is rebuilt before asynchronous discovery to avoid replacing
  a custom choice if the user submits while discovery is pending.
- Successful discovery filters retired built-ins and obvious non-chat endpoint families.
  It retains saved custom IDs even if omitted by discovery. `/v1/models` does not prove every
  arbitrary discovered ID works with chat; unknown custom choices still depend on their API
  contract and permissions. No silent model substitution follows a chat error.
- Discovery network, malformed JSON/data, and HTTP failures retain built-in and saved choices
  and display the failure. Access to a listed or fallback model still requires the user's project
  permission; it was not verified live.

## Build and validation

`ai-chat-window-models.mjs` is maintained source and is explicitly copied by
`scripts/prepare-tools.mjs`. Historical source inventory is not rewritten. `public/` and
`dist/` remain ignored. Run the normal build before checking the actual route.

```sh
npm ci
npm run build
npm test
npm run preview -- --port 4322
TOOLS_BASE_URL=http://127.0.0.1:4322 npx playwright test tests/browser/ai-chat-window.spec.ts --reporter=list
```

Use Node 26 as required by the repository README. Astro 7's preview command starts a daemon
and returns; setting `TOOLS_BASE_URL` lets Playwright reuse it without treating that return
as a server failure. In the provided Cloud sandbox, npm cache and Astro telemetry/config
needed writable `/tmp` paths; see the project-level test log for the exact environment flags.

The normal build verifies launch URLs and local assets. New tests exercise the built page
with synthetic keys and intercept all external traffic. They cover fresh profiles, current
and legacy saved profiles, snapshots, custom IDs, reloads, pending discovery, local providers,
all three built-in requests, discovery failures, HTTP 400/401/403/429/500, and SSE limits,
refusals and API errors. No real account keys or model requests were used.

Generated tracked catalog/route files showed baseline drift from earlier source changes.
Those unrelated regenerated differences were restored; this patch retains maintained source,
its new asset registration and scoped verification evidence.

## Remaining verification and release

- **Quality:** mocked replies test transport/UI behavior, not real model quality. Compare
  representative prompts against saved results before release.
- **Latency:** no live latency is measured; browser test duration is local fixture execution.
- **Cost:** no live spending is measured. Standard input/output rates per million tokens
  are Luna $0.10/$0.50, Terra $1/$5, Sol $2/$10 on the linked model pages. Cached input,
  cache writes, reasoning, processing tiers, region and actual usage affect cost. The UI does
  not present a fabricated cost estimate. There is no automatic retry or paid fallback.

After separate release approval, verify project access, streaming CORS, one short public prompt
per intended choice, prompt fidelity, and token-limit behavior with a personal test key.
Test the live origin with both a fresh profile and a backed-up existing profile; local tests
cannot verify browser storage at `tools.tedt.org`. Only then use the normal Pages release flow.
No release action is authorized by this change.

For rollback, revert the source and asset registration and rebuild through the existing
publication process after approval. The model migration backup preserves previous IDs for
inspection or manual restoration. Do not clear site data: that would erase user drafts and
keys. Once a model is shut down, restoring its ID cannot restore service. Keep a tested active
choice or the configured local provider available; API failures leave the draft intact and
show an error for the user to act on.

The subsequent [local diff review](REVIEW.md) records fixes to custom-ID preservation and stream completion handling, with new regression coverage.
