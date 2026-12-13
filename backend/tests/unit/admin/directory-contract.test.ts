// The admin directory shows each workspace's balance. A longer Sound effect or
// Music clip can take it below zero (OVERAGE), so `available` may be negative;
// `reserved` never is.
import { describe, expect, it } from "vitest";
import { adminDirectoryResponse } from "../../../src/modules/admin/dashboard.js";

const row = (available: string, reserved = "0") => ({
  items: [
    {
      org_id: "50000000-0000-4000-8000-000000000001",
      name: "Studio",
      org_active: true,
      user_id: "50000000-0000-4000-8000-000000000002",
      email: null,
      user_active: true,
      available,
      reserved,
    },
  ],
  next_cursor: null,
});

describe("admin directory contract", () => {
  it("accepts a balance below zero", () => {
    expect(adminDirectoryResponse.parse(row("-519")).items[0]!.available).toBe(
      "-519",
    );
    expect(() => adminDirectoryResponse.parse(row("20007"))).not.toThrow();
  });

  it("still refuses a negative hold and non-integers", () => {
    expect(() => adminDirectoryResponse.parse(row("0", "-1"))).toThrow();
    for (const bad of ["1.5", "--1", "", "1e3"])
      expect(() => adminDirectoryResponse.parse(row(bad)), bad).toThrow();
  });
});
