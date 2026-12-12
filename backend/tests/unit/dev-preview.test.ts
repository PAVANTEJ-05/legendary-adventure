import { afterEach, expect, test, vi } from "vitest";
import {
  deployedDevPreview,
  deployedAudioRuntime,
  deployedDialogueEnabled,
  previewGemini,
} from "../../src/integrations/aws/runtime-settings.js";

const job = "d5ad1352-1123-4d4b-8f01-00159f0a399b";

function previewEnvironment() {
  vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "film-assets-dev-worker");
  vi.stubEnv("APP_ENV", "dev");
  vi.stubEnv("SSM_PARAMETER_PREFIX", "/film-assets/dev");
  vi.stubEnv("PHASE4_DEV_PREVIEW", "true");
  vi.stubEnv("LOCAL_PHASE2", undefined);
}

afterEach(() => vi.unstubAllEnvs());

test("fail closed outside explicitly enabled deployed dev", async () => {
  const read = vi.fn();
  previewEnvironment();
  vi.stubEnv("APP_ENV", "prod");
  expect(deployedDevPreview()).toBe(false);
  await expect(previewGemini(job, read)).resolves.toBeUndefined();
  await expect(deployedDialogueEnabled(job, read)).resolves.toBe(false);
  expect(read).not.toHaveBeenCalled();
  previewEnvironment();
  vi.stubEnv("LOCAL_PHASE2", "true");
  expect(deployedDevPreview()).toBe(false);
});

test.each([
  ["true", job, true],
  ["true", "all", true],
  ["false", "all", false],
  ["false", job, false],
  ["true", "a5ad1352-1123-4d4b-8f01-00159f0a399b", false],
  ["true", "disabled", false],
])(
  "dialogue uses the persistent dev flag and current organization",
  async (enabled, cohort, expected) => {
    previewEnvironment();
    const read = vi
      .fn()
      .mockResolvedValueOnce(enabled)
      .mockResolvedValueOnce(cohort);
    await expect(deployedDialogueEnabled(job, read)).resolves.toBe(expected);
    expect(read.mock.calls).toEqual([
      ["config/gemini-dialogue-enabled"],
      ["config/gemini-dialogue-org"],
    ]);
  },
);

test("does not load credentials with spending off or for a different job", async () => {
  previewEnvironment();
  const paused = vi.fn().mockResolvedValue("false");
  await expect(previewGemini(job, paused)).resolves.toBeUndefined();
  expect(paused.mock.calls).toEqual([["config/live-generation-enabled"]]);

  const other = vi
    .fn()
    .mockResolvedValueOnce("true")
    .mockResolvedValueOnce(
      JSON.stringify({
        job_id: "a5ad1352-1123-4d4b-8f01-00159f0a399b",
        max_exposure_micro_usd: "160000",
      }),
    );
  await expect(previewGemini(job, other)).resolves.toBeUndefined();
  expect(other.mock.calls).toEqual([
    ["config/live-generation-enabled"],
    ["config/gemini-preview-job"],
  ]);
});

test("production runtime uses only the production dialogue gate and never the legacy selector", async () => {
  previewEnvironment();
  vi.stubEnv("APP_ENV", "prod");
  vi.stubEnv("PRODUCTION_AUDIO", "true");
  expect(deployedAudioRuntime()).toBe(false);
  vi.stubEnv("SSM_PARAMETER_PREFIX", "/film-assets/prod");
  const read = vi
    .fn()
    .mockResolvedValueOnce("true")
    .mockResolvedValueOnce("all");
  await expect(deployedDialogueEnabled(job, read)).resolves.toBe(true);
  await expect(previewGemini(job, read)).resolves.toBeUndefined();
  expect(read.mock.calls).toEqual([
    ["config/gemini-dialogue-enabled"],
    ["config/gemini-dialogue-org"],
  ]);
});

test("selects a provider only after the deployed preview matches the authorized job and ceiling", async () => {
  previewEnvironment();
  const read = vi
    .fn()
    .mockResolvedValueOnce("true")
    .mockResolvedValueOnce(
      JSON.stringify({ job_id: job, max_exposure_micro_usd: "160000" }),
    )
    .mockResolvedValueOnce("fixture-key");
  await expect(previewGemini(job, read)).resolves.toBeTypeOf("function");
  expect(read.mock.calls).toEqual([
    ["config/live-generation-enabled"],
    ["config/gemini-preview-job"],
    ["secrets/gemini-api-key"],
  ]);
});
