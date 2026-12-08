import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import { minify } from "terser";

// Folds the card game in play/ into one page, play.html, the way the score
// keeper's own bundles are built: the sources stay readable and the committed
// page is what ships. Everything is inline, so the page is a single cache
// entry and can never run with styles or code from another release.
//   node scripts/build-play-page.mjs          # rewrite play.html
// Run through `npm run build`, before the service worker is stamped.
const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const PAGE_PATH = "play.html";
// Runs in the head, before the first paint: the saved team colors and the web-face wait.
const HEAD_SCRIPTS = ["faces.js", "theme.js"];
// Each file builds on the ones before it.
const BODY_SCRIPTS = ["engine.js", "record.js", "ai.js", "table.js", "shadow.js", "qr.js", "link.js", "ui.js", "friends.js"];

const read = name => readFile(join(rootDir, "play", name), "utf8");

// The treatment css/app.min.css gets: formatting and comments go, every value stays as written.
function minifyCss(source) {
  const css = postcss.parse(source);
  css.walk(node => {
    if (node.type === "comment") {
      node.remove();
      return;
    }
    node.raws.before = "";
    node.raws.after = "";
    node.raws.between = node.type === "decl" ? ":" : "";
    delete node.raws.value;
  });
  css.raws.after = "";
  return css.toString();
}

// Every source file is its own closure, so local names can be shortened freely.
// What the files share (self.Engine and the like) is reached by property and is left alone.
async function minifyJs(names) {
  const source = (await Promise.all(names.map(read))).join("\n");
  const result = await minify(source, {
    module: false,
    toplevel: false,
    compress: { toplevel: false },
    mangle: { toplevel: false },
    format: { comments: false },
  });
  if (!result.code) throw new Error(`Nothing left of ${names.join(", ")} after minifying.`);
  return result.code;
}

export async function buildPlayPage() {
  const [template, styles, headScript, bodyScript] = await Promise.all([
    read("page.template.html"),
    read("style.css").then(minifyCss),
    minifyJs(HEAD_SCRIPTS),
    minifyJs(BODY_SCRIPTS),
  ]);
  if (/<\/script/i.test(headScript + bodyScript)) throw new Error("Script text would end its inline <script> early.");
  if (/<\/style/i.test(styles)) throw new Error("Style text would end its inline <style> early.");
  const slots = { "/*__CSS__*/": styles, "/*__HEAD_JS__*/": headScript, "/*__JS__*/": bodyScript };
  let page = template;
  for (const [slot, text] of Object.entries(slots)) {
    if (page.split(slot).length !== 2) throw new Error(`play/page.template.html needs exactly one ${slot} slot.`);
    page = page.replace(slot, () => text);
  }
  return page;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const page = await buildPlayPage();
  const pagePath = join(rootDir, PAGE_PATH);
  const current = await readFile(pagePath, "utf8").catch(() => null);
  if (current !== page) await writeFile(pagePath, page, "utf8");
  console.log(`Built ${PAGE_PATH}: ${Buffer.byteLength(page)} bytes.`);
}
