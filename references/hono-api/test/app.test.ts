import assert from "node:assert/strict";
import { it } from "node:test";

import { app } from "#/runtime";

void it("responds to the health route", async () => {
  const response = await app.request("/api/health");

  assert.equal(response.status, 200);
  assert.deepStrictEqual(await response.json(), { status: "ok" });
});

void it("responds to HEAD on the health route with an empty body", async () => {
  const response = await app.request("/api/health", { method: "HEAD" });

  assert.equal(response.status, 200);
  assert.equal(await response.text(), "");
});

void it("returns 404 for unmatched routes and unsupported methods", async () => {
  for (const [route, method] of [
    ["/api/missing", "GET"],
    ["/missing", "GET"],
    ["/api/health", "POST"],
  ] as const) {
    const response = await app.request(route, { method });

    assert.equal(response.status, 404, `${method} ${route}`);
    assert.equal(await response.text(), "404 Not Found", `${method} ${route}`);
  }
});
