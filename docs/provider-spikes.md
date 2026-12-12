# Provider spike record

## Gemini TTS — public contract reviewed 2026-12-09

Candidate for the single-speaker MVP is `gemini-3.8-flash-tts` using the unary Gemini Developer API Interactions endpoint, `POST https://generativelanguage.googleapis.com/v1beta/interactions`. Google's TypeScript example uses `@google/genai` with that API version and the prebuilt `Kore` voice. The SDK version and its retry and timeout controls still need validation. [Model card](https://aistudio.google.com/docs/models/gemini-3.8-flash-tts) · [Speech generation guide](https://aistudio.google.com/docs/speech-generation)

| Area | Public evidence and validation still needed |
| --- | --- |
| Native WAV | The documented unary output is base64 `audio/wav` with 24 kHz, mono, 16-bit PCM. Inspect the actual MIME type, RIFF chunks, channels, sample rate, sample width, duration and byte count. Verify that the downloaded original is byte-for-byte identical. [Audio format guide](https://aistudio.google.com/docs/speech-generation) |
| Usage | The API documents input and output totals and modality breakdowns. Capture which fields the exact model returns and compare measured WAV duration, reported tokens and billing. Keep charges unknown when evidence is insufficient. [Interactions API reference](https://aistudio.google.com/api-reference/interactions-api) |
| Quotas and spend | AI Studio shows project-specific active rate limits. Capture the dev project's applicable limits, billing tier and spend controls, including how and when they take effect. Set a separate application cap before enabling submissions. [Rate limits](https://aistudio.google.com/docs/rate-limits) · [Billing](https://aistudio.google.com/docs/billing) |
| Recovery and privacy | Request `store: false` for unary generation. Gemini documents that the storage flag controls later retrieval. Safe idempotent resubmission and recovery of a lost response with storage disabled remain unverified. Keep ambiguous submissions in reconciliation and use synthetic inputs for all spike requests. [Interactions API reference](https://aistudio.google.com/api-reference/interactions-api) |

Google's published **Standard paid** prices per million tokens are USD 0.50 for text input and USD 9 for audio output through December 31, 2026. From January 1, 2027, the published rates are USD 1 and USD 18. Google lists 25 output audio tokens per second. Record the rate effective at submission and validate the billing match before setting a customer price or enabling the model. [3.8 Flash TTS rates](https://aistudio.google.com/docs/pricing#gemini-3.8-flash-tts)

## Controlled spike after authorization

Approval should identify the dev Gemini project, permitted call count, spending ceiling and who will execute. Use one short synthetic line for the first successful sample. Choose explicit client and Worker deadlines with room for validation and publication. Confirm in a transport test that the client performs one HTTP submission, including on timeout. Exercise timeout, quota responses and ambiguous failures with mocks before considering additional live calls.

For one Standard paid request, the documented model limits of 8,192 input tokens and 16,384 output tokens give a conservative token-rate estimate of USD 0.151552 at the December rates and USD 0.303104 at the January rates. Recheck both sources at execution time and confirm the project tier and controls. The probe requests a 250-token output limit, but whether the candidate model honors it is unverified. The response size and client deadline bound local work. Provider billing after a timeout still requires reconciliation. [Model limits](https://aistudio.google.com/docs/models/gemini-3.8-flash-tts) · [Standard rates](https://aistudio.google.com/docs/pricing#gemini-3.8-flash-tts)

### Run one authorized request

In AI Studio, select the approved dev project, confirm the key belongs to it, and record its tier and active quotas. From the repository root, use Node 26.14.0 and `ffprobe`. Set `GEMINI_API_KEY` in the environment through your local secret workflow. Keep shell tracing off.

```bash
spike_dir="$(mktemp -d)"
node backend/scripts/gemini-tts-spike.mjs --live "$spike_dir/original.wav" &&
  ffprobe -v error \
    -show_entries stream=codec_name,channels,sample_rate,bits_per_sample,duration \
    -of json "$spike_dir/original.wav"
```

The probe uses one direct HTTPS POST, a 20-second client deadline, a 1 MiB response limit, and no redirect or automatic retry. It writes the WAV to a private file and prints HTTP status, latency in milliseconds, byte count, SHA-256, and the reported token totals it recognizes. Check for `pcm_s16le`, 24,000 Hz, one channel, 16 bits per sample, and positive duration. Check the measured WAV against the reported output tokens and the project's billed usage. On failure, the path may contain an empty file. Check the project dashboard before authorizing another call because provider expense can remain unknown.

The transport, response limits, and byte preservation have loopback test evidence. The `ffprobe` command was checked against synthetic WAV bytes. The first probe uses direct REST so the request count is observable without SDK behavior. SDK pinning and SDK retry and timeout validation remain open for the Worker adapter.

Record the date, exact SDK and API version, model, voice, latency, HTTP and provider disposition, audio metadata and digest, token counts, and observed billing. Keep private response data, credentials and customer content out of the repository. If billing arrives later, leave reconciliation evidence open until it can be matched. Record the proposed credit denomination, multiplier, estimate buffer, refund and unknown-cost policy, and spend cap separately for approval.

## Live sample — 2026-12-09

The operator raised the ceiling to USD 0.16 and authorized one paid request on the designated dev project. The direct REST probe made one submission with the configured dev key. The original synthetic WAV was saved outside the repository.

| Evidence | Observation |
| --- | --- |
| Request | `gemini-3.8-flash-tts`, `Kore`, Interactions `v1beta`, HTTP 200 and `completed` in 3,014 ms |
| Native output | 98,960 bytes, 1.900 seconds, signed 16-bit little-endian PCM, mono, 24,000 Hz |
| RIFF chunks | `fmt ` with 16 bytes, `data` with 91,200 bytes, and `C2PA` with 7,708 bytes |
| SHA-256 | `2adc75247aa31dd1dbcdad79f7b2a6469c16525e378528027d01f6dd8aafdbbc`, matched after writing |
| Usage totals | 7 input, 48 output, 0 thought, 55 total tokens |
| Expense estimate | USD 0.0004355 at published December Standard rates, or 436 micro-USD if rounded up for integer bookkeeping. Actual billed expense is pending. [Published rates](https://aistudio.google.com/docs/pricing#gemini-3.8-flash-tts) |
| Operator-reported figures | 7 input tokens, 31 output tokens, USD 0.08 shown as spent. At the same published rates, 7 input and 31 output tokens imply USD 0.0002825. The reporting window and SKU have not been matched to this request. |

`ffprobe` recognized the native format and `ffmpeg -xerror` decoded the complete audio. The production validator should walk RIFF chunks, check required PCM structures and size bounds, and preserve the original bytes including ancillary chunks. Provenance verification of the `C2PA` chunk was outside the sample. Use reported usage as evidence. The WAV duration is consistent with approximately 48 output tokens at the documented rate.

For reconciliation, capture the project's billing reporting window, timezone, Gemini SKU and charge breakdown. Compare the resulting row with the spike's timestamp and response totals. Google notes that billed usage can appear with a delay. The sample's actual billed expense remains unresolved. [Google billing reports and timing](https://aistudio.google.com/docs/billing)

The single successful sample does not verify the provider's 250-token limit, account quotas, billing match, latency distribution, lost-response recovery, SDK behavior or deployed Worker performance. Keep those checks open. Local API verification uses the [mock walkthrough](api-developer-guide.md).

The operator deferred invoice matching for local integration. A second, separately authorized request went through the Worker and signed emulator flow, producing an original WAV and a settled job. The [Phase 4 emulator evidence](plans/phase-4-gemini-tts.md#signed-api-and-emulator-evidence) records the request's usage and rate-card expense separately from invoice evidence.

## Gemini Voice design — live sample 2026-12-12

The operator authorized exactly one paid `voices.create` call on the dev key, run once through `backend/scripts/gemini-voice-design-spike.mjs` (direct REST, no retry, 60 s deadline). The sample and the evidence JSON are saved outside the repository.

| Evidence | Observation |
| --- | --- |
| Request | `POST /v1beta/voices`, `store: true`, `type: "prompted"`, model `gemini-3.8-flash-tts`, `en-IN`, female, synthetic narrator description. HTTP 200 in 16,403 ms |
| Response | `id` (`voice_…`), `model` (`models/gemini-3.8-flash-tts`), `type`, `display_name`, `gender`, `language_code`, `prompted.input`, `expire_time`, `sample_audio {mime_type, data}`, `usage` |
| Expiry | `expire_time` = creation + exactly 1 year (2027-12-12T03:20:05Z) |
| Sample | `audio/wav`, 1,207,760 bytes, 25.000 s, PCM s16le, mono, 24,000 Hz. Chunks: `fmt ` 16, `data` 1,200,000, `C2PA` 7,708 (same provenance chunk as TTS). `ffprobe` confirmed the format |
| SHA-256 | `365e85984c80121d1da62754ab0627fd50b70ca7b7ab42a35974aa0f997e47ea`, matched after writing |
| Usage | 191 input, 625 output (= 25 s × 25 tokens/s), 79 thought, 0 cached, 816 total tokens. Modality breakdowns are also returned |
| Expense estimate | (output + thought) at the output rate, plus input at the input rate: about USD 0.0064 at the December 2026 Standard rates ($0.50 / $9), or USD 0.0129 at the January 2027 rates ($1 / $18). Actual billed expense is pending invoice matching |

Price check: the operator's price is 1200 credits (₹12) per sample. At the January 2027 rates and an assumed ₹88/USD, the estimated provider cost is about ₹1.13 (≈113 credits) per sample. Whether thought tokens bill at the audio-output rate is unverified, so the estimate counts them at that rate as a ceiling.

Not verified by this call: whether different calls with the same prompt give distinct voices, `voices.list`/`get`/`delete` behaviour, whether `voices.get` refreshes the 1-year TTL, rate limits, and behaviour after a timeout. The created voice was kept on Google (1 of 200 project slots), as the operator chose.

## Gemini Voice design — list, get, delete 2026-12-12

The operator authorized `voices.list`, `voices.get` and `voices.delete` calls only, with no creates. Each call below ran once, in order, through `backend/scripts/gemini-voice-design-spike.mjs` (`--list`, `--get`, `--delete`), with no retries. The target was the voice from the live sample above, `voice_k51uwnhqgsto`, created 2026-12-12T03:20:05Z with `expire_time` `2027-12-12T03:20:05.550969428Z`.

| # | Call | HTTP | Latency | Observation |
| --- | --- | --- | --- | --- |
| 1 | `GET /v1beta/voices` | 200 | 523 ms | 50 voices on page 1 (30 `prompted` project voices, then `prebuilt` voices sorted by id) plus `next_page_token` (snake_case). Target listed with `expire_time` unchanged. No `sample_audio` on any entry. Entry fields: `id`, `model`, `type`, `display_name`, `expire_time`, `gender`, `language_code`, `prompted.input` |
| 2 | `GET /v1beta/voices/voice_k51uwnhqgsto` | 200 | 924 ms | `expire_time` unchanged. Includes `sample_audio {mime_type, data}`, 1,207,760 bytes decoded, the same size as the create response |
| 3 | `DELETE /v1beta/voices/voice_k51uwnhqgsto` | 200 | 2,747 ms | Body `{}` |
| 4 | `GET /v1beta/voices/voice_k51uwnhqgsto` | 404 | not recorded (error path) | `{"error":{"code":404,"message":"The voice was not found or the caller does not have permission to access it.","status":"NOT_FOUND"}}` |
| 5 | `GET /v1beta/voices` | 200 | 508 ms | Target gone immediately. 29 `prompted` voices. The page still held 50 entries, with one more prebuilt voice filling the page. No other `expire_time` changed between calls 1 and 5 |

Findings:

- **TTL:** neither list nor get moved `expire_time`, so reading a voice does not refresh the 1-year expiry. Whether TTS use refreshes it was not tested. In call 1, some older project voices have an `expire_time` later than their siblings from the same batch, for example `Ember 2` at 2027-12-07T09:17Z against `Ember 1` and `Ember 3` at 2027-12-06T05:38Z. Something extended those voices on 2026-12-07. A synthesis or update is plausible but unverified.
- **Audio:** list omits `sample_audio`; get returns it in full. A UI that needs the preview has to call get per voice or store the WAV at creation.
- **Pagination:** list mixes project voices with prebuilt voices, and the default page size is 50. Counting project slots means filtering on `type: "prompted"` across all pages.
- **Delete:** delete returns 200 with `{}`, not 204, and takes effect at once for both get and list. Page 1 now shows 29 prompted voices. Later pages were not read, but prompted voices appear to sort before prebuilt ones.

## Gemini Voice design — documentation and forum research 2026-12-12

Official documentation:
- **TTL.** `expire_time` is output-only. It "is extended when the voice is used for speech synthesis or as a `base_voice`" ([voices reference](https://aistudio.google.com/api-reference/voices.md)). The 1-year window "resets each time the voice is actively used", and inactive voices are deleted automatically ([speech generation](https://aistudio.google.com/docs/speech-generation)). There is no extend, patch or TTL method. A Google reply on the [developer forum](https://discuss.ai.google.dev/t/designed-voices-voice-expire-after-1-year-is-there-any-way-to-keep-or-recreate-one/184899) (Oct 2026) confirms that synthesis resets `expire_time` to one year from that moment and that GETs do not. That matches the live list and get check above.
- **`base_voice`.** Optional, under `voice.prompted`. It takes a prebuilt name (e.g. `Puck`) or a stored `voice_…` id, and `input` then describes changes relative to the base. Other optional `voice` fields: `region_code`, `accent`, `persona`, `context`, `pitch` (low, medium or high) and `description` ([create voice](https://aistudio.google.com/api-reference/voices/create-voice.md)).
- **Errors.** Documented errors are `RESOURCE_EXHAUSTED` (stored-voice quota, or per-minute creation quota per the Cloud docs) and `INVALID_ARGUMENT` (prompted without `store: true`). 4xx and 5xx responses are not billed but count against quota ([billing](https://aistudio.google.com/docs/billing.md)). The Cloud docs say get, list and delete are not billed.

Timeouts: create returns the voice directly and has no `request_id` or idempotency key. Whether a voice is still created after a client timeout is not documented, and no forum reports were found. The SDKs auto-retry timeouts ([troubleshooting](https://aistudio.google.com/docs/troubleshooting.md)), which could create duplicates. Design consequences:
- use direct REST with no automatic retry and a generous deadline (the Cloud sample uses 60 s);
- give each call a unique `display_name`;
- after an ambiguous outcome, find the voice with `list` before deciding whether to retry;
- delete duplicates.

Known issues reported on the forum (Oct 2026): designed voices drift in long narration ([thread](https://discuss.ai.google.dev/t/gemini-3-8-tts-voice-consistency-issue/186103)), and custom voices don't work with `gemini-3.8-live`.
