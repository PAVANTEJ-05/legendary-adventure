import { EventEmitter } from "node:events";
import { createServer, request as localRequest } from "node:http";
import type { request } from "node:https";
import { Readable } from "node:stream";
import { expect, test, vi } from "vitest";
import {
  geminiDialogueTts,
  geminiTts,
} from "../../src/integrations/gemini/tts.js";
import { geminiDialoguePayload } from "../../src/modules/jobs/dialogue.js";
import { dialogueWavHeader } from "../../src/modules/audio/native-wav.js";
import { ttsDiagnostic } from "../../src/integrations/gemini/tts-diagnostics.js";

const native = Buffer.from(
  "524946463200000057415645666d74201000000001000100c05d000080bb0000020010006461746102000000ff00433250410300000001020300",
  "hex",
);

test("reads the documented Interactions error code without retaining the message", () => {
  expect(
    ttsDiagnostic(
      403,
      JSON.stringify({
        error: {
          code: "permission_denied",
          message: "secret-key and private-script",
        },
      }),
    ),
  ).toEqual({ status: 403, code: "permission_denied" });
  for (const body of [
    "not JSON secret-key",
    "null",
    JSON.stringify({
      error: {
        code: "secret-key",
        status: "private-script",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "secret-key",
          },
        ],
      },
    }),
  ])
    expect(ttsDiagnostic(403, body)).toEqual({ status: 403 });
});

test("identifies the production billing rejection without emitting provider text", async () => {
  const { send, posted } = fixture(
    {
      error: {
        code: "permission_denied",
        message:
          "Your billing account has a payment or verification issue. Check secret-key private-script https://billing.example/private",
      },
    },
    403,
  );
  const report = vi.fn();
  await expect(
    geminiDialogueTts("secret-key", send, 2000, report)(dialoguePayload(), 1),
  ).resolves.toEqual({ kind: "credential_error" });
  expect(report).toHaveBeenCalledExactlyOnceWith({
    status: 403,
    code: "permission_denied",
    reason: "BILLING_ACCOUNT_ISSUE",
  });
  expect(JSON.stringify(report.mock.calls)).not.toMatch(
    /secret-key|private-script|billing.example/,
  );
  expect(posted).toHaveBeenCalledTimes(1);
});
const selection = {
  provider: "gemini",
  model: "gemini-3.8-flash-tts",
  input: { text: "Fixture", voice_id: "Kore", style: "Quietly" },
  estimation_policy: {
    voices: ["Kore"],
    max_input_bytes: 256,
    max_output_ms: 12_000,
    gemini: {
      input_micro_usd_per_million: "500000",
      output_micro_usd_per_million: "9000000",
      valid_until: "2100-01-01T00:00:00Z",
      max_output_tokens: 250,
    },
  },
};
const response = (data: string) => ({
  status: "completed",
  steps: [
    {
      type: "model_output",
      content: [{ type: "audio", mime_type: "audio/wav", data }],
    },
  ],
  usage: {
    total_input_tokens: 7,
    total_output_tokens: 48,
    total_thought_tokens: 0,
  },
});

function fixture(body: unknown, status = 200) {
  const posted = vi.fn();
  const send = vi.fn((_url, _options, onResponse) => {
    const req = new EventEmitter();
    return Object.assign(req, {
      end(payload: Buffer) {
        posted(JSON.parse(payload.toString()));
        onResponse(
          Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
            statusCode: status,
          }),
        );
      },
    });
  });
  return { send: send as unknown as typeof request, posted };
}

function dialoguePayload(cap = 63) {
  return geminiDialoguePayload(
    {
      schema_version: 2,
      service: "tts",
      model: "gemini-3.8-flash-tts",
      input: {
        speakers: [
          { id: "a", voice_id: "Kore" },
          { id: "b", voice_id: "Puck" },
        ],
        turns: [
          { speaker: "b", text: "First", style: "Quietly" },
          { speaker: "a", text: "Second" },
          { speaker: "b", text: "Third" },
        ],
      },
    },
    0,
    3,
    cap,
  );
}

test.each([401, 403, 429, 500, 503])(
  "reports sanitized HTTP %s evidence once without changing outcomes or retrying",
  async (status) => {
    const body = {
      error: {
        status: "PERMISSION_DENIED",
        message: "secret-key private-script https://signed.example/audio",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "API_KEY_SERVICE_BLOCKED",
            metadata: { api_key: "secret-key", script: "private-script" },
          },
        ],
      },
    };
    for (const dialogue of [false, true]) {
      const { send, posted } = fixture(body, status);
      const report = vi.fn();
      const outcome = dialogue
        ? await geminiDialogueTts(
            "secret-key",
            send,
            2000,
            report,
          )(dialoguePayload(), 1)
        : await geminiTts(
            "secret-key",
            send,
            undefined,
            2000,
            report,
          )(selection);
      expect(outcome).toEqual({
        kind:
          status === 401 || status === 403
            ? "credential_error"
            : !dialogue && status === 429
              ? "throttled"
              : "unknown",
      });
      expect(report).toHaveBeenCalledExactlyOnceWith({
        status,
        code: "PERMISSION_DENIED",
        reason: "API_KEY_SERVICE_BLOCKED",
      });
      expect(JSON.stringify(report.mock.calls)).not.toMatch(
        /secret-key|private-script|signed.example/,
      );
      expect(posted).toHaveBeenCalledTimes(1);
    }
  },
);

