// A small web server to try the playground locally. It serves `site/` under `/lark/`, as GitHub Pages would.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const site = fileURLToPath(new URL("../site", import.meta.url));
const port = Number(process.env.PORT ?? 9190);
const types = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
  ".lark": "text/plain",
};

createServer(async (request, response) => {
  const path = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname);
  if (path === "/" || path === "/lark") return response.writeHead(302, { location: "/lark/" }).end();
  const file = normalize(join(site, path.replace(/^\/lark\//, "/").replace(/\/$/, "/index.html")));
  try {
    if (!path.startsWith("/lark/") || !file.startsWith(site + sep)) throw new Error("outside");
    const content = await readFile(file);
    response
      .writeHead(200, { "content-type": `${types[extname(file)] ?? "application/octet-stream"}; charset=utf-8` })
      .end(content);
  } catch {
    response.writeHead(404, { "content-type": "text/plain" }).end("not found");
  }
}).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}/lark/`));
