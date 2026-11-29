# Agent API — using this hub from an AI agent / automation

Audience: an autonomous agent (or script) on the LAN that wants to **generate speech
in a variety of voice designs** and **transcribe audio** against this hub.

- **Base URL: `http://10.0.0.36:18082`** — the LAN fan-out proxy, i.e. one URL for
  the whole farm with automatic failover. Use it for TTS, STT and discovery.
  LAN-only, no auth — never expose publicly.
- Secondary URL: `http://10.0.0.36:18080` — a single hub, required for the routes
  the fan-out does not proxy (upload, voices, history), because each hub owns that
  state. See [Unified fan-out base URL](#unified-fan-out-base-url).
- All bodies are JSON unless stated otherwise
- Error bodies: `{"error": {"code", "params", "message"}}` (hub API routes) or
  `{"error": {"message", "type"}}` (fan-out, i.e. `:18082` — same envelope on
  `:18080 /v1/*`). One exception: the fan-out's task *reads* relay the hub's own
  status and body verbatim, because a hub `404` must stay recognizable.

The ready-made client already defaults to both: `clients/audiocpp_client.py`
(`DEFAULT_HUB` = the fan-out for TTS, `DEFAULT_DIRECT_HUB` = `.36:18080` for the
hub-only routes; override with `--hub` / `--direct-hub` or `AUDIOCPP_HUB_URL` /
`AUDIOCPP_DIRECT_HUB_URL`).

## Unified fan-out base URL

`http://10.0.0.36:18082` fronts every hub in the farm (`docs/farm.md`), so an
agent can speak model **aliases** instead of `host:port:service` triples:

```jsonc
// POST http://10.0.0.36:18082/v1/audio/speech
{ "model": "expressive", "input": "…", "options": { "instruction": "…" } }
//  -> .36 breeze, or .30 breeze if .36 is down / not READY
```

| Alias | Serves from (in order) |
|---|---|
| `breeze`, `expressive` | `.36:18080 breeze` → `.30:18080 breeze` |
| `qwen3-vd`, `voice-design-fast` | `.30:18081 qwen3-vd` |
| `sanotts`, `instant` | `.36:18080 sanotts` (chunked past 160 chars) → `.32:18080 sanotts` |
| `citrinet`, `stt` | `.36:18080 citrinet` |

An alias names a *service*; the endpoint you call names the *request shape*.
TTS is `POST /v1/audio/speech`; ASR is `POST /api/tasks` ([§2](#2-speech--text-stt)).
Calling speech against `citrinet` 503s — the engine wants audio, not text.

- `GET /v1/models` — only the aliases that currently have a working backend.
- `GET /api/instances` — every hub's instances in one list, each entry tagged with
  its `hub` / `hubLabel`. Ids are hub-local, so they are not usable for
  `/api/tasks` on another host.
- Successful responses add `X-Fanout-Hub` / `X-Fanout-Instance`; use the hub
  there to fetch the archived take from `/api/history/...`, and to poll the task
  you just submitted.
- Engine timing comes back too: `X-Audiocpp-Wall-Ms`,
  `X-Audiocpp-Audio-Duration-Ms`, `X-Audiocpp-Rtf`, plus `X-Hub-Request-Id`
  (feed it to the origin hub's `/api/metrics/requests/{id}`).
- `sanotts` / `instant` split an input longer than 160 characters at sentence
  boundaries and return one joined WAV (`X-Fanout-Chunks`), so long prose is
  fine there. A single unbroken run of digits can still exceed the engine's
  phoneme ceiling; that answers `400` with the engine's message — shorten it,
  do not retry.
- `GET /farm/health` — per-hub up/down, latency, which backend each alias
  resolved to, and each target's live `inFlight` against `inFlightCap`.
  Fan-out only; hubs answer 404.
- **Fairness cap:** at most `maxInFlightPerTarget` (default 2) forwards may be in
  flight per hub+service. A busy target is skipped, so the call spills to the
  standby; when *every* target of the route is busy you get `429` +
  `Retry-After: 5` (`type: rate_limit_error`) instead of a `503`. Treat that as
  "retry shortly", not as an outage — OpenAI SDKs already retry `429` by default.
  Fan out over time or raise the cap server-side; only the single-target routes
  (`qwen3-vd` / `voice-design-fast` / `citrinet`) have nowhere to spill to. For
  `POST /api/tasks` the slot covers the *submission*; the hub's own serial queue
  is what bounds how much runs at once.
- **Not proxied:** `/api/history/*`, `/api/voices/*`, `/api/audio/upload` and
  `/v1/tasks/run`. Keep using `:18080` for those — the first three because each
  hub owns that state, and `/v1/tasks/run` because it is hub-shaped
  (`model` = service name).
- Fan-out is LAN-only with no auth, exactly like the hubs.


## Instances used here

| Service name (`model` on `:18080`) | Model | Task | Warm policy | Fan-out alias |
|---|---|---|---|---|
| `breeze` | breeze-tts | expressive TTS / voice design | always warm | `breeze`, `expressive` |
| `sanotts` | SanoTTS (heart-nano) | ultra-fast TTS | always warm | `sanotts`, `instant` |
| `citrinet` | Citrinet ASR | STT | lazy, unloads after 5 min idle | `citrinet`, `stt` (task shape only) |

Those three live on `.36:18080`; the farm adds `qwen3-vd` on `.30:18081`
(aliases `qwen3-vd` / `voice-design-fast`) and a spare `breeze` on `.30:18080`
for failover. Reach the extra hosts only through the fan-out —
`docs/farm.md` has the full table.

Registered reference voices (voice library): `persona_vex` (dry sarcastic
female), `persona_gruff` (gravelly amused male), `persona_sunny` (bright fast
female), `persona_deadpan` (flat monotone male) — seed-42 breeze designs,
STT-verified, each with its exact transcript stored as `text`.

## 1. Text → speech (voice design)

`POST /v1/audio/speech` — synchronous; response body is raw WAV bytes. Send it to
the fan-out (`:18082`) and use an alias as `model`; a hub (`:18080`) takes its
own service name.

```jsonc
{
  "model": "breeze",            // alias on :18082; "sanotts"/"instant" also fine
  "input": "Oh, brilliant. Another meeting that could have been an email.",
  "response_format": "wav",
  "options": {                  // breeze-tts paramSchema fields go here
    "instruction": "Dry, unimpressed female voice, thick sarcasm, slight smirk, medium pace",
    "temperature": 0.9,         // 0.7 safe … 1.1 wilder
    "top_k": 50,
    "seed": 12345               // same seed + same options = reproducible take
  }
}
```

### Generating a variety of voice designs

The design space is the cross product of three axes:

1. **`instruction`** — persona + delivery in one string: gender, age, accent,
   energy, pace, sarcasm/flatness, timbre hints. This is the main creative lever.
2. **`seed`** — same instruction with a different seed yields a different take
   of the same design (audition alternatives without rethinking the persona).
3. **`temperature`** — 0.7 conservative/stable, 1.0–1.1 more expressive/erratic.

Practical loop: fix an instruction, sweep 3–5 seeds, keep the best take; then
mutate the instruction for the next persona. History keeps every take with its
full request, so any good result is reproducible later.

### Cloned voices (reference audio)

`breeze` clones from a reference clip. The reference fields are **top-level**
request body keys (the engine rejects unknown keys inside `options`):

- **Ad hoc:** `"voice_ref"` = absolute path of a WAV on the server **and**
  `"reference_text"` = exact transcript of that clip (required for cloning).
  Upload clips via `POST /api/audio/upload` (raw WAV bytes, ≤50 MB) → use the
  returned `path`.
- **Voice library (reusable):** `POST /api/voices {"name", "text", "path"}`
  registers a named reference; list with `GET /api/voices`; the library is the
  best source of `voice_ref` paths for agents. Cloned designs combine with
  `instruction` for delivery steering.

Extra top-level keys the caller adds (e.g. OpenAI-style `"voice"`) are ignored,
so standard OpenAI clients work unchanged.

> **Fan-out caveat:** `voice_ref` is a path on the hub that receives the
> request, and each hub has its own voice library (`data/voices/`). A reference
> registered on `.36` does not exist on `.30`/`.32`, so a fan-out call that
> fails over mid-request will 500 on the `voice_ref`. Either pin
> `voice_ref` calls to one hub, or use `instruction` (voice design) instead,
> which is stateless.

### Preset voices (no cloning)

Kokoro and Supertonic have fixed voice banks. Their cards declare
`inputs.voiceRef: "none"` and list the presets under
`paramSchema.voice_id.values`. Omit `voice_ref` for these models.

`GET /api/models` returns model cards with an `id` field (`kokoro_tts`,
`supertonic`).
`GET /v1/models` lists READY service names only and has no voice list. On
`POST /v1/audio/speech`, `model` is that READY service name. Set `HUB` to a hub
you can reach that is serving the name you send, for example
`HUB=http://127.0.0.1:18080` for a local hub. The hub forwards the WAV requests
below to the selected engine with their JSON fields intact.

Read the voice list off the card before you call:

```bash
curl --fail-with-body -sS "$HUB/api/models" | python3 -c 'import json,sys
m=[x for x in json.load(sys.stdin) if x["id"]=="kokoro_tts"][0]
print(m["paramSchema"]["voice_id"]["values"])'
```

Python's `extra_options` supplies nested `options` such as `voice_id` in
the examples below. Use a raw POST to set `language`.

Kokoro 82M — card id `kokoro_tts`, service name `kokoro` (`voice_id` and
`speed` under `options`; `language` top-level, one of the card's
`language.values`):

```bash
curl --fail-with-body -sS -H "Content-Type: application/json" \
  --data-binary '{"model":"kokoro","input":"Hello from Kokoro.","response_format":"wav","language":"en-us","options":{"voice_id":"af_heart","speed":1.0}}' \
  -o kokoro.wav \
  "$HUB/v1/audio/speech"
```

Supertonic — card id `supertonic`, service name `supertonic`. For
`/v1/audio/speech`, put `language` at the top level and `voice_id` in
`options`. The audio.cpp v0.9.3 speech parser reads the nested preset value.
The WebUI's async request builder uses a different shape, shown below.

```bash
curl --fail-with-body -sS -H "Content-Type: application/json" \
  --data-binary '{"model":"supertonic","input":"Hello from Supertonic.","response_format":"wav","language":"en","options":{"voice_id":"M2"}}' \
  -o supertonic.wav \
  "$HUB/v1/audio/speech"
```

Two things to know before building on Kokoro:

- **Voice ids are language-prefixed and nothing enforces agreement.** `a`/`b`
  American & British English, `e` Spanish, `f` French, `h` Hindi, `i` Italian,
  `j` Japanese, `p` Brazilian Portuguese, `z` Mandarin; the second letter is
  `f`/`m` (female/male). A mismatched pair (`language: "zh"` + `jf_alpha`) is
  accepted by the hub and then mis-phonemizes or fails inside the engine.
- **Japanese voices need the UniDic GGUF.** The release package does not embed
  UniDic resources, so `jf_*` / `jm_*` fail at runtime on it. Every other
  language is unaffected.

Where the WebUI places each enum in its `/api/tasks` request (`web/modules/panels.js` `collectEnums`; same
rule as `docs/API.md`). Standalone `language` (the card `language` field,
including `index_tts2` and `moss_ttsd`) and CustomVoice `speaker` are written
top-level, outside `collectEnums`. Inside `collectEnums`, Supertonic `voice_id`
and vevo2 `task_route` stay top-level; every other enumeration goes in
`options`, including Magpie `text_chunk_mode`. History later folds a top-level
`voice_id` into the archived `options` object. That fold is archive shape, not
the request to send.

| Model (`/api/models` id) | Key | Where |
|---|---|---|
| `kokoro_tts` | `voice_id`, `speed` | `options` |
| `magpie_tts` | `voice_id`, `text_chunk_mode` | `options` |
| `breeze-tts` | `text_chunk_mode` | `options` |
| `index_tts2_5` | `lang` | `options` |
| `index_tts2`, `moss_ttsd` | `language` | top-level |
| `supertonic` | `voice_id`, `language` | top-level |
| `qwen3_tts_customvoice` | `speaker` (with `instruct`) | top-level |
| `vevo2` | `task_route` | top-level |
| any card with `language` | `language` | top-level |

For `POST /api/tasks`, put the instance ID in `instanceId` and the
engine fields under `request`. Use `request.text` for the text to speak.
Only `POST /api/tasks` and the task reads are fan-out aware; use the alias the
fan-out exposes and keep `?hub=` from `X-Fanout-Hub` on every read.

For example, a Kokoro task uses
`{"instanceId": "…", "request": {"text": "…", "language": "en-us", "options": {"voice_id": "af_heart"}}}`.

The checked-in [farm route](../cmd/fanout-proxy/farm.routes.json) maps the
alias `kokoro` to two hosts: `kokoro-win1` on Windows1's hub (weight 4, GTX
1080) and the `kokoro` service on the GTX loopback hub (weight 1, host CPU).
The route is `round_robin`, so successive calls split across both and either
host can go away without failing a request — read `X-Fanout-Hub` on the
response to learn which one served (and archived) the take. Use the card ID `kokoro_tts` for model
metadata and history. See the
[loopback routing ticket](https://github.com/matthewhand/audio.cpp-hub/issues/204).

### Where results are archived

**Every successful TTS generation is archived** under `data/history/<modelId>/` —
both the async task flow and the synchronous `/v1/audio/speech` proxy (the proxy
te-es the response audio into history on the fly):

- `GET /api/history/breeze-tts` — newest-first list; each entry has `taskId`
  (feed it to the two routes below), truncated `text`, `instanceName` and
  `result.durationSec`
- `GET /api/history/breeze-tts/<taskId>/audio` — the WAV itself
- `GET /api/history/breeze-tts/<taskId>` — full record incl. the request
  (instruction/seed/voice_ref when sent) so any take can be reproduced exactly

`modelId` is the hub's model id, not the fan-out alias: `breeze-tts`, `sanotts`,
`citrinet_asr`. These routes live on a hub, so for a take made through the
fan-out query the `X-Fanout-Hub` host (history is per hub, never unified).

Sync-proxy records carry `result.via: "v1/audio/speech"`; the Web UI history
panel lists and plays them like any other take. Failed or client-interrupted
calls are not archived.

## 2. Speech → text (STT)

STT goes through the fan-out (`http://10.0.0.36:18082`) with the `stt` alias, so
it inherits the same failover and 429-shedding behavior as TTS.

**Note:** OpenAI-style `POST /v1/audio/transcriptions` (multipart) is **not**
available — the fan-out routes by the top-level `"model"` of a JSON body and
returns 400 for multipart. Use the async task API instead.

### a) Async task API (recommended; any audio size)

```jsonc
// POST http://10.0.0.36:18082/api/tasks
{ "model": "stt",                          // alias; the fan-out resolves the
  "request": { "audio": "/abs/path/on/server.wav" } }   // engine's own request
//  -> 202 + { "id": "<hub-local task id>", "status": "QUEUED", … }
//     X-Fanout-Hub: http://10.0.0.36:18080   <- keep this, see below
```

Task ids are hub-local, so reading the result back names the origin hub:

```jsonc
// GET      http://10.0.0.36:18082/api/tasks/<id>?hub=http://10.0.0.36:18080
// GET      …/api/tasks/<id>/result?hub=…      -> {"text","timing"}
// DELETE   …/api/tasks/<id>?hub=…              (cancel / remove the record)
// GET      …/api/tasks?hub=…&active=1          (list; active/modelId filters pass through)
```

- `?hub=` is **required** for every task read and must be a hub base URL from
  `/farm/health`; anything else is a `400`, and a hub the fan-out believes is
  down answers `502` immediately. The value is exactly the `X-Fanout-Hub`
  header from the submission (or the `hub` field of a `GET /api/instances`
  entry).
- The hub's own status and body are relayed verbatim — a `404` for an unknown
  task stays a hub-shaped `404`, and is *not* a failover signal.
- `request.audio` takes a **server-side file path** — it is **not** base64.
  Files not already on the box: `POST /api/audio/upload` with the raw WAV bytes
  (`Content-Type: audio/wav`, ≤50 MB) to that same hub → response includes
  `"path"`. The fan-out does not proxy uploads, so the path you get from `.36`
  only works for work routed to `.36`.
- Poll until `status` is `DONE` or `FAILED`; the transcript is in the `text`
  field (`GET .../result` serves the same `{"text","timing"}`).
- Same-instance tasks run **serially in submit order** — safe to fire many.
  The fan-out's `inFlight` cap applies to submission only.

### b) Hub-direct shapes (when you want to pin a hub)

Both still work against `http://10.0.0.36:18080` with the service name, and are
the right call when the audio file exists on that hub and nowhere else.

```jsonc
// POST /api/tasks
{ "instanceId": "<id from GET /api/instances where instanceName==citrinet>",
  "request": { "audio": "/abs/path/on/server.wav" } }

// POST /v1/tasks/run  (JSON, not multipart) — sync, small clips
{ "model": "citrinet", "audio": "/abs/path/on/server.wav" }
//  -> the engine's JSON response directly
```

`clients/audiocpp_client.py` still defaults to (b): `transcribe()` takes
`--direct-hub` / `AUDIOCPP_DIRECT_HUB_URL`. Point an agent that wants one base
URL at the shape in (a) instead.

### STT in Open WebUI

Open WebUI's built-in OpenAI STT cannot reach `citrinet` — neither shape above is
multipart, so OWUI would need an adapter that does not exist. Leave OWUI's STT
config alone and transcribe through the task API above. OWUI's **TTS** side does
work against the fan-out; wiring: [farm.md → Open WebUI TTS wiring](farm.md#open-webui--tts-wiring).

## 3. Minimal agent loop (pseudocode)

```
transcribe(sample)     -> text          # ASR for feedback   (:18082 /api/tasks, alias stt)
design(instruction, seed) -> wav        # TTS via the fan-out (:18082 /v1/audio/speech)
score(text, persona)   -> quality       # agent's own rubric / LLM judge
loop:
  for seed in seeds:
    wav, hdrs = design(instr, seed)     # hdrs["X-Fanout-Hub"] = origin hub
    txt = transcribe(wav)               # sanity: did it say the line?
    keep if score high; archive take    # already on the origin hub
  instr = mutate(instr)                 # next persona variant
```

Every hop is `:18082`; the `X-Fanout-Hub` header is what pins the follow-up reads
(history, task result) to the hub that owns the state.

`clients/audiocpp_client.py` implements the same loop with the two-URL split:
`speech_with_origin()` returns the headers, `transcribe()`/`voices()`/`history()`
take the direct hub (`transcribe()` is hub-direct shape (b) above).
`voice_sweep()` automates the seed loop.

## 4. Operational notes

- `GET /v1/models` lists READY services — aliases on the fan-out, service names
  on a hub; `GET /api/instances` shows status/port (hubs' entries carry
  `instanceName`; the fan-out adds `hub` / `hubLabel`).
- Warm models (`breeze`, `sanotts`) never idle-unload — no cold-start tax on the
  client path. `citrinet` lazy-loads (~1 s) and unloads after 5 idle minutes.
- Queues are per-instance serial; there is no concurrency limit and no request
  timeout, but a long generation delays later jobs on the **same** instance only.
- LAN-only, no auth: put a reverse proxy with TLS + auth in front before any
  non-LAN exposure.

### Task lifecycle push stream (Issue #121; HTTP resource guards #155)

`GET /api/events/stream` is a **hub-local** Server-Sent Events endpoint
(`Content-Type: text/event-stream`); it is not proxied through fan-out.
Clients receive an initial `hello` event with `{}`, periodic comment pings,
and named `task.queued`, `task.started`, `task.finished`, `task.failed`, and
`task.cancelled` events. Each task event carries `taskId`, `instanceId`,
`modelId`, `category`, `status`, and a millisecond `ts`.
Terminal events include `durationMs`; available observed peaks appear as
`peakRamBytes` and `peakVramBytes`. The failure event deliberately omits
backend error strings because these could contain user-authored task content.

The stream is transient: no event-history replay is provided. A slow reader
can miss events, and subscriptions disconnect cleanly when the client closes.
**Always** fetch the authoritative state using `GET /api/tasks` after
connecting or reconnecting and on relevant task events. Fall back to bounded
polling when the stream is unavailable or disconnected.

The hub admits at most 64 concurrent HTTP SSE subscribers; an additional
connection receives HTTP 503 with code `EVENTS_BUSY` and must use the
`GET /api/tasks` polling fallback. Each client queue holds at most 64
notifications (new notifications are dropped for an overloaded subscriber),
and each hello/event/ping frame has a renewed 10-second HTTP write deadline
so a stalled recipient cannot occupy a handler indefinitely. A response
writer unable to support write deadlines is rejected before HTTP 200 with
HTTP 503 code `EVENTS_DEADLINE_UNSUPPORTED`, instead of running an unbounded
stream. A different failure to install the deadline returns a best-effort
HTTP 503 `EVENTS_DEADLINE_FAILED` (the connection itself may already be
unusable); clients use the same authoritative polling fallback. Healthy
streams remain open for as long as needed. These are resource-safety limits,
not assurances that every transient event will be delivered.

A subscriber whose queue overflowed receives an `event: stream.gap` frame
carrying `{"dropped": N, "ts": ...}` before the next delivered event (or on the
next keepalive tick if drops happened without a subsequent queued frame), so a
lossy stream is distinguishable from a quiet one; the dropped payloads are not
replayed, so fetch `GET /api/tasks` after a gap as usual. The Activity/Queue
browser client listens for `stream.gap` and reconciles `/api/tasks` upon receipt.
Hub-level loss is reported without a client attached by
`GET /api/metrics/summary` as `events: {"subscribers", "capacity", "drops"}`,
where `drops` is cumulative since the hub started.

For the approval-gated Windows-native W01–W06 synthetic validation plan,
transport distinctions and manual watchdog runner, see
[PR #156 Windows SSE QA](qa156-windows-native-sse.md). Native Windows
execution is not included in ordinary CI and requires separate approval.

The Activity/Queue browser client retains authoritative `/api/tasks` polling
when SSE fails. Chromium leaves EventSource permanently CLOSED after an initial
HTTP 503 (or 404); the client therefore retries CLOSED streams only while
Activity is open and visible, with exponential backoff from 2 to 60 seconds.
The retry is cancelled on panel close or document hide; for an established
stream in CONNECTING state, native EventSource reconnect remains authoritative.
Synchronous EventSource construction or listener-registration errors also
use the bounded retry schedule while polling continues; a partial stream is
closed before retrying.

`GET /api/instances` may supply an optional `memory` object on supported
platforms. Current `vramBytes` is omitted when the latest GPU probe failed;
historically *measured* peak/average fields may remain available. Neither
absence nor an old peak should be interpreted as zero or as a live reading.
The sampler does not run on platforms lacking process-RSS instrumentation.

Task creation now holds the worker at a per-task release barrier until the
`task.queued` notification has finished dispatching to task observers. This
prevents fast backends from publishing `task.started` before `task.queued`.
Events are still transient, and unusual cancellation/shutdown interleavings
require clients to revalidate against `GET /api/tasks`.
