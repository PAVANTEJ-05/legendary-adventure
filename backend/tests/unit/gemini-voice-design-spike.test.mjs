import { createServer, request } from "node:http";
import { describe, expect, it } from "vitest";
import {
  createVoice,
  deleteVoice,
  getVoice,
  inspectWav,
  listVoices,
  parseArgs,
  shapeOf,
  usageFields,
} from "../../scripts/gemini-voice-design-spike.mjs";

// 24 kHz mono 16-bit WAV with 4 data bytes (2 samples) and one extra chunk.
const wav = Buffer.from(
  "52494646" +
    "32000000" +
    "57415645" +
    "666d7420" +
    "10000000" +
    "0100" +
    "0100" +
    "c05d0000" +
    "80bb0000" +
    "0200" +
    "1000" +
    "64617461" +
    "04000000" +
    "ff00ff00" +
    "43325041" +
    "02000000" +
    "abcd",
  "hex",
);

async function withServer(handle, verify) {
  const server = createServer(handle);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  const seen = [];
  try {
    const send = (url, options, callback) => {
      const path = new URL(url).pathname;
      seen.push({ method: options.method, path });
      return request(`http://127.0.0.1:${port}${path}`, options, callback);
    };
    await verify(send, seen);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const readJson = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length
    ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
    : null;
};

describe("createVoice", () => {
  it("makes one prompted, stored create call and returns the sample with evidence", async () => {
    let body;
    let submissions = 0;
    await withServer(
      async (req, res) => {
        submissions += 1;
        body = await readJson(req);
        res.end(
          JSON.stringify({
            id: "voice_abc123",
            display_name: "vd-spike",
            expire_time: "2027-12-12T00:00:00Z",
            sample_audio: {
              mime_type: "audio/wav",
              data: wav.toString("base64"),
            },
            usage: { total_output_tokens: 12, note: "x" },
          }),
        );
      },
      async (send, seen) => {
        const { wav: out, evidence } = await createVoice({
          apiKey: "fixture",
          send,
        });
        expect(out).toEqual(wav);
        expect(seen).toEqual([{ method: "POST", path: "/v1beta/voices" }]);
        expect(evidence).toMatchObject({
          voice_id: "voice_abc123",
          http_status: 200,
          usage: { "usage.total_output_tokens": 12 },
          lifecycle: {
            expire_time: "2027-12-12T00:00:00Z",
            display_name: "vd-spike",
          },
          sample_audio: {
            mime_type: "audio/wav",
            channels: 1,
            sample_rate: 24000,
            bits_per_sample: 16,
            bytes: wav.length,
          },
        });
        expect(JSON.stringify(evidence.response_shape)).not.toContain("ff00");
      },
    );
    expect(submissions).toBe(1);
    expect(body).toMatchObject({
      store: true,
      voice: {
        model: "gemini-3.8-flash-tts",
        type: "prompted",
        prompted: { input: expect.any(String) },
      },
    });
  });

  it("accepts a voice that comes back without sample audio", async () => {
    await withServer(
      (_req, res) => res.end(JSON.stringify({ id: "voice_x" })),
      async (send) => {
        const result = await createVoice({ apiKey: "fixture", send });
        expect(result.wav).toBeNull();
        expect(result.evidence.sample_audio).toBeNull();
      },
    );
  });

  it.each([400, 429, 500])("does not retry after HTTP %i", async (status) => {
    let submissions = 0;
    await withServer(
      (_req, res) => {
        submissions += 1;
        res.writeHead(status);
        res.end('{"error":"nope"}');
      },
      async (send) => {
        await expect(createVoice({ apiKey: "fixture", send })).rejects.toThrow(
          `HTTP ${status}`,
        );
      },
    );
    expect(submissions).toBe(1);
  });

  it("rejects a response with no voice id", async () => {
    await withServer(
      (_req, res) => res.end(JSON.stringify({ name: "voices/1" })),
      async (send) => {
        await expect(createVoice({ apiKey: "fixture", send })).rejects.toThrow(
          "no voice id",
        );
      },
    );
  });

  it("times out a stalled response after one submission", async () => {
    let submissions = 0;
    await withServer(
      (_req, res) => {
        submissions += 1;
        res.writeHead(200);
        res.write("{");
      },
      async (send) => {
        await expect(
          createVoice({ apiKey: "fixture", timeoutMs: 200, send }),
        ).rejects.toThrow(/abort|timeout/i);
      },
    );
    expect(submissions).toBe(1);
  });
});

describe("deleteVoice", () => {
  it("sends one DELETE for the voice", async () => {
    await withServer(
      (_req, res) => res.end("{}"),
      async (send, seen) => {
        const evidence = await deleteVoice({
          apiKey: "fixture",
          voiceId: "voice_abc",
          send,
        });
        expect(evidence).toMatchObject({
          http_status: 200,
          voice_id: "voice_abc",
        });
        expect(seen).toEqual([
          { method: "DELETE", path: "/v1beta/voices/voice_abc" },
        ]);
      },
    );
  });

  it("refuses an id that is not a voice id, without calling", async () => {
    const send = () => {
      throw new Error("must not call");
    };
    await expect(
      deleteVoice({ apiKey: "fixture", voiceId: "../x", send }),
    ).rejects.toThrow("Bad voice id");
  });
});

describe("helpers", () => {
  it("inspectWav walks chunks and computes duration", () => {
    const info = inspectWav(wav);
    expect(info.chunks.map((c) => c.id)).toEqual(["fmt ", "data", "C2PA"]);
    expect(info.duration_ms).toBe(0);
    expect(() =>
      inspectWav(
        Buffer.from("not a wav file at all, definitely not, no no no"),
      ),
    ).toThrow();
  });

  it("shapeOf keeps field names and types only", () => {
    expect(shapeOf({ b: "secret", a: [1, 2], c: { d: null } })).toEqual({
      a: ["number"],
      b: "string",
      c: { d: "null" },
    });
  });

  it("usageFields finds numeric usage and token fields at any depth", () => {
    expect(
      usageFields({
        usage: { total_tokens: 5 },
        other: 1,
        meta: { billed_cost: 2 },
      }),
    ).toEqual({ "usage.total_tokens": 5, "meta.billed_cost": 2 });
  });

  it("parseArgs accepts live with an optional count of 1 to 4, or delete", () => {
    expect(parseArgs(["--live", "/tmp/x"])).toEqual({
      mode: "create",
      outDir: "/tmp/x",
      count: 1,
    });
    expect(parseArgs(["--live", "/tmp/x", "--count", "2"])).toMatchObject({
      count: 2,
    });
    expect(parseArgs(["--live", "/tmp/x", "--count", "9"])).toBeNull();
    expect(parseArgs(["--delete", "voice_a"])).toEqual({
      mode: "delete",
      voiceId: "voice_a",
    });
    expect(parseArgs(["--live"])).toBeNull();
  });
});

describe("deleteVoice status handling", () => {
  it("accepts 204 with an empty body", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(204);
        res.end();
      },
      async (send) => {
        const evidence = await deleteVoice({
          apiKey: "fixture",
          voiceId: "voice_abc",
          send,
        });
        expect(evidence).toMatchObject({ http_status: 204, response_body: "" });
      },
    );
  });

  it("surfaces a 404 without retrying", async () => {
    let calls = 0;
    await withServer(
      (_req, res) => {
        calls += 1;
        res.writeHead(404);
        res.end('{"error":{"code":404,"status":"NOT_FOUND"}}');
      },
      async (send) => {
        await expect(
          deleteVoice({ apiKey: "fixture", voiceId: "voice_abc", send }),
        ).rejects.toThrow("HTTP 404");
      },
    );
    expect(calls).toBe(1);
  });
});

