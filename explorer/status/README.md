# @zk-bridge/status

The status service of zkb.fi (`status.zkb.fi`). A standalone Node process on the app server, next to the others (not on IPFS). Every 60 seconds it runs a list of checks, stores each result in a small SQLite file, and serves a status page and a read-only JSON API on `127.0.0.1:8790`; Caddy puts `status.zkb.fi` in front.

## Checks

Each check has a timeout and ends as `ok`, `degraded` or `down`, with a latency and one plain sentence. A detail never holds a URL, a key or a long token (`src/sanitize.ts`, applied to every detail before it is stored).

| Section | Id | What it checks |
| --- | --- | --- |
| Services | `indexer-local`, `indexer-public` | `/ready` on 127.0.0.1:42069 and on the public host |
| | `backend-local` | `/health`: the state of each module, the queue |
| | `grind-engine` | `/health`: the start-up test of the WASM proof-of-work engine (down when it failed) |
| | `backend-public`, `webhook` | `/health` on the prove and webhook hosts |
| | `site-next`, `site-main` | the page answers 200; `version.json` has a release sequence that never goes back |
| | `gateway-next`, `gateway-main` | the dapp CID in each channel's `version.json` is served by the IPFS gateway |
| | `unit-<name>` | `systemctl show` of backend, indexer, runner, traffic (if installed), ipfs (the keep-alive timer is retired: the backend's watcher keeps the light clients alive) |
| Chains & light clients | `rpc-<chain>` | latest block and its age |
| | `beacon-<chain>` | newest finalized slot and its age |
| | `lightclient-deadline-<direction>` | time until the light client strands, read from the chain only (no beacon node, no backend), so it still works when either is down; see "Light client deadline" below |
| | `lightclient-<direction>` | head age and the deadline by which the light client must update (the keep-alive planner of `explorer/backend/src/keepalive`, imported) |
| Bridges & gates | `bridge-<chain>` | `depositsOpen()` |
| | `gate-<chain>` | enforcing and the last confirmed epoch (`readGateStatus` of `@zkb/data`); a detection-mode gate is ok (admits sends by design until the chain gains beacon roots or a newer opcode), an enforcing-mode gate that does not enforce is degraded, a sealed gate is down |
| Proving pipeline | `pipeline-benchmarks` | backend `/benchmarks`: last proof and median time per direction |
| | `pipeline-<direction>` | backend `/directions/<direction>/pipeline`: running job, failed job, held proof |
| | `pipeline-deliveries` | indexer: last delivery per direction, transfers in 24 h, oldest undelivered transfer |
| | `prover-runpod` | RunPod REST API v2, two requests per endpoint and run (`GET /v2/serverless/{id}` and `GET /v2/serverless/{id}/workers`): per endpoint its label, workers up now (running, idle or starting), min and max, GPU pools. When workers still run an older configuration (RunPod's `isStale`, true for a worker that started before the endpoint's latest settings change such as a new image), the line says how many of that tier's workers do, and which endpoint version is current; this does not change the state. Degraded when an endpoint has max 0, is not found or its worker list cannot be read; down on a refused key or an HTTP error. RunPod's error answers are RFC 9457 problem documents, and their title and detail are shown. The endpoint's own `/ping` and `/prove` are never called: they start paid workers |
| Wallets | `wallet-<name>-<chain>` | native balance against the minimum in the configuration |

States: a service that answers slower than `slowSeconds` is degraded; a light client past its keep-alive age or inside its margin is degraded, past its deadline or stranded is down; a transfer undelivered for more than `maxUndeliveredAgeSeconds` is degraded, three times that is down; a wallet under its minimum is degraded and an empty one is down.

## Light client deadline

A light client stores the sync committee of its head period, and of the next one once proven. Once the source chain signs in the period after the last stored one, only handoff updates can move it (it is "stranded" if none are available), and bridge requests made in that window can be lost. `lightclient-deadline-<direction>` (name `<destination label> light client deadline`) reads the light client's facts with `readLightClient` and computes the time left with `deadlineOf` (both from `explorer/backend/src/keepalive`).

| Time left | State |
|---|---|
| more than `lightClients.deadlineDegradedSeconds` (default 43200, 12 h) | ok |
| at most that | degraded |
| at most `lightClients.deadlineDownSeconds` (default 21600, 6 h), or passed | down |

The first label is the chain where the light client lives, the second the source chain it follows:

- `PulseChain testnet v4 checks Sepolia: 5.2 h until stranded (head slot 1234, period 15, strands in period 17)`
- `PulseChain testnet v4 checks Sepolia: stranded 3.1 h ago unless handoff updates move it (head slot 1234, period 15, stranded in period 17)` (down)

## Alerts

Off by default. With an `alerts` section the service sends a message to a webhook, to a Telegram chat, or to both, when a watched check enters `degraded` or `down` from a better state. It sends one more message when that check returns to `ok`.

```json
"alerts": {
  "telegram": { "botToken": "env:STATUS_TELEGRAM_BOT_TOKEN", "chatId": "env:STATUS_TELEGRAM_CHAT_ID" },
  "webhookUrl": "env:STATUS_ALERT_WEBHOOK_URL",
  "checks": ["lightclient-deadline-first-to-second"],
  "on": ["degraded", "down"]
}
```

At least one of `telegram` and `webhookUrl` must be set. The service does not start when a named variable is empty.

- `telegram`: a Telegram bot. `botToken` is the token from BotFather. `chatId` is the chat that receives the messages. Both are `env:NAME` references (or literals, which are secrets too). Set the values in `status.env` on the server, never in the repository.
- `webhookUrl`: `env:NAME` or a literal URL. The URL is a secret: put it in `status.env` (`STATUS_ALERT_WEBHOOK_URL=...`), never in the repository.
- `checks`: optional list of check ids. Default: every check whose id starts with `lightclient-deadline-`.
- `on`: the states that alert. Default: `["degraded", "down"]`. Set `["down"]` to alert on `down` only, as before.
- Only the secrets are removed from details and logs. The bot token and the webhook URL are added to that list.

**Telegram setup, once:**

1. Open Telegram, start a chat with `@BotFather`, send `/newbot`, and follow the prompts. BotFather returns the bot token. Put it in `STATUS_TELEGRAM_BOT_TOKEN`.
2. Open the new bot's chat in Telegram and send it any message, such as `hello`. A bot cannot message a chat that has not written to it first.
3. Find the chat id. On the server, read the token into a shell variable (`read -rs TOKEN`) and run `curl -s "https://api.telegram.org/bot${TOKEN}/getUpdates"`. Do not type the token into a browser or a chat. Find `"chat":{"id": ...}` in the reply. Put that number in `STATUS_TELEGRAM_CHAT_ID`. A group chat id starts with `-`.
4. Put both values in `/etc/zk-bridge/status/status.env` on the server, mode 0640, and restart the service. Never paste the token into a chat, a commit or a log.

**Message formats:**

- Telegram: a plain sentence, such as `lightclient-deadline-first-to-second is DOWN — <name>: <detail>. 2026-12-20 10:08 UTC`. A recovery reads `<check id> is OK again — <name>: <detail>. <time> UTC`.
- Webhook: a JSON body `{ "text": "<name>: <detail>", "content": "<same text>", "check": id, "name": name, "state": state, "detail": detail, "at": ms }`. `text` serves Slack-style hooks, `content` Discord-style ones. Content type `application/json`. A recovery reads `<name> recovered: <detail>` and `state` is `ok`.
- Both channels time out after 10 s.

**When a message is sent:**

- A check that moves from `ok` to `degraded`, from `ok` to `down`, or from `degraded` to `down` sends one message.
- A check that returns to `ok` from an alerted state sends one recovery message. A check that goes from `down` to `degraded` sends nothing, and a later return to `ok` still sends the recovery.
- No message repeats while a state holds.
- After a restart the newest stored result of each check is the previous state, so a restart does not send again.
- A failed send is logged as `alert_failed` with the channel (`telegram` or `webhook`) and the status code or the error message. The log never holds the token or the URL. A failed send does not stop the round, and the other channel still gets its message.

## HTTP

| Route | Answer |
| --- | --- |
| `GET /` | the page (plain HTML, CSS and a small script; the palette of the bridge screen, light and dark) |
| `GET /api/status` | every check by section: state, detail, latency, since when, and the uptime of 24 h, 7 d and 30 d |
| `GET /api/history?check=<id>&window=24h\|7d\|30d` | the bars of a window (the worst state per slice; null where nothing ran), and the non-ok runs of that check. Without `check`, all checks |
| `GET /api/summary` | `{status, message, failing, checks, checkedAt}`. 200 when operational or degraded, 503 when down (or when no check ran for three intervals); `?strict=1` also 503 for degraded |

CORS allows GET, HEAD and OPTIONS from any origin. No answer holds a secret.

## Database

`runs`: one row per run of a check (check, time, state, latency; the detail only when the run was not ok). `current`: the newest result of each check. A daily prune keeps 30 days. About 40 checks a minute is 1.7 million rows in 30 days, roughly 100 MB. Uptime is the share of runs that were not down; the page also has the share that were fully ok (`ok` in the API).

## Configuration

`--config <file>` (JSON, `deploy/app-server/config/status/status.json.example`). Endpoints and keys are `env:NAME` references; the values are in `status.env`. The service has its own copies of the RPC and beacon endpoints and the RunPod key so it reads no other service's files. The chains and contracts come from the deployment file. `runpod` lists the endpoints as `"endpoints": [{ "id": "...", "label": "gpu-24gb" }]` (the label is optional), or `endpointIds`, or the old single `endpointId`, and has `restUrl` (default `https://api.runpod.io/v2`). The old `apiBase` (the retired REST v1 address) and `graphqlUrl` (the check no longer reads GraphQL) are ignored, and the warnings `runpod_api_base_ignored` and `runpod_graphql_url_ignored` are logged. `lightClients` also takes `deadlineDegradedSeconds` and `deadlineDownSeconds` (above); the optional `alerts` section is described under Alerts.

## Run and test

```sh
pnpm --filter @zk-bridge/status test        # vitest, 100 % coverage
pnpm --filter @zk-bridge/status typecheck
pnpm --filter @zk-bridge/status start -- --config ./status.json
```

## Blind spot

If the server is down, this page is down too. Point a free external monitor (UptimeRobot, Better Stack) at `https://status.zkb.fi/api/summary`; it answers 503 when something is down.
