import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { config } from "telefunc";
import { expect, it, vi } from "vitest";

import { createApp } from "#/server/app";

vi.mock("@vikejs/hono", () => ({ default: () => undefined }));

const telefuncFile = "/pages/index/+Page.telefunc.ts";

it("validates todo writes through the database opened at app startup", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "vike-todos-"));
  try {
    const databaseFile = path.join(directory, "db.sqlite");
    {
      using db = new DatabaseSync(databaseFile);
      db.exec(`CREATE TABLE todos (
        id INTEGER PRIMARY KEY,
        title TEXT NOT NULL UNIQUE,
        completed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
    }
    vi.stubEnv("DATABASE_PROFILE", undefined);
    vi.stubEnv("DATABASE_FILE", databaseFile);

    const root = fileURLToPath(new URL("..", import.meta.url));
    config.root = root;
    config.telefuncFiles = [path.join(root, telefuncFile)];
    const app = createApp();
    vi.stubEnv("DATABASE_FILE", undefined);

    const call = (name: string, args: unknown[] = []) =>
      app.request("/_telefunc", {
        method: "POST",
        headers: { "x-telefunc-request": "txt" },
        body: JSON.stringify({ file: telefuncFile, name, args }),
      });
    const health = await app.request("/api/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: "vike-app" });

    const missingApi = await app.request("/api/missing");
    expect(missingApi.status).toBe(404);
    expect(await missingApi.text()).toBe("404 Not Found");

    const wrongTelefuncMethod = await app.request("/_telefunc");
    expect(wrongTelefuncMethod.status).toBe(400);
    expect(await wrongTelefuncMethod.text()).toBe("Malformed Telefunc Request");

    const malformedTelefuncJson = await app.request("/_telefunc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    });
    expect(malformedTelefuncJson.status).toBe(400);
    expect(await malformedTelefuncJson.text()).toBe(
      "Malformed Telefunc Request",
    );

    const unknownTelefunc = await call("onMissing");
    expect(unknownTelefunc.status).toBe(400);
    expect(await unknownTelefunc.text()).toBe("Malformed Telefunc Request");

    expect((await call("onLoadTodos")).ok).toBe(true);
    for (const title of ["", "   ", 42]) {
      expect((await call("onAddTodo", [title])).ok).toBe(false);
    }
    const afterInvalid = await call("onLoadTodos");
    expect(afterInvalid.ok).toBe(true);
    expect(await afterInvalid.json()).toMatchObject({ ret: [] });
    expect((await call("onAddTodo", ["  Ship a todo  "])).ok).toBe(true);
    const todos = await call("onLoadTodos");
    expect(todos.ok).toBe(true);
    expect(await todos.json()).toMatchObject({
      ret: [{ title: "Ship a todo" }],
    });
  } finally {
    vi.unstubAllEnvs();
    rmSync(directory, { force: true, recursive: true });
  }
});