describe("listVoices", () => {
  it("sends one GET and summarizes voices without dumping audio", async () => {
    let calls = 0;
    let url;
    await withServer(
      (_req, res) => {
        calls += 1;
        res.end(
          JSON.stringify({
            voices: [
              {
                id: "voice_abc",
                display_name: "vd-spike",
                expire_time: "2027-12-12T00:00:00Z",
                sample_audio: {
                  mime_type: "audio/wav",
                  data: wav.toString("base64"),
                },
              },
              { id: "voice_def", display_name: "other" },
            ],
            nextPageToken: "tok2",
          }),
        );
      },
      async (send, seen) => {
        // The shared helper forwards only the path, so record the full URL here.
        const recording = (target, options, callback) => {
          url = new URL(target);
          return send(target, options, callback);
        };
        const evidence = await listVoices({
          apiKey: "fixture",
          pageSize: 5,
          pageToken: "tok1",
          send: recording,
        });
        expect(seen).toEqual([{ method: "GET", path: "/v1beta/voices" }]);
        expect(evidence).toMatchObject({
          http_status: 200,
          count: 2,
          next_page_token: "tok2",
          voices: [
            {
              id: "voice_abc",
              display_name: "vd-spike",
              lifecycle: { expire_time: "2027-12-12T00:00:00Z" },
              sample_audio_present: true,
              sample_audio_bytes: wav.length,
            },
            {
              id: "voice_def",
              sample_audio_present: false,
              sample_audio_bytes: null,
            },
          ],
        });
        expect(JSON.stringify(evidence)).not.toContain(wav.toString("base64"));
      },
    );
    expect(calls).toBe(1);
    expect(url.href).toBe(
      "https://generativelanguage.googleapis.com/v1beta/voices?pageSize=5&pageToken=tok1",
    );
  });

  it("reads next_page_token and an empty list", async () => {
    await withServer(
      (_req, res) => res.end(JSON.stringify({ next_page_token: "t" })),
      async (send) => {
        const evidence = await listVoices({ apiKey: "fixture", send });
        expect(evidence).toMatchObject({
          count: 0,
          voices: [],
          next_page_token: "t",
        });
      },
    );
  });

  it("surfaces a 404 with a body excerpt and does not retry", async () => {
    let calls = 0;
    await withServer(
      (_req, res) => {
        calls += 1;
        res.writeHead(404);
        res.end("x".repeat(400));
      },
      async (send) => {
        const error = await listVoices({ apiKey: "fixture", send }).catch(
          (e) => e,
        );
        expect(error.message).toContain("HTTP 404");
        expect(error.message).toContain("x".repeat(300));
        expect(error.message).not.toContain("x".repeat(301));
      },
    );
    expect(calls).toBe(1);
  });
});