test("bounds error diagnostics and ignores untrusted codes, reasons and observer failures", async () => {
  for (const body of [
    { error: { status: "SECRET", details: [{ reason: "PRIVATE_SCRIPT" }] } },
    { padding: "x".repeat(70_000), error: { status: "PERMISSION_DENIED" } },
    "invalid JSON envelope",
  ]) {
    const { send, posted } = fixture(body, 403);
    const report = vi.fn(() => {
      throw new Error("observer failed");
    });
    await expect(
      geminiDialogueTts("fixture", send, 2000, report)(dialoguePayload(), 1),
    ).resolves.toEqual({ kind: "credential_error" });
    expect(report).toHaveBeenCalledExactlyOnceWith({ status: 403 });
    expect(posted).toHaveBeenCalledTimes(1);
  }
});

test("submits one planned dialogue call in turn order and reports measured frames and usage", async () => {
  const { send, posted } = fixture(response(native.toString("base64")));
  await expect(
    geminiDialogueTts("fixture", send)(dialoguePayload(), 1),
  ).resolves.toMatchObject({
    kind: "usable",
    inputTokens: 7,
    outputTokens: 48,
    wav: native,
    pcm: { frames: 1, duration_ms: 1 },
  });
  expect(posted).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      input: [
        {
          type: "user_input",
          content: [
            {
              type: "text",
              text: "First",
              annotations: [
                { type: "speech_metadata", speaker: "b", style: "Quietly" },
              ],
            },
            {
              type: "text",
              text: "Second",
              annotations: [{ type: "speech_metadata", speaker: "a" }],
            },
            {
              type: "text",
              text: "Third",
              annotations: [{ type: "speech_metadata", speaker: "b" }],
            },
          ],
        },
      ],
      generation_config: {
        max_output_tokens: 63,
        speech_config: {
          speakers: [
            { speaker: "b", voice: "Puck" },
            { speaker: "a", voice: "Kore" },
          ],
        },
      },
    }),
  );
});

test("retains usage for capped, over-limit and incomplete dialogue audio", async () => {
  const body = response(native.toString("base64"));
  for (const [data, cap, inputTokens] of [
    [body, 48, 7],
    [body, 47, 7],
    [{ ...body, status: "incomplete" }, 63, 7],
    [{ ...body, status: 99, steps: "malformed" }, 63, 7],
    [{ ...body, incomplete_details: { reason: "max_output_tokens" } }, 63, 7],
    [{ ...body, usage: { ...body.usage, total_input_tokens: 8193 } }, 63, 8193],
  ] as const) {
    const { send, posted } = fixture(data);
    await expect(
      geminiDialogueTts("fixture", send)(dialoguePayload(cap), 1),
    ).resolves.toEqual({
      kind: "unusable",
      inputTokens,
      outputTokens: 48,
    });
    expect(posted).toHaveBeenCalledTimes(1);
  }
});

test("does not retry an unknown dialogue result or accept usage with unsupported thought tokens", async () => {
  const body = response(native.toString("base64"));
  const throttled = fixture(body, 429);
  const unsupported = fixture({
    ...body,
    usage: { ...body.usage, total_thought_tokens: 1 },
  });
  for (const { send, posted } of [throttled, unsupported]) {
    await expect(
      geminiDialogueTts("fixture", send)(dialoguePayload(), 1),
    ).resolves.toEqual({ kind: "unknown" });
    expect(posted).toHaveBeenCalledTimes(1);
  }
  const { send, posted } = fixture(body);
  await expect(
    geminiDialogueTts("fixture", send)(dialoguePayload(0), 1),
  ).resolves.toEqual({ kind: "non_billable" });
  expect(posted).not.toHaveBeenCalled();
});

test("bounds the dialogue WAV by the remaining frames and retains usage on one-frame overflow", async () => {
  const wav = Buffer.concat([dialogueWavHeader(2), Buffer.alloc(4)]);
  const body = response(wav.toString("base64"));
  const { send, posted } = fixture(body);
  await expect(
    geminiDialogueTts("fixture", send)(dialoguePayload(), 1),
  ).resolves.toEqual({
    kind: "unusable",
    inputTokens: 7,
    outputTokens: 48,
  });
  expect(posted).toHaveBeenCalledTimes(1);
  const excessive = fixture({ ...body, padding: "x".repeat(500_000) });
  await expect(
    geminiDialogueTts("fixture", excessive.send)(dialoguePayload(), 1),
  ).resolves.toEqual({ kind: "unknown" });
  expect(excessive.posted).toHaveBeenCalledTimes(1);
});

