import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Ponder finds the indexing files with its own copy of `glob` (`build/index.js`: `glob.sync("<src>/**\/*.{js,mjs,ts,mts}")`).
 * A dependency override once forced a `minimatch` under that `glob` that matched no file, and `ponder start` then failed
 * with "Found 0 registered indexing functions" while every other test passed (2026-12-10). This test uses the same `glob`
 * that Ponder resolves, with the same pattern, so an override that breaks it fails here instead of on the server.
 */
const indexerRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const ponderGlob = async (): Promise<{ sync: (pattern: string, options?: { ignore?: string[] }) => string[] }> => {
  const ponderEntry = fileURLToPath(import.meta.resolve("ponder"));
  const fromPonder = createRequire(ponderEntry);
  const module = (await import(fromPonder.resolve("glob"))) as { glob: { sync: (pattern: string, options?: { ignore?: string[] }) => string[] } };
  return module.glob;
};

describe("the glob that Ponder uses to find the indexing files", () => {
  it("finds the handler files under src", async () => {
    const glob = await ponderGlob();
    const pattern = path.join(indexerRoot, "src", "**/*.{js,mjs,ts,mts}").replace(/\\/g, "/");
    const files = glob.sync(pattern, { ignore: [path.join(indexerRoot, "src", "api", "**/*").replace(/\\/g, "/")] });
    const relative = files.map((file) => path.relative(indexerRoot, file).replace(/\\/g, "/"));
    expect(relative.some((file) => file.startsWith("src/handlers/"))).toBe(true);
  });
});
