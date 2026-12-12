import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const dist = new URL("dist/", root);

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await mkdir(new URL("vendor/", dist), { recursive: true });
await Promise.all(
  ["index.html", "styles.css", "app.js"].map((name) =>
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
await cp(new URL("public/", root), dist, { recursive: true });

const [html, css, script, threeModule, threeCore, socialCard] = await Promise.all([
  readFile(new URL("index.html", root), "utf8"),
  readFile(new URL("styles.css", root), "utf8"),
  readFile(new URL("app.js", root), "utf8"),
  readFile(new URL("node_modules/three/build/three.module.min.js", root), "utf8"),
  readFile(new URL("node_modules/three/build/three.core.min.js", root), "utf8"),
  readFile(new URL("public/og-v2.png", root)),
]);
const textRoutes = [
  ["/", ["text/html; charset=utf-8", html]],
  ["/index.html", ["text/html; charset=utf-8", html]],
  ["/styles.css", ["text/css; charset=utf-8", css]],
  ["/app.js", ["text/javascript; charset=utf-8", script]],
  ["/vendor/three.module.min.js", ["text/javascript; charset=utf-8", threeModule]],
  ["/vendor/three.core.min.js", ["text/javascript; charset=utf-8", threeCore]],
];
const worker = `const TEXT_ROUTES = new Map(${JSON.stringify(textRoutes)});
const SOCIAL_CARD = ${JSON.stringify(socialCard.toString("base64"))};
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
    if (pathname === "/og-v2.png") {
      let bytes;
      if (request.method !== "HEAD") {
        const decoded = atob(SOCIAL_CARD);
        bytes = new Uint8Array(decoded.length);
        // Copy binary characters directly without the iterable mapper's overhead.
        for (let index = 0; index < decoded.length; index++) {
          bytes[index] = decoded.charCodeAt(index);
        }
      }
      return new Response(request.method === "HEAD" ? null : bytes, {
        headers: {
          ...securityHeaders,
          "Cache-Control": "public, max-age=86400",
          "Content-Type": "image/png",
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
