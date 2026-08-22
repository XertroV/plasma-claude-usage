# Claude Usage Widget - Development Guide

## Project Overview

KDE Plasma 6 widget for AI coding usage quotas. Supports multiple providers via config:

| Provider | Credentials | Endpoint(s) |
|----------|-------------|-------------|
| Claude | `~/.claude/.credentials.json` | `api.anthropic.com/api/oauth/usage` |
| Codex | `~/.codex/auth.json` | `chatgpt.com/backend-api/wham/usage` |
| Grok | `~/.grok/auth.json` | `cli-chat-proxy.grok.com/v1/billing` (+ `?format=credits`) |
| Z.ai | flat token `~/.zai`/`~/.zai-*`/`~/.api-zai`, OpenCode `auth.json` | `api.z.ai/.../quota/limit` |
| Kimi | flat token `~/.kimi-for-coding`, OpenCode `kimi-for-coding` slot | `api.kimi.com/coding/v1/usages` |
| OpenCode | multi-account / auth.json | depends on sub-provider |

Parity reference: `~/src/quotas` (Rust CLI) — keep window labeling and auth discovery in sync when quotas changes land.

## Architecture

Pure QML, no external deps:

1. **Credentials**: `Plasma5Support.DataSource` executable engine (`cat $HOME/...`)
2. **API**: QML `XMLHttpRequest`
3. **UI**: Plasma / Kirigami
4. **Response cache**: every API response written via `contents/scripts/cache-response.sh`

## Response cache

Default root: `~/.cache/plasma-claude-usage` (override with `responseCachePath`; disable with `cacheResponses=false`).

```
{root}/responses/{YYYY}/{MM}/{DD}/{HHMMSS}-{ms3}-{provider}-{profileSlug}-{endpoint}.json
{root}/latest/{provider}-{profileSlug}-{endpoint}.json
```

Envelope JSON: `savedAt`, `savedAtMs`, `provider`, `profileId`, `endpoint`, `url`, `httpStatus`, `body` (parsed) / `raw` (on parse failure). Never stores tokens.

Inspect:

```bash
ls ~/.cache/plasma-claude-usage/latest/
ls ~/.cache/plasma-claude-usage/responses/$(date +%Y/%m/%d)/
jq . ~/.cache/plasma-claude-usage/latest/*-wham-usage.json | head
```

## Quota window monitoring + reset-history expiry estimates (I008)

Every accepted poll feeds `ResetObservations.js` tracking (controller-owned
`observationState`): a per-window ring of the last 8 observations (`usage`,
`reportedResetAtMs`, `shownEtaMs`, `etaSource`). Material changes (≥1pp drift
from the last *logged* record, ETA move >60s jitter, or 60m heartbeat) append
a batched record via `log-reset.sh` to
`resets/observations/<provider>-<profile>.jsonl` (+ `last-*.json` snapshot).

- **Expiry estimates**: `estimateExpiryMs` derives approximate window expiry
  from recorded resets (`newResetAtMs − period`, else observedAt, rolled
  forward by whole periods when stale → confidence `rolled`).
  `applyExpiryFallback` fills a missing provider reset time with the estimate,
  tagging `resetAtSource`: `provider` always wins over `history`. Kimi's 5h
  window does report a reset — nested as `limits[].detail.resetTime` — so the
  estimate is now only a fallback for payloads that omit it.
- **Misprediction audit**: every reset envelope gains `prediction` (the ETA we
  last showed, its source, when, remaining-then, and `errorMs` — negative =
  reset came early), `historyEstimateMs`, and the `recentObservations` ring,
  so "we thought it would reset in X hours but it reset early" is
  investigable per event.
- History bootstrap: `resetHistoryReader` loads `resets/latest/*.json` once
  HOME is resolved; in-memory history updates on every detected reset even
  when the log toggle is off. **Dependency**: `resets/latest/*.json` is only
  written when `logQuotaResets` is on — with logging off, estimates work from
  in-session observations but do not survive a plasmashell restart.
