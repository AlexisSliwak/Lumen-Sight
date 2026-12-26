import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, isAbsolute, join, relative, resolve } from "node:path";

const root = resolve(process.argv[2] ?? "dist");
const preferredPort = Number(process.env.PORT ?? 4173);
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const server = createServer(async (request, response) => {
  const requested = request.url.split("?")[0];
  const path = resolve(join(root, requested === "/" ? "/index.html" : requested));
  const pathFromRoot = relative(root, path);
  if (pathFromRoot.startsWith("..") || isAbsolute(pathFromRoot)) {
    response.writeHead(403).end("Forbidden");
    return;
  }
  try {
    const metadata = await stat(path);
    if (!metadata.isFile()) throw new Error("Not a file");
    response.writeHead(200, {
      "Content-Type": types[extname(path)] ?? "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    const source = createReadStream(path);
    source.once("error", () => response.destroy());
    response.once("close", () => source.destroy());
    source.pipe(response);
  } catch {
    response.writeHead(404).end("Not found");
  }
});

let attempts = 0;
let activePort = preferredPort;

function listen() {
  server.listen(activePort, "127.0.0.1");
}

server.on("listening", () => {
  const address = server.address();
  console.log(`LUMEN_GUIDE_READY http://127.0.0.1:${address.port}`);
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE" && attempts === 0) {
    attempts += 1;
    activePort = 0;
    console.log(`LUMEN_GUIDE_PORT_BUSY ${preferredPort}`);
    setTimeout(listen, 25);
    return;
  }
  console.error(`LUMEN_GUIDE_ERROR ${error.message}`);
  process.exitCode = 1;
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}

listen();