describe("getVoice", () => {
  it("sends one GET for the voice and reports lifecycle and sample size", async () => {
    let calls = 0;
    await withServer(
      (_req, res) => {
        calls += 1;
        res.end(
          JSON.stringify({
            id: "voice_abc",
            display_name: "vd-spike",
            expire_time: "2027-12-12T00:00:00Z",
            sample_audio: {
              mime_type: "audio/wav",
              data: wav.toString("base64"),
            },
          }),
        );
      },
      async (send, seen) => {
        const evidence = await getVoice({
          apiKey: "fixture",
          voiceId: "voice_abc",
          send,
        });
        expect(seen).toEqual([
          { method: "GET", path: "/v1beta/voices/voice_abc" },
        ]);
        expect(evidence).toMatchObject({
          call: "voices.get",
          http_status: 200,
          id: "voice_abc",
          lifecycle: {
            expire_time: "2027-12-12T00:00:00Z",
            display_name: "vd-spike",
          },
          sample_audio_present: true,
          sample_audio_bytes: wav.length,
        });
        expect(JSON.stringify(evidence)).not.toContain(wav.toString("base64"));
      },
    );
    expect(calls).toBe(1);
  });

  it("surfaces a 404 as an error without retrying", async () => {
    let calls = 0;
    await withServer(
      (_req, res) => {
        calls += 1;
        res.writeHead(404);
        res.end('{"error":{"code":404,"status":"NOT_FOUND"}}');
      },
      async (send) => {
        await expect(
          getVoice({ apiKey: "fixture", voiceId: "voice_gone", send }),
        ).rejects.toThrow(/HTTP 404: .*NOT_FOUND/);
      },
    );
    expect(calls).toBe(1);
  });

  it("refuses an id that is not a voice id, without calling", async () => {
    const send = () => {
      throw new Error("must not call");
    };
    await expect(
      getVoice({ apiKey: "fixture", voiceId: "../x", send }),
    ).rejects.toThrow("Bad voice id");
  });
});

describe("parseArgs list and get", () => {
  it("accepts --list alone and --get with one id", () => {
    expect(parseArgs(["--list"])).toEqual({ mode: "list" });
    expect(parseArgs(["--list", "extra"])).toBeNull();
    expect(parseArgs(["--get", "voice_a"])).toEqual({
      mode: "get",
      voiceId: "voice_a",
    });
    expect(parseArgs(["--get"])).toBeNull();
    expect(parseArgs(["--get", "voice_a", "x"])).toBeNull();
  });
});