test("submits the validated voice and preserves the native WAV including C2PA", async () => {
  const { send, posted } = fixture(response(native.toString("base64")));
  await expect(geminiTts("fixture", send, 160000n)(selection)).resolves.toEqual(
    {
      kind: "confirmed",
      actualMicroUsd: "436",
      usage: { input_units: "7", output_tokens: "48", output_ms: "1" },
      wav: native,
    },
  );
  expect(posted).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      store: false,
      stream: false,
      generation_config: {
        speech_config: [{ voice: "Kore" }],
        max_output_tokens: 250,
      },
    }),
  );
});

test("keeps metering for malformed WAV and treats missing usage and throttling as unknown", async () => {
  const bad = fixture(response("YmFk"));
  await expect(
    geminiTts("fixture", bad.send)(selection),
  ).resolves.toMatchObject({
    kind: "confirmed",
    actualMicroUsd: "436",
    usage: { output_ms: "0" },
  });
  const missing = fixture({
    ...response(native.toString("base64")),
    usage: undefined,
  });
  await expect(geminiTts("fixture", missing.send)(selection)).resolves.toEqual({
    kind: "unknown",
  });
  const throttle = fixture({}, 429);
  await expect(geminiTts("fixture", throttle.send)(selection)).resolves.toEqual(
    { kind: "throttled" },
  );
  expect(throttle.posted).toHaveBeenCalledTimes(1);
});

test("does not submit over the approved exposure or after a rate card expires", async () => {
  const { send, posted } = fixture(response(native.toString("base64")));
  await expect(geminiTts("fixture", send, 50_000n)(selection)).resolves.toEqual(
    { kind: "rejected" },
  );
  const expired = structuredClone(selection);
  expired.estimation_policy.gemini.valid_until = "2026-01-01T00:00:00Z";
  await expect(geminiTts("fixture", send)(expired)).resolves.toEqual({
    kind: "rejected",
  });
  expect(posted).not.toHaveBeenCalled();
});

test.each(["timeout", "oversize", "error_timeout"] as const)(
  "production transport stops after one %s response",
  async (mode) => {
    let calls = 0;
    const server = createServer((_request, res) => {
      calls++;
      res.writeHead(mode === "error_timeout" ? 403 : 200);
      if (mode !== "oversize") res.write("{");
      else res.end(Buffer.alloc(9 * 1024 * 1024));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing test listener");
    const send = ((_url: string, options: object, onResponse: () => void) =>
      localRequest(
        `http://127.0.0.1:${address.port}`,
        options,
        onResponse,
      )) as typeof request;
    try {
      const report = vi.fn();
      const result = geminiTts(
        "fixture",
        send,
        undefined,
        mode !== "oversize" ? 150 : 2_000,
        report,
      )(selection);
      if (mode === "error_timeout") {
        await expect(result).resolves.toEqual({ kind: "credential_error" });
        expect(report).toHaveBeenCalledExactlyOnceWith({ status: 403 });
      } else
        await expect(result).rejects.toThrow(
          mode === "timeout" ? /abort/i : "Gemini response exceeded bound",
        );
      expect(calls).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

test("sends a designed voice that admission recorded in the snapshot", async () => {
  const { send, posted } = fixture(response(native.toString("base64")));
  const designed = {
    ...selection,
    input: { ...selection.input, voice_id: "voice_abc123" },
    designed_voices: [
      {
        id: "00000000-0000-4000-8000-0000000000d1",
        voice_id: "voice_abc123",
        scope: "GLOBAL",
      },
    ],
  };
  await expect(geminiTts("fixture", send)(designed)).resolves.toMatchObject({
    kind: "confirmed",
    wav: native,
  });
  expect(posted).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      generation_config: {
        speech_config: [{ voice: "voice_abc123" }],
        max_output_tokens: 250,
      },
    }),
  );
});

test("refuses a designed voice the snapshot does not record, without sending", async () => {
  const { send, posted } = fixture(response(native.toString("base64")));
  const voice = { ...selection.input, voice_id: "voice_abc123" };
  for (const snapshot of [
    { ...selection, input: voice },
    {
      ...selection,
      input: voice,
      estimation_policy: {
        ...selection.estimation_policy,
        voices: ["Kore", "voice_abc123"],
      },
    },
    {
      ...selection,
      input: voice,
      designed_voices: [
        {
          id: "00000000-0000-4000-8000-0000000000d1",
          voice_id: "voice_other",
        },
      ],
    },
    { ...selection, input: { ...selection.input, voice_id: "bad voice!" } },
  ])
    await expect(geminiTts("fixture", send)(snapshot)).resolves.toEqual({
      kind: "rejected",
    });
  expect(posted).not.toHaveBeenCalled();
});