- Drift-triggered observation writes have a 5m per-window cooldown so usage
  flapping across the logged value cannot spawn a shell write per poll;
  60m heartbeats are exempt.
- Tests: `tests/test-reset-observations.mjs` (pure),
  `tests/test-reset-observations-wiring.mjs` (controller seams).

## OAuth token refresh (I007)

When a whitelisted provider's OAuth token is expired and the user **manually clicks
refresh**, the widget refreshes the token at its credential source, exactly like the
owning client. Whitelist: `contents/ui/js/TokenRefresh.js` (`grok` only for now).

- `contents/scripts/refresh-token.py` replicates the grok-build client protocol
  (`~/src/refs/grok-build`): `auth.json.lock` flock + PID:EPOCH holder info + inode
  checks → sibling adoption under lock → OIDC discovery → form POST (grant_type,
  client_id, principal_type/id when present) → in-place entry edit (identity fields
  preserved; old refresh_token kept when the IdP doesn't rotate) → 0600 tmp+fsync+rename.
  Post-exchange lock revalidation covers suspend; `--dry-run` never consumes the RT.
- Controller: `startTokenRefresh` pre-step in `startProfileRefresh` (manual only,
  never background polls); the usage transaction always follows on settle.
  `timeout 150` backstop; permanent failure (`invalid_grant`) = re-login required.
- Tests: `tests/test-refresh-token.sh` (mock IdP in `tests/helpers/mock_oidc_idp.py`),
  `tests/test-token-refresh-wiring.mjs`. Verified live against `~/.grok-2` (2026-07-24).

## Quota reset celebration + log (I006)

When successive polls show a window rolled to a new period (`resetAtMs` jumped and/or usage collapsed):

1. Desktop notification (toggle `notifyOnQuotaReset`, default on) — batched per profile.
   ~5h session windows only notify when the period was ≥50% used
   (`sessionNotifyMinUsagePercent` in `QuotaResetEvents.js`); weekly/longer windows
   always notify. Card celebration + reset log still fire for every detected reset.
2. Matching account card plays a short bounce/glow/emoji celebration (`celebrateGeneration` pulse; always on, local-only).
3. Structured log under the same cache root (toggle `logQuotaResets`, default on):

```
{root}/resets/{YYYY}/{MM}/{DD}/{HHMMSS}-{ms3}-{provider}-{profileSlug}-{windowId}.json
{root}/resets/latest/{provider}-{profileSlug}-{windowId}.json
{root}/resets/events.jsonl
```

Fields include `kind` (`natural` | `early` | `late` | `surprise`), `unexpected`, expected vs observed times, previous/new usage %. First successful poll never counts as a reset. Pure detection: `contents/ui/js/QuotaResetEvents.js`.

```bash
tail -n 5 ~/.cache/plasma-claude-usage/resets/events.jsonl | jq .
ls ~/.cache/plasma-claude-usage/resets/latest/
```

## Key Files

- `contents/ui/ProfileController.qml` — multi-profile fetch + response cache + reset celebrate/log
- `contents/ui/main.qml` — widget shell / UI
- `contents/ui/configGeneral.qml` — provider picker + paths
- `contents/ui/js/QuotaResetEvents.js` — pure reset detect / notify / log payload
- `contents/scripts/cache-response.sh` — atomic hist + latest write
- `contents/scripts/log-reset.sh` — atomic reset event + jsonl append
- `contents/icons/claude.svg` — icon
- `metadata.json` — Plasma metadata
- `fixture-examples/` — sample API payloads for offline reasoning
- `install.sh` — install helper

## Claude

```
GET https://api.anthropic.com/api/oauth/usage
Headers:
  Authorization: Bearer <oauth-token>
  Content-Type: application/json
  anthropic-beta: oauth-2025-04-20   # required
```

Credentials: `~/.claude/.credentials.json` → `claudeAiOauth.accessToken`.

Plan tiers: `default_claude_pro` → Pro, `default_claude_max_5x` → Max 5x, `default_claude_max_20x` → Max 20x.

## Codex (OpenAI)

```
GET https://chatgpt.com/backend-api/wham/usage
Headers:
  Authorization: Bearer <access_token>
  ChatGPT-Account-Id: <account_id>   # when available
```

Credentials: `~/.codex/auth.json` → `tokens.access_token` / `tokens.account_id` (also OpenCode `openai` slot).

### Window mapping (important)

Payload uses `rate_limit.primary_window` / `secondary_window` with `limit_window_seconds`, `used_percent`, `reset_at` (unix seconds).

- **Classic Plus**: primary ~18000s (5h) + secondary ~604800s (7d) → session + weekly slots
- **Pro (2026-07+)**: primary-only 604800s, `secondary_window: null` → **weekly slot only** (do not show fake 0% session)
- Labels via `formatWindowDuration`: prefer whole days (`604800` → `7d`, never `168h`)

Additional limits (e.g. GPT-5.3-Codex-Spark) → `additionalLimits` as `spk/7d`. Banked resets: `rate_limit_reset_credits.available_count`.

Live fixture: `fixture-examples/2026-07-13-codex-wham-usage.json`.

## Grok (xAI / Grok Build)

Auth discovery: newest non-expired `key` in `~/.grok/auth.json` map (same as quotas `parse_grok_auth`).

```
GET https://cli-chat-proxy.grok.com/v1/billing
GET https://cli-chat-proxy.grok.com/v1/billing?format=credits
Headers:
  Authorization: Bearer <session>
  x-grok-client-version: 0.2.93
  x-grok-client-surface: grok-build
```

- Default billing → monthly $ allowance (`monthlyLimit`/`used` in USD cents) → weekly UI slot as %
- `?format=credits` → combined 7d pool (`creditUsagePercent` = Api + GrokBuild + …) → session UI slot;
  per-product rows on `productUsage` become `usageSegments` (stacked PaceBar) + optional hidden extras
- Dual-fetch; default body required, credits best-effort

Fixtures: `fixture-examples/2026-07-13-grok-billing-*.json`.

## Kimi

```
GET https://api.kimi.com/coding/v1/usages
Headers:
  Authorization: Bearer <flat token from ~/.kimi-for-coding>
```

- **5h session**: `limits[]` entry whose `window` covers 2h–8h. `window.timeUnit`
  is enum-prefixed (`TIME_UNIT_MINUTE`, so `duration: 300` = 5h) and the counters
  live on the nested `detail`, as strings: `limit`, `used`, `remaining`,
  `resetTime` (RFC3339, microsecond precision — QML's `Date` truncates it fine).
  It is a protobuf JSON mapping, so **zero-valued fields are omitted** —
  `detail.used` disappears at 0% and must be derived from `limit - remaining`.
  `periodMs`/label derive from the reported duration so reset-history estimates
  roll by the real period.
- **7d**: top-level `usage` (`limit`, `used`, `remaining`, `resetTime`).
- Fixture: `fixture-examples/2026-08-22-kimi-coding-usages.json`.

## Testing

1. Install: `./install.sh`
2. Restart Plasma: `kquitapp6 plasmashell && kstart plasmashell`
3. Logs: `journalctl --user -f | grep -i claude`

## Common Issues

- **StandardPaths not working**: use `$HOME` env, not Qt StandardPaths
- **Claude 401**: missing `anthropic-beta` header
- **Codex Pro shows 0% weekly**: old parser put sole primary on session; use duration-based slot mapping
- **Codex "168h" label**: use day-preferring `formatWindowDuration`
- **Grok not logged in**: run `grok login`; credentials at `~/.grok/auth.json`
- **Kimi 5h shows 0% / no reset**: the 5h counters are on `limits[].detail` (`used`/`remaining`/`resetTime`), not on the entry; `timeUnit` is enum-prefixed; zero-valued fields are omitted

## Publishing

```bash
zip -r claude-usage-widget.plasmoid metadata.json contents/
```

Upload to https://store.kde.org/
