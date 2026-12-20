import assert from "node:assert/strict";
import { it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { loadConfig } from "../config.js";
import { LoseItSyncClient } from "../loseit/syncClient.js";
import { createServer } from "../server.js";

function message(field: number, body: Buffer): Buffer {
  assert.ok(body.length < 128);
  return Buffer.concat([Buffer.from([field * 8 + 2, body.length]), body]);
}

it("serves synced food logs through MCP and merges a deletion on the next sync", async (t) => {
  const config = loadConfig({ LOSEIT_EMAIL: "test@example.com", LOSEIT_PASSWORD: "test" });
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-02T12:00:00Z") });
  const token = `header.${Buffer.from(JSON.stringify({ sub: "42", exp: Date.now() / 1000 + 3600 })).toString("base64url")}.signature`;
  const amount = Buffer.alloc(9);
  amount[0] = 25;
  amount.writeDoubleLE(2, 1);
  const energy = Buffer.alloc(9);
  energy[0] = 17;
  energy.writeDoubleLE(180, 1);
  const id = message(5, Buffer.from([123]));
  const entry = message(2, Buffer.concat([Buffer.from([16, 172, 71, 24, 1]), id]));
  const serving = message(4, Buffer.concat([
    message(1, amount),
    message(2, message(13, Buffer.concat([message(1, Buffer.from("energy")), energy]))),
  ]));
  const weight = Buffer.alloc(9);
  weight[0] = 17;
  weight.writeDoubleLE(175, 1);
  const budget = Buffer.alloc(9);
  budget[0] = 9;
  budget.writeDoubleLE(2000, 1);
  const bundle = message(3, Buffer.concat([
    message(7, Buffer.concat([entry, message(3, message(2, Buffer.from("Apple"))), serving])),
    message(6, Buffer.concat([Buffer.from([8, 172, 71]), weight])),
    message(12, Buffer.concat([Buffer.from([8, 172, 71, 24, 180, 1, 32, 100]), message(2, budget)])),
  ]));
  const deleted = message(3, message(7, message(2, Buffer.concat([id, Buffer.from([48, 1])]))));
  const requests: Buffer[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === "https://sync.loseit.com/account/login") {
      assert.equal(String(init.body), "grant_type=password&username=test%40example.com&password=test");
      return Response.json({ access_token: token, refresh_token: "refresh" });
    }
    assert.equal(url, "https://gateway.loseit.com/user/loseItTransactionBundle");
    assert.equal(new Headers(init.headers).get("Authorization"), `Bearer ${token}`);
    assert.ok(Buffer.isBuffer(init.body));
    requests.push(init.body);
    return new Response(Uint8Array.from(requests.length === 1 ? bundle : deleted));
  });
  const server = createServer(new LoseItSyncClient(config));
  const client = new Client({ name: "test", version: "1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    assert.ok(tools.every((tool) => tool.annotations?.readOnlyHint));
    assert.ok(!tools.some((tool) => tool.name === "loseit_log_food"));
    const call = (name: string, args: Record<string, string>) =>
      client.callTool({ name, arguments: args });
    // 9132 is 2026-01-01.
    const date = "2026-01-01";
    const log = await call("loseit_get_food_log", { date });
    assert.equal(log.isError, undefined);
    assert.match(JSON.stringify(log.structuredContent), /"name":"Apple".*"meal":"lunch".*"servingAmount":2/);
    assert.match(JSON.stringify(log.structuredContent), /"totalCalories":180/);
    const summary = await call("loseit_get_daily_summary", { date });
    assert.match(JSON.stringify(summary.structuredContent), /"caloriesBudget":2000,"caloriesEaten":180,"exerciseCalories":100,"caloriesRemaining":1920/);
    assert.match(JSON.stringify(summary.structuredContent), /"weight":175/);
    const range = { startDate: date, endDate: date };
    const weights = await call("loseit_get_weight_history", range);
    assert.match(JSON.stringify(weights.structuredContent), /"weight":175/);
    const nutrition = await call("loseit_get_nutrition_history", range);
    assert.match(JSON.stringify(nutrition.structuredContent), /"calories":180/);
    assert.equal(requests.length, 1);

    t.mock.timers.tick(120_000);
    const after = await call("loseit_get_food_log", { date });
    assert.match(JSON.stringify(after.structuredContent), /"entries":\[\],"totalCalories":0/);
    assert.equal(requests.length, 2);
    assert.notDeepEqual(requests[0], requests[1]);
    const old = await call("loseit_get_food_log", { date: "2020-01-01" });
    assert.equal(old.isError, true);
    assert.match(JSON.stringify(old.content), /history is available from/);
  } finally {
    await client.close();
    await server.close();
  }
});

