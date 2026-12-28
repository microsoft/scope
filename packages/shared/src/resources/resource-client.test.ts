// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, describe, expect, it, vi } from "vitest";
import { ResourceClient } from "./resource-client.js";

const API = "http://api.test";
const SCOPE = "?projectId=project-1";

const revision = {
  _id: "rev-uuid",
  resourceId: "res-uuid",
  slug: "simulator",
  ref: "simulator@r2",
  setup: { sh: "echo up" },
  exports: ["SIMULATOR_URL"],
};

/** Stubs fetch with a URL -> JSON body table; unlisted URLs respond 404. */
function stubApi(routes: Record<string, unknown>) {
  const fetchMock = vi.fn(async (url: string) =>
    url in routes
      ? new Response(JSON.stringify(routes[url]), { status: 200 })
      : new Response(null, { status: 404 }),
  );
  vi.stubGlobal("fetch", fetchMock);

  return { requestedUrls: () => fetchMock.mock.calls.map(([url]) => url) };
}

describe("ResourceClient", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("resolves a pinned slug@rN spec by revision number, scoped to the project", async () => {
    const api = stubApi({
      [`${API}/api/v1/resources/simulator/revisions/2${SCOPE}`]: revision,
      [`${API}/api/v1/resources/res-uuid${SCOPE}`]: { name: "GitHub Simulator" },
    });

    // The trailing slash and surrounding whitespace must not leak into URLs.
    const config = await new ResourceClient(`${API}/`).resolveResource("project-1", " simulator@r2 ");

    expect(config).toEqual({
      ref: "simulator@r2",
      resourceId: "res-uuid",
      revisionId: "rev-uuid",
      slug: "simulator",
      name: "GitHub Simulator",
      setup: { sh: "echo up" },
      exports: ["SIMULATOR_URL"],
    });
    expect(api.requestedUrls()).toEqual([
      `${API}/api/v1/resources/simulator/revisions/2${SCOPE}`,
      `${API}/api/v1/resources/res-uuid${SCOPE}`,
    ]);
  });

  it("tries a bare spec as a revision id before falling back to the latest revision", async () => {
    const api = stubApi({
      [`${API}/api/v1/resources/simulator/revisions/latest${SCOPE}`]: revision,
    });

    const config = await new ResourceClient(API).resolveResource("project-1", "simulator");

    expect(config.revisionId).toBe("rev-uuid");
    // The parent lookup 404s here, so the display name falls back to the slug.
    expect(config.name).toBe("simulator");
    expect(api.requestedUrls().slice(0, 2)).toEqual([
      `${API}/api/v1/resources/revisions/simulator${SCOPE}`,
      `${API}/api/v1/resources/simulator/revisions/latest${SCOPE}`,
    ]);
  });

  it.each(["simulator@r0", "simulator@r1.5", "simulator@rlatest", "simulator@r", "   "])(
    "rejects the malformed spec %j without calling the API",
    async (spec) => {
      const api = stubApi({});

      await expect(new ResourceClient(API).resolveResource("project-1", spec)).rejects.toThrow("[ResourceClient]");
      expect(api.requestedUrls()).toEqual([]);
    },
  );

  it("fails when the resource does not exist", async () => {
    stubApi({});

    await expect(new ResourceClient(API).resolveResource("project-1", "missing")).rejects.toThrow(
      "resource 'missing' not found",
    );
  });

  it("surfaces a server error instead of treating it as not found", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(new ResourceClient(API).resolveResource("project-1", "simulator")).rejects.toThrow("failed: 500");
    // No fallback to "latest" after a failed revision-id lookup.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves spec order when resolving several resources", async () => {
    stubApi({
      [`${API}/api/v1/resources/revisions/b${SCOPE}`]: { ...revision, ref: "b@r1" },
      [`${API}/api/v1/resources/revisions/a${SCOPE}`]: { ...revision, ref: "a@r1" },
    });

    const configs = await new ResourceClient(API).resolveResources("project-1", ["b", "a"]);

    expect(configs.map((config) => config.ref)).toEqual(["b@r1", "a@r1"]);
  });
});
