// Puts the playground together in `site/`: plain files that any web server can serve from any folder.
import { cpSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const site = `${root}site`;

rmSync(site, { recursive: true, force: true });
cpSync(`${root}playground`, site, { recursive: true });
cpSync(`${root}examples`, `${site}/examples`, { recursive: true });
// The browser loads the compiled modules as they are. The parts that need Node stay out.
const nodeOnly = /\/dist\/(cli\.js|bench|fuzz|interpret\.js)/;
cpSync(`${root}dist`, `${site}/js`, { recursive: true, filter: (path) => !nodeOnly.test(path) });
