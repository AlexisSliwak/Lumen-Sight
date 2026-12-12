import { createServer } from "node:http";

const port = Number(process.env.PORT ?? 8124);
const states = new Map();
const seen = new Set();
let failuresRemaining = Number(process.env.FAIL_FIRST ?? 0);

createServer(async (request, response) => {
  const chunks = [];
  let body;
  try {
    for await (const chunk of request) chunks.push(chunk);
    body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
  } catch {
    response.writeHead(400).end("A JSON object is required");
    return;
  }

  if (request.method === "GET" && request.url === "/api/states") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(Object.fromEntries(states)));
    return;
  }
  if (request.method === "POST" && request.url === "/api/light") {
    if (failuresRemaining > 0) {
      failuresRemaining -= 1;
      response.writeHead(503).end("Injected failure");
      return;
    }
    if (!body.idempotency_key || !body.zone_id) {
      response.writeHead(400).end("idempotency_key and zone_id are required");
      return;
    }
    const duplicate = seen.has(body.idempotency_key);
    if (!duplicate) {
      seen.add(body.idempotency_key);
      states.set(body.zone_id, Boolean(body.on));
    }
    response.writeHead(202, { "content-type": "application/json" });
    response.end(JSON.stringify({ accepted: true, duplicate }));
    return;
  }
  response.writeHead(404).end("Not found");
}).listen(port, "127.0.0.1", () => {
  console.log(`Mock Home Assistant listening at http://127.0.0.1:${port}`);
});
