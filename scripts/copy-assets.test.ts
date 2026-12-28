import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const script = fileURLToPath(new URL("copy-assets.mjs", import.meta.url));
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "copy-assets-"));
  await mkdir(join(root, "scripts"));
  await copyFile(script, join(root, "scripts/copy-assets.mjs"));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("removes the version of an earlier build when the metadata is gone", async () => {
  await mkdir(join(root, "src/atlas"), { recursive: true });
  await mkdir(join(root, "dist/atlas"), { recursive: true });
  await writeFile(join(root, "dist/atlas/manifest.json"), JSON.stringify({ version: "1.4.2" }));

  const result = spawnSync(process.execPath, [join(root, "scripts/copy-assets.mjs")], { encoding: "utf8" });

  expect(result.status, result.stderr).toBe(0);
  await expect(readFile(join(root, "dist/atlas/manifest.json"))).rejects.toThrow();
});

it("writes the version of each extension next to its build", async () => {
  await mkdir(join(root, "src/atlas"), { recursive: true });
  await writeFile(join(root, "src/atlas/extension.json"), JSON.stringify({ version: "1.4.2", tagline: "Read maps" }));
  await mkdir(join(root, "src/shared"), { recursive: true });

  const result = spawnSync(process.execPath, [join(root, "scripts/copy-assets.mjs")], { encoding: "utf8" });

  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(await readFile(join(root, "dist/atlas/manifest.json"), "utf8"))).toEqual({ version: "1.4.2" });
  await expect(readFile(join(root, "dist/shared/manifest.json"))).rejects.toThrow();
});
