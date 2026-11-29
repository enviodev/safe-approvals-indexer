// A stand-in for the external Safe list API, seeded from src/safes.ts.
//
//   GET  /safes                       -> ["0x...", ...]
//   POST /safes  {"address": "0x..."} -> adds a Safe while the indexer runs
//
// Run with `pnpm safes-api`, then set ENVIO_SAFES_API_URL=http://localhost:4010/safes
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const port = Number(process.env.PORT ?? 4010);
const seed = readFileSync(new URL("../src/safes.ts", import.meta.url), "utf8").match(/0x[0-9a-fA-F]{40}/g) ?? [];
const safes = new Set(seed);

createServer(async (req, res) => {
  const reply = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (req.url !== "/safes") return reply(404, { error: "not found" });
  if (req.method === "GET") return reply(200, [...safes]);
  if (req.method === "POST") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    try {
      const { address } = JSON.parse(raw);
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return reply(400, { error: "address must be a 20-byte hex string" });
      safes.add(address);
      console.log(`added ${address} (${safes.size} safes)`);
      return reply(201, { count: safes.size });
    } catch {
      return reply(400, { error: "body must be JSON" });
    }
  }
  reply(405, { error: "method not allowed" });
}).listen(port, () => console.log(`Safe list API on http://localhost:${port}/safes (${safes.size} safes)`));
