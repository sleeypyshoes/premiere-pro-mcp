import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const synced = vi.hoisted(() => ({ looks: 0, size: null as number | null }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    // A synced folder that gives a new file other times each time it is looked at.
    stat: async (path: string) => {
      const found = await actual.stat(path);
      if (String(path).includes(".backup-")) {
        synced.looks++;
        found.mtimeMs += synced.looks * 1000;
        found.ctimeMs += synced.looks * 1000;
        if (synced.size !== null) found.size = synced.size;
      }
      return found;
    },
  };
});

import { createProjectBackup } from "../../src/tools/recovery.js";

describe("project backup in a synced folder", () => {
  let dir: string;
  let project: string;
  beforeEach(() => {
    synced.looks = 0;
    synced.size = null;
    dir = mkdtempSync(join(tmpdir(), "synced-backup-"));
    project = join(dir, "edit.prproj");
    writeFileSync(project, "the project");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("accepts a backup whose times change but whose contents match", async () => {
    const made = await createProjectBackup(project);
    expect(synced.looks).toBeGreaterThan(1);
    expect(made.byteIdentical).toBe(true);
    expect(readFileSync(made.backupPath, "utf8")).toBe("the project");
  });

  it("still refuses and removes a backup of another size", async () => {
    synced.size = 3;
    await expect(createProjectBackup(project)).rejects.toThrow("copied bytes do not match");
    expect(readdirSync(dir)).toEqual(["edit.prproj"]);
  });
});
