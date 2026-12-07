// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Framework's version resolver hardcodes npmjs.org; honor pnpm's explicit registry
// in this child process only. No report data is sent to either registry.
const configured = process.env.npm_config_registry;
if (configured && configured !== "https://registry.npmjs.org/") {
  const registry = new URL(configured);
  if (registry.protocol !== "https:" || registry.username || registry.password) {
    throw new Error("Observable build requires an HTTPS npm registry URL without embedded credentials");
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === "https://registry.npmjs.org") {
      const parts = url.pathname.slice(1).split("/");
      const packageSegments = parts[0].startsWith("@") ? 2 : 1;
      const tag = parts.length > packageSegments ? parts.pop() : undefined;
      input = new URL(parts.join("/") + url.search, registry.href.endsWith("/") ? registry : `${registry}/`);
      const response = await originalFetch(input, init);
      if (!response.ok || !tag) return response;
      // Some npm-compatible mirrors expose dist-tags only in package metadata.
      const metadata = await response.json();
      const version = metadata["dist-tags"]?.[tag] ?? tag;
      if (!metadata.versions?.[version]) throw new Error(`Configured npm registry has no '${tag}' for ${parts.join("/")}`);
      return Response.json(metadata.versions[version]);
    }
    // Framework owns request/failure handling; do not stack a second retry layer.
    return originalFetch(input, init);
  };
}
