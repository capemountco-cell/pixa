# Pixa — Autonomous AI Movie Studio

An internal studio that turns reference material into finished, vertical (9:16) animated short films. You upload references (video, screenshots, character art, production documents, storyboards), optionally write a storyline, pick a duration and press **Generate movie**. Analysis, writing, casting, storyboarding, rendering, quality control, sound, editing and export then run on their own. Production pauses once on purpose: after the characters and locations are built, it draws one cheap storyboard frame per shot and waits for you to approve them before any video is rendered. Otherwise it stops only for a budget limit, a configuration problem or a generation error.

Video is rendered with **Seedance on Replicate** (`bytedance/seedance-2.5` by default). Every other model is configurable too.

> Status: the full pipeline is tested end to end against a **mock Replicate server** that speaks the real API. The **live** smoke test (`npm run smoke:live`) passed on 2026-12-20. It produced a 10-second, 1080×1920 bilingual draft movie for $2.67 in confirmed Replicate spend. That run found that `openai/whisper` (a community model) must be called by version. That is now handled, and verified with a live Whisper prediction. A second live run on the same day tested the new features: PG-13 rating, preview approval, ElevenLabs voices and lip-sync. It produced a 9.75-second movie for $3.30 confirmed spend ($0.79 of it before approval). Longer live movies have not been run yet.

