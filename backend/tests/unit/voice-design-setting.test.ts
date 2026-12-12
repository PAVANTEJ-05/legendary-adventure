import { afterEach, expect, test, vi } from "vitest";
import {
  deployedVoiceDesignEnabled,
  runtimeParameter,
} from "../../src/integrations/aws/runtime-settings.js";

afterEach(() => vi.unstubAllEnvs());

test.each([
  ["true", true],
  ["false", false],
  ["TRUE", false],
  ["", false],
  [undefined, false],
])("voice design is enabled only by the exact flag %j", async (value, on) => {
  const read = vi.fn().mockResolvedValue(value);
  await expect(deployedVoiceDesignEnabled(read)).resolves.toBe(on);
  expect(read.mock.calls).toEqual([["config/voice-design-enabled"]]);
});

test("a failed parameter read is not treated as enabled", async () => {
  const read = vi.fn().mockRejectedValue(new Error("ssm unavailable"));
  await expect(deployedVoiceDesignEnabled(read)).rejects.toThrow(
    "ssm unavailable",
  );
});

test("outside a deployed Lambda the default reader leaves voice design off", async () => {
  vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", undefined);
  vi.stubEnv("SSM_PARAMETER_PREFIX", "/film-assets/prod");
  await expect(runtimeParameter("config/voice-design-enabled")).resolves.toBe(
    undefined,
  );
  await expect(deployedVoiceDesignEnabled()).resolves.toBe(false);
  vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "film-assets-prod-api");
  vi.stubEnv("SSM_PARAMETER_PREFIX", "/film-assets/local");
  await expect(deployedVoiceDesignEnabled()).resolves.toBe(false);
});
