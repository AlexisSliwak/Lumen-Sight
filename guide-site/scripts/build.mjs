import { cp, mkdir, rm } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const dist = new URL("dist/", root);

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await Promise.all(
  ["index.html", "styles.css", "app.js"].map((name) =>
    cp(new URL(name, root), new URL(name, dist)),
  ),
);
console.log("Static guide built in guide-site/dist");