This project was started with [Lovable](https://lovable.dev/projects/ebd4e5e9-caed-4f78-8c45-ef6de200cc35) and is built on TanStack Start.

---

## Architecture

```
Browser (React, TanStack Router)  ──►  /api/* server routes (TanStack Start, Node)
                                              │  Postgres: movies, shots, takes, predictions,
                                              │  assets, characters, set elements, jobs, events
Worker process (npm run worker)  ◄────────────┘
  leases jobs (FOR UPDATE SKIP LOCKED) ─► Replicate (async predictions, webhooks + polling)
  FFmpeg analysis / QC / edit / export ─► durable storage (.pixa-data/objects, content-addressed)
```

- **Nothing long-running happens in an HTTP request.** The web app writes rows and enqueues jobs. Persistent workers do the work, and their job leases expire and are taken over if a worker dies.
- **Every paid request goes through a prediction ledger** (`predictions`). It has a unique idempotency key per purpose (`shot:<id>:v<spec>:a<attempt>`, `movie:<id>:screenplay`, …).
  - The cost is reserved inside a transaction that locks the movie row, so concurrent renders can never exceed the budget.
  - Before resubmitting, a reserved row whose submission outcome is unknown is reconciled against Replicate's prediction list. This is how restarts avoid duplicate paid predictions.
  - Outputs are downloaded into storage as soon as a prediction succeeds.
- **Webhooks** (`/api/webhooks/replicate`) are verified with Replicate's signing secret (Standard Webhooks HMAC with timestamp tolerance). They wake the waiting worker. **Polling** is always the fallback, so webhooks are optional.
- **Schemas are fetched, not hardcoded.**
  - Each model's OpenAPI input schema is read from Replicate at runtime and cached for 12 hours. Snapshots in `src/server/replicate/fixtures` are used only as a fallback.
  - Every request is validated against the schema before it is sent: unknown keys are dropped, and enums, ranges and documented limits ("up to 9 images", "combined duration max 15s") are enforced.
  - Prices come from each model's published billing configuration.

### Production stages

| # | Stage | What happens |
|---|---|---|
| 1 | Analyzing references | FFmpeg extracts frames, shot boundaries (scene detection), audio and metadata. Whisper transcribes the audio. A multimodal LLM turns frames, stills, transcripts, measured pacing and documents into a **production bible** (style, tone, characters, locations, props, wardrobe, voices). The bible is cached per reference set. |
| 2 | Writing screenplay | Original episode (or your storyline, or an adaptation of an uploaded screenplay) with hook → setup → conflict → escalation → revelation → payoff. Includes objectives, misunderstandings, twist, resolution and punchline. |
| 3 | Creating storyboard | 15–25 shots for 150 s (scaled with duration). Every field is defined: timing, framing, camera, lighting, dialogue timing, wardrobe, references, transitions, generation mode and prompt. **Deterministically normalized and validated**, with LLM repair rounds, **before any video request**. |
| 4–5 | Characters, locations | Permanent library: front / ¾ / side / full-body / expression sheets, wardrobe variations, voice assignment plus a voice sample, and establishing references for locations and props. Missing items are generated once, and approved items are locked and reused. |
| 5½ | Preview for approval | One Seedream frame per shot (≈ $0.04 each) from the same character, location and prop references. The movie waits in **awaiting approval** and shows what has been spent and the estimate to finish. You can redraw a frame with a note, edit a shot, approve, or discard. Approved frames are passed to Seedance as the composition reference for their shot, so the render follows them. Turn it off with *Preview before render* in Settings. |
| 6–8 | Rendering, QC, regeneration | One job per shot. Reference mode uploads canonical refs and maps `@CODE` → `[ImageN]` in submission order. Continuous shots chain from the previous shot's last frame. Each take gets technical checks (black, frozen or silent frames) plus multimodal QC on 14 criteria. Failed shots are retried with prompt fixes within the retry and budget limits, and the best take is kept. The movie is never regenerated as a whole. |
| 9 | Audio | One original score for the whole film and post SFX. Dialogue comes from TTS lip-sync (default), Seedance native audio, or Seedance with per-character reference voices. With `ELEVENLABS_API_KEY` set, voices come from **ElevenLabs** (`eleven_multilingual_v2`): each speaking character gets a designed voice saved to your ElevenLabs library as `Pixa · Name`, and every line is passed to Seedance as `reference_audios` for lip-sync. Without a key, MiniMax TTS on Replicate is used. |
| 10–11 | Edit and export | Normalize, trim, cross-fade, color grade and loudness-normalize. Music is ducked under dialogue. Subtitles are built from the storyboard dialogue, aligned to transcribed speech and translated (EN, IT and others). Output: 1080×1920 H.264 High / AAC, 24 or 30 fps, with captions as separate `.srt` / `.vtt` files (hidden until a viewer switches them on). Burning captions into the picture, or embedding them as MP4 tracks, is opt-in. The export also includes a probe-verified export report. |

Seedance 2.5 renders at 480p, 720p or 4K (there is no 1080p). Draft uses 480p, Standard 720p (upscaled with Lanczos) and Premium 4K (downscaled). Every export is 1080×1920.

### Modes

- **Automatic episode:** invents an original story for your recurring characters.
- **Story-based movie:** turns a storyline into a film.
- **Storyboard execution:** executes an uploaded JSON storyboard or Markdown/plain-text screenplay. Provider API payloads embedded in a document (for example BytePlus ModelArk requests) are ignored; only the creative content is used.

### Content rating

Each movie is **General** or **PG-13**. The default is in Settings, and you can override it per movie.
- **PG-13** allows swimwear, lingerie, cleavage and revealing fitness or fashion outfits, in the style of mainstream anime or animated comedy.
- **Both ratings** forbid nudity, sexual acts and graphic violence. Every character is a clearly adult person.
- **Safety checks:** the provider safety checkers stay on and nothing disables them. If a provider rejects an image or shot, Pixa retries once with a more conservative prompt.

### Editor

On a movie page you can:
- watch the movie and individual takes, and pick a different take;
- edit dialogue, action or prompt and regenerate **only that shot**;
- reorder or disable scenes;
- edit bilingual subtitles;
- adjust the music and dialogue levels, color grade and subtitle burn-in;
- re-export.

Re-exports reuse everything already rendered.

---

## Running it

Requirements: Node 22+, PostgreSQL 14+ and FFmpeg 6+ on `PATH`. Supabase Postgres works too: set `DATABASE_URL` to its connection string.

```sh
npm install
export DATABASE_URL=postgres://user:pass@localhost:5432/pixa   # migrations run automatically

# Development: web app + worker
npm run dev           # web app on http://localhost:8080 (or the port Vite prints)
npm run worker        # in a second terminal

# Production
npm run build && npm start       # Node server (.output/server/index.mjs), PORT=3000
npm run worker                   # run one or more workers (WORKER_ID must be unique per worker)
```

Without `REPLICATE_API_TOKEN` the worker runs in **mock mode**. It starts a local fake Replicate API, so the whole pipeline works with synthetic media and costs nothing. This is useful for development, demos and tests.

### Environment variables (server only)

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string (default `postgres://postgres@127.0.0.1:5433/pixa`). |
| `REPLICATE_API_TOKEN` | Replicate API token. **Server-side only**: never stored in the database and never sent to the browser. |
| `ELEVENLABS_API_KEY` | Optional ElevenLabs key for voices (server-side only). Designed voices use voice slots on your ElevenLabs plan; when the slots are full, Pixa falls back to a premade library voice. The cost estimates use ElevenLabs list prices per 1K characters, but your plan bills in credits. |
| `PROVIDER_MODE` | `replicate` or `mock`. Defaults to `replicate` when a token is set. |
| `PUBLIC_BASE_URL` | Public URL of the web app, used to receive webhooks (`$PUBLIC_BASE_URL/api/webhooks/replicate`). Optional, since polling is the fallback. |
| `REPLICATE_WEBHOOK_SECRET` | Optional override. Otherwise the signing secret is fetched from Replicate. |
| `PIXA_DATA_DIR` | Durable storage root (default `./.pixa-data`). Put it on a persistent volume. |
| `WORKER_ID` | Unique worker name (default `worker-<pid>`). |
| `PIXA_X264_PRESET` | x264 preset for exports (default `medium`). |
| `NITRO_PRESET` | Build target (default `node-server`). Lovable builds use their own preset. A persistent worker, FFmpeg and disk storage are required, so deploy the worker on a host that provides them. |

Budgets, retries, concurrency, QC threshold, models, audio mode, grade and loudness live in **Settings** in the app.

---

## Tests

```sh
npm test              # unit + full pipeline tests (needs Postgres; creates throwaway databases)
npm run test:unit     # fast tests only
npm run smoke:ui      # browser smoke against a running app + worker: node scripts/ui-smoke.mjs ref1.jpg ref2.jpg
```

The pipeline tests run the real client, adapter, schema validation, Files API, polling and webhooks against the mock Replicate server. They cover:
- the full upload → screenplay → storyboard → references → render → QC → audio → edit → export flow, including a **probe and full decode of the final MP4**;
- storyboard validation;
- **subtitle sync** (each cue inside its shot's window, no overlaps, bilingual);
- **restart recovery** (worker killed mid-render; predictions are adopted, never resubmitted);
- **failed-scene regeneration** (QC failures and provider failures; only failing shots retried; best take kept);
- **budget** refusal, pause and resume;
- **cancellation**;
- single-shot regeneration with re-export;
- **preview approval** (no renders before approval, redraw with a note, approved frames used as composition refs, rating text in every prompt);
- **ElevenLabs voices** (one designed voice per speaker, the voice-slot fallback, lip-sync `reference_audios`, no double charge after a restart);
- webhook signatures, pricing and schema validation.

`TEST_DATABASE_ADMIN_URL` points the tests at a Postgres server where they may create databases (default `postgres://postgres@127.0.0.1:5433/postgres`).

### Live smoke test (spends real credits)

```sh
PIXA_LIVE_SMOKE=1 REPLICATE_API_TOKEN=r8_... PIXA_LIVE_BUDGET=6 npm run smoke:live
```

It fetches the live schemas of every configured model, then produces a 10-second draft movie within the budget (about $2.70 at current prices).

**Behind an HTTPS proxy:** Node's built-in `fetch` ignores `HTTPS_PROXY` unless `NODE_USE_ENV_PROXY=1` is set (Node 22.21+/24). Set it for the web server, the worker and the smoke test. If the proxy injects the Replicate credential itself, give `REPLICATE_API_TOKEN` any placeholder value (for example `proxy-injected`) so the app runs in live mode. Do the same with `ELEVENLABS_API_KEY`.

Optional settings for the live test: `PIXA_LIVE_RATING=pg13`, `PIXA_LIVE_STORYLINE="..."` and `PIXA_LIVE_STOP_AT_PREVIEW=1` (which stops after the preview frames, for about $0.80).
