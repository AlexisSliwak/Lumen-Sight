import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";

import {parseBuild} from "../guide-state.js";

const root = new URL("../", import.meta.url);
const dist = new URL("dist/", root);

const metadata = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
const tag = process.env.LUMEN_RELEASE_TAG;
const version = process.env.LUMEN_RELEASE_VERSION || tag?.slice(1) || metadata.version;
if (!parseBuild(version) || version.split("-")[0] !== metadata.version || (tag && tag !== "v" + version)) {
  throw new Error("Guide version must match the running release.");
}

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await mkdir(new URL("vendor/", dist), { recursive: true });
await Promise.all(
  ["styles.css", "app.js", "models.js", "guide-state.js", "guide-settings.js"].map((name) =>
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

const [template, css, script, models, threeModule, threeCore, state, settings] = await Promise.all([
  readFile(new URL("index.html", root), "utf8"),
  readFile(new URL("styles.css", root), "utf8"),
  readFile(new URL("app.js", root), "utf8"),
  readFile(new URL("models.js", root), "utf8"),
  readFile(new URL("node_modules/three/build/three.module.min.js", root), "utf8"),
  readFile(new URL("node_modules/three/build/three.core.min.js", root), "utf8"),
  readFile(new URL("guide-state.js", root), "utf8"),
  readFile(new URL("guide-settings.js", root), "utf8"),
]);
const html = template
  .replace(/(<meta name="guide-version" content=")[^"]+/, "$1" + version)
  .replaceAll("v" + metadata.version, "v" + version);
await writeFile(new URL("index.html", dist), html);
const textRoutes = [
  ["/", ["text/html; charset=utf-8", html]],
  ["/index.html", ["text/html; charset=utf-8", html]],
  ["/styles.css", ["text/css; charset=utf-8", css]],
  ["/app.js", ["text/javascript; charset=utf-8", script]],
  ["/guide-state.js", ["text/javascript; charset=utf-8", state]],
  ["/guide-settings.js", ["text/javascript; charset=utf-8", settings]],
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
  ["three-LICENSE.txt", "text/plain; charset=utf-8", "node_modules/three/LICENSE"],
].map(async ([name, type, source]) => {
  const file = await readFile(new URL(source ?? "public/" + name, root));
  await writeFile(new URL(name, dist), file);
  return ["/" + name, [type, file.toString("base64")]];
}));
const worker = `const TEXT_ROUTES = new Map(${JSON.stringify(textRoutes)});
const ASSET_ROUTES = new Map(${JSON.stringify(assetRoutes)});
const securityHeaders = {
  "Content-Security-Policy": "default-src 'self'; connect-src https://api.github.com; img-src 'self'; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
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
      let bytes;
      if (request.method !== "HEAD") {
        const decoded = atob(base64);
        bytes = new Uint8Array(decoded.length);
        // Copy bytes directly, avoiding an iterable allocation for each asset.
        for (let index = 0; index < decoded.length; index++) {
          bytes[index] = decoded.charCodeAt(index);
        }
      }
      return new Response(bytes, {
        headers: {
          ...securityHeaders,
          "Cache-Control": "public, max-age=86400",
          "Content-Type": type,
        },
      });
    }
    return new Response(request.method === "HEAD" ? null : "Not found", {
      status: 404,
      headers: { ...securityHeaders, "Content-Type": "text/plain; charset=utf-8" },
    });
  },
};
`;
await mkdir(new URL("server/", dist), { recursive: true });
await writeFile(new URL("server/index.js", dist), worker);
console.log("Static guide built in guide-site/dist");

// A portable copy must open on file: without a server, extraction or network.
// Bare module names keep the lazily loaded 3D renderer shared by both scenes.
const jsUrl = source => "data:text/javascript;base64," + Buffer.from(source).toString("base64");
const imports = {
  "guide-state": jsUrl(state),
  "guide-settings": jsUrl(settings.replaceAll('"./guide-state.js"', '"guide-state"')),
  "lumen-models": jsUrl(models.replaceAll('"./vendor/three.module.min.js"', '"lumen-three"')),
  "lumen-three": jsUrl(threeModule.replaceAll("./three.core.min.js", "lumen-three-core")),
  "lumen-three-core": jsUrl(threeCore),
};
const app = script.replaceAll('"./models.js"', '"lumen-models"')
  .replaceAll('"./guide-state.js"', '"guide-state"')
  .replaceAll('"./guide-settings.js"', '"guide-settings"');
const files = new Map(assetRoutes);
const dataUrl = path => {
  const [type, value] = files.get("/" + path);
  return "data:" + type + ";base64," + value;
};
const license = ["/manrope-LICENSE.txt", "/three-LICENSE.txt"]
  .map(file => Buffer.from(files.get(file)[1], "base64").toString("utf8")).join("\n");
const offline = html
  .replace(/    <link rel="preload"[^>]+>\n/, "")
  .replaceAll('"lumen.svg"', '"' + dataUrl("lumen.svg") + '"')
  .replaceAll('"apartment.webp"', '"' + dataUrl("apartment.webp") + '"')
  .replace('<link rel="stylesheet" href="styles.css">', () =>
    "<style>" + css.replaceAll("manrope.woff2", dataUrl("manrope.woff2")) + "</style>\n<!-- " + license + " -->")
  .replace('<script type="module" src="app.js"></script>', () =>
    '<script type="importmap">' + JSON.stringify({imports}) + '</script>\n<script type="module">' + app + '</script>');
await writeFile(new URL("standalone.html", dist), offline);