it("shortens a first sync that Lose It rejects as too far back", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-20T20:00:00Z") });
  const config = loadConfig({ LOSEIT_EMAIL: "test@example.com", LOSEIT_PASSWORD: "test" });
  const payload = Buffer.from(JSON.stringify({ sub: "42", exp: Date.now() / 1000 + 3600 })).toString("base64url");
  const since: number[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.ok(Buffer.isBuffer(init.body));
    let value = 0;
    for (let i = 1, scale = 1; ; i++, scale *= 128) {
      const byte = init.body[i]!;
      value += (byte & 127) * scale;
      if (byte < 128) break;
    }
    since.push(value);
    return since.length === 1
      ? new Response("INVALID_ARGUMENT: since too old", { status: 409 })
      : new Response(null);
  });
  const client = new LoseItSyncClient(config, {
    deviceId: "C1438D6A-00EF-4981-8A5D-4F569887DBAD",
    email: config.email, accessToken: `header.${payload}.sig`, refreshToken: "refresh",
  });
  const today = client.getEarliestDay() + 364;
  assert.deepEqual(await client.getDays(today, today), []);
  assert.equal(since.length, 2);
  // Local midnight in Chicago, less an hour of margin (CST in December, CDT in June).
  assert.equal(new Date(since[0]!).toISOString(), "2025-12-21T05:00:00.000Z");
  assert.equal(new Date(since[1]!).toISOString(), "2026-06-24T04:00:00.000Z");
  assert.equal(client.getEarliestDay(), today - 179);
  await assert.rejects(client.getDays(today - 200, today), /available from 2026-06-24/);
});

it("refreshes a rejected mobile token once and keeps the device identity", async (t) => {
  const config = loadConfig({ LOSEIT_EMAIL: "test@example.com", LOSEIT_PASSWORD: "test" });
  const deviceId = "C1438D6A-00EF-4981-8A5D-4F569887DBAD";
  const payload = Buffer.from(JSON.stringify({ sub: "42", exp: Date.now() / 1000 + 3600 })).toString("base64url");
  const old = `header.${payload}.old`;
  const fresh = `header.${payload}.fresh`;
  const bearerTokens: Array<string | null> = [];
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get("x-Loseit-Device"), deviceId);
    if (url === "https://sync.loseit.com/account/login") {
      assert.equal(String(init.body), `grant_type=refresh_token&access_token=${old}&refresh_token=refresh`);
      return Response.json({ access_token: fresh });
    }
    bearerTokens.push(headers.get("Authorization"));
    return bearerTokens.length === 1 ? new Response(null, { status: 401 }) : new Response(null);
  });
  const saved: string[] = [];
  const client = new LoseItSyncClient(config, {
    deviceId, email: config.email, accessToken: old, refreshToken: "refresh",
  }, async (session) => { saved.push(session.accessToken); });
  const day = client.getEarliestDay();
  assert.deepEqual(await client.getDays(day, day), []);
  assert.deepEqual(bearerTokens, [`Bearer ${old}`, `Bearer ${fresh}`]);
  assert.deepEqual(saved, [fresh]);
  assert.equal(fetch.mock.callCount(), 3);
});
