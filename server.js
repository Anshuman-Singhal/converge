// Zero-dependency static server for the converge web demo.
// Serves web/ and src/ so the browser imports the same CRDT module
// the tests exercise. Usage: node server.js (then open the printed URL).
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const types = { ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript", ".css": "text/css" };
const port = Number(process.env.PORT || 4181);

const server = createServer(async (req, res) => {
  const path = req.url.split("?")[0];
  const file = path === "/" ? "web/index.html" : path.replace(/^\//, "");
  if (file.includes("..")) {
    res.writeHead(400);
    res.end("bad path");
    return;
  }
  try {
    const body = await readFile(join(root, file));
    res.writeHead(200, { "Content-Type": types[extname(file)] || "text/plain" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
});

server.listen(port, () => {
  console.log(`converge demo at http://localhost:${port}`);
});
