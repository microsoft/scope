// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, it, expect, afterEach } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { Collection } from "mongodb";
import type { KeyDocument } from "shared";
import type { SecretStore } from "./keyvault-store.js";
import { createKeyRouter } from "./routes.js";

function makeKeyCollection(seed: Partial<KeyDocument>[]) {
  const docs = new Map<string, any>(seed.map((d) => [d._id as string, { ...d }]));
  return {
    findOne: async (f: any) => {
      const d = docs.get(f._id);
      return d && !d.deletedAt ? { ...d } : null;
    },
    findOneAndUpdate: async (f: any, update: any) => {
      const d = docs.get(f._id);
      if (!d || d.deletedAt) return null;
      Object.assign(d, update.$set ?? {});
      return { ...d };
    },
  } as unknown as Collection<KeyDocument>;
}

function makeStore(initial: Record<string, string>) {
  const kv = new Map<string, string>(Object.entries(initial));
  return {
    setSecret: async (name: string, value: string) => void kv.set(name, value),
    getSecret: async (name: string) => kv.get(name) ?? "",
    deleteSecret: async (name: string) => void kv.delete(name),
    _kv: kv,
  } as unknown as SecretStore & { _kv: Map<string, string> };
}

let server: Server;
let baseUrl: string;

function listen(col: Collection<KeyDocument>, store: SecretStore): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use(createKeyRouter(col, store));
  return new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
}

afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

const put = (id: string, body: unknown) =>
  fetch(`${baseUrl}/api/v1/keys/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const foundry = { _id: "k1", type: "azure-ai-foundry", secretName: "s-k1" } as Partial<KeyDocument>;
const secret = JSON.stringify({
  endpoint: "https://r.services.ai.azure.com/models",
  apiKey: "abc",
  model: "gpt-4.1",
});

describe("PUT /api/v1/keys/:id — Foundry model update", () => {
  it("swaps the model and keeps endpoint + apiKey", async () => {
    const store = makeStore({ "s-k1": secret });
    await listen(makeKeyCollection([foundry]), store);

    const res = await put("k1", { model: " gpt-4.1-mini " });
    expect(res.status).toBe(200);
    expect(JSON.parse(store._kv.get("s-k1")!)).toEqual({
      endpoint: "https://r.services.ai.azure.com/models",
      apiKey: "abc",
      model: "gpt-4.1-mini",
    });
  });

  it("clears the model when null or empty", async () => {
    const store = makeStore({ "s-k1": secret });
    await listen(makeKeyCollection([foundry]), store);

    expect((await put("k1", { model: "" })).status).toBe(200);
    expect(JSON.parse(store._kv.get("s-k1")!)).not.toHaveProperty("model");
  });

  it("rejects model updates on non-Foundry keys", async () => {
    const store = makeStore({ "s-k2": "ghp_x" });
    await listen(
      makeKeyCollection([{ _id: "k2", type: "github-pat-classic", secretName: "s-k2" }]),
      store,
    );

    const res = await put("k2", { model: "gpt-4.1" });
    expect(res.status).toBe(400);
    expect(store._kv.get("s-k2")).toBe("ghp_x");
  });

  it("404s for an unknown key and leaves metadata-only updates alone", async () => {
    const store = makeStore({ "s-k1": secret });
    await listen(makeKeyCollection([foundry]), store);

    expect((await put("nope", { model: "x" })).status).toBe(404);
    expect((await put("k1", { comment: "hi" })).status).toBe(200);
    expect(store._kv.get("s-k1")).toBe(secret);
  });
});