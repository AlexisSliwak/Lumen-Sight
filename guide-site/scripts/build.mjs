import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const dist = new URL("dist/", root);

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await mkdir(new URL("vendor/", dist), { recursive: true });
await Promise.all(
  ["index.html", "styles.css", "app.js", "models.js"].map((name) =>
    cp(new URL(name, root), new URL(name, dist)),
  ),
);
await cp(
  new URL("node_modules/three/build/three.module.min.js", root),
  new URL("vendor/three.module.min.js", dist),
);
await cp(
  new URL("node_modules/three/build/three.core.min.js", root),
  new URL("vendor/three.core.min.js", dist),
);

const [html, css, script, models, threeModule, threeCore] = await Promise.all([
  readFile(new URL("index.html", root), "utf8"),
  readFile(new URL("styles.css", root), "utf8"),
  readFile(new URL("app.js", root), "utf8"),
  readFile(new URL("models.js", root), "utf8"),
  readFile(new URL("node_modules/three/build/three.module.min.js", root), "utf8"),
  readFile(new URL("node_modules/three/build/three.core.min.js", root), "utf8"),
]);
const textRoutes = [
  ["/", ["text/html; charset=utf-8", html]],
  ["/index.html", ["text/html; charset=utf-8", html]],
  ["/styles.css", ["text/css; charset=utf-8", css]],
  ["/app.js", ["text/javascript; charset=utf-8", script]],
  ["/models.js", ["text/javascript; charset=utf-8", models]],
  ["/vendor/three.module.min.js", ["text/javascript; charset=utf-8", threeModule]],
  ["/vendor/three.core.min.js", ["text/javascript; charset=utf-8", threeCore]],
];
const assetRoutes = await Promise.all([
  ["og-v2.png", "image/png"],
  ["lumen.svg", "image/svg+xml"],
  ["apartment.webp", "image/webp"],
  ["manrope.woff2", "font/woff2"],
  ["manrope-LICENSE.txt", "text/plain; charset=utf-8"],
].map(async ([name, type]) => {
  const file = await readFile(new URL("public/" + name, root));
  await writeFile(new URL(name, dist), file);
  return ["/" + name, [type, file.toString("base64")]];
}));
const worker = `const TEXT_ROUTES = new Map(${JSON.stringify(textRoutes)});
const ASSET_ROUTES = new Map(${JSON.stringify(assetRoutes)});
const securityHeaders = {
  "Content-Security-Policy": "default-src 'self'; img-src 'self'; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};
export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const textRoute = TEXT_ROUTES.get(pathname);
    if (textRoute) {
      const [contentType, body] = textRoute;
      return new Response(request.method === "HEAD" ? null : body, {
        headers: { ...securityHeaders, "Content-Type": contentType },
      });
    }
    const asset = ASSET_ROUTES.get(pathname);
    if (asset) {
      const [type, base64] = asset;
      const bytes = Uint8Array.from(atob(base64), (character) =>
        character.charCodeAt(0),
      );
      return new Response(request.method === "HEAD" ? null : bytes, {
        headers: {
          ...securityHeaders,
          "Cache-Control": "public, max-age=86400",
          "Content-Type": type,
        },
      });
    }
    return new Response("Not found", {
      status: 404,
      headers: { ...securityHeaders, "Content-Type": "text/plain; charset=utf-8" },
    });
  },
};
`;
await mkdir(new URL("server/", dist), { recursive: true });
await writeFile(new URL("server/index.js", dist), worker);
console.log("Static guide built in guide-site/dist");
