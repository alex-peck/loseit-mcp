import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { loadHttpConfig } from "../config.js";
import { EncryptedStore } from "./store.js";
import { UserClientManager } from "./userClients.js";

it("migrates an existing hosted account from web cookies on its first data read", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "loseit-mcp-session-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const secret = "session-test-secret-that-is-at-least-32-characters";
  const config = loadHttpConfig({
    MCP_PUBLIC_URL: "https://loseit.example.com",
    MCP_ENCRYPTION_SECRET: secret,
    MCP_DATA_PATH: join(directory, "server.enc.json"),
  });
  const store = new EncryptedStore(config.dataPath, secret);
  const email = "test@example.com";
  const id = createHmac("sha256", secret).update(email).digest("base64url");
  await store.update((state) => {
    state.users[id] = {
      id, email, password: "test", timezone: "America/Chicago",
      session: { cookies: { session: "old" }, userId: 42, username: "Test", timestamp: 0 },
      createdAt: 1, updatedAt: 1,
    };
  });
  const token = `header.${Buffer.from(JSON.stringify({ sub: "42", exp: Date.now() / 1000 + 3600 })).toString("base64url")}.signature`;
  const fetch = t.mock.method(globalThis, "fetch", async (url: string) =>
    url === "https://sync.loseit.com/account/login"
      ? Response.json({ access_token: token, refresh_token: "refresh" })
      : new Response(new Uint8Array([26, 0])),
  );
  const client = await new UserClientManager(config, store).getClient(id);
  assert.equal(fetch.mock.callCount(), 0);
  await client.getDays(client.getEarliestDay(), client.getEarliestDay());
  const reopened = new EncryptedStore(config.dataPath, secret);
  const migrated = await reopened.read((state) => state.users[id]);
  assert.equal(migrated?.syncSession?.accessToken, token);
  assert.equal(migrated?.session, undefined);
  assert.equal(fetch.mock.callCount(), 2);
});
