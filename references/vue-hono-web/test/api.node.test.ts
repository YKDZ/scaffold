import { afterEach, describe, expect, it, vi } from "vitest";

import { getHealth } from "../src/api.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getHealth", () => {
  it("returns valid health responses from /api/health", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ status: "ok" }))
      .mockResolvedValueOnce(Response.json({ status: "degraded" }));

    await expect(getHealth()).resolves.toEqual({ status: "ok" });
    await expect(getHealth()).resolves.toEqual({ status: "degraded" });
    expect(fetchSpy).toHaveBeenNthCalledWith(1, "/api/health");
    expect(fetchSpy).toHaveBeenNthCalledWith(2, "/api/health");
  });

  it("rejects structurally invalid health payloads", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const payload of [{}, "bad", null, [], { status: 42 }]) {
      fetchSpy.mockResolvedValueOnce(Response.json(payload));
      await expect(getHealth()).rejects.toThrow(/string status/u);
    }
  });

  it("rejects non-ok HTTP responses", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ status: "ok" }, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));

    await expect(getHealth()).rejects.toThrow(/Health check failed with 500/u);
    await expect(getHealth()).rejects.toThrow(/Health check failed with 503/u);
  });
});
