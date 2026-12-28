// Write per-extension files that `tsc` does not emit (it only compiles .ts).
// manifest.json holds the version, so that the gateway can report it for a
// manual install. Same file name and field as a release bundle. Extension icons live at src/<name>/icon.svg|png and must sit next to
// the compiled index.js in dist/<name>/ so the gateway can auto-detect them.
import { readdir, mkdir, copyFile, access, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(root, "src");
const distDir = path.join(root, "dist");
const ICONS = ["icon.svg", "icon.png"];

const entries = await readdir(srcDir, { withFileTypes: true });
let copied = 0;

for (const entry of entries) {
  if (!entry.isDirectory()) continue;
  const metadata = await readFile(path.join(srcDir, entry.name, "extension.json"), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (metadata) {
    const destDir = path.join(distDir, entry.name);
    await mkdir(destDir, { recursive: true });
    await writeFile(path.join(destDir, "manifest.json"), JSON.stringify({ version: JSON.parse(metadata).version }));
  } else {
    await rm(path.join(distDir, entry.name, "manifest.json"), { force: true });
  }
  for (const icon of ICONS) {
    const from = path.join(srcDir, entry.name, icon);
    try {
      await access(from);
    } catch {
      continue; // no such icon for this extension
    }
    const destDir = path.join(distDir, entry.name);
    await mkdir(destDir, { recursive: true });
    await copyFile(from, path.join(destDir, icon));
    copied += 1;
    console.log(`copied ${entry.name}/${icon}`);
  }
}

console.log(`copy-assets: ${copied} icon(s) copied to dist/`);
