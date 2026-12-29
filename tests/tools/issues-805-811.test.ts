import { resolve } from "node:path";
import { createContext, runInContext, runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/bridge/file-bridge.js", () => ({
  sendCommand: vi.fn().mockResolvedValue({ success: true, data: {} }),
  sendRawCommand: vi.fn().mockResolvedValue({ success: true, data: {} }),
  getTempDir: vi.fn().mockReturnValue("/tmp/test"),
  cleanupTempDir: vi.fn(),
}));

import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { getMediaTools } from "../../src/tools/media.js";
import { getMetadataTools } from "../../src/tools/metadata.js";
import { getProjectTools } from "../../src/tools/project.js";
import { getTrackTargetingTools } from "../../src/tools/track-targeting.js";
import { mutationReceipt } from "../../src/workflows/mutation-receipt.js";

const mockedSendCommand = vi.mocked(sendCommand);
const bridgeOptions = { tempDir: "/tmp/issues-805-811", timeoutMs: 5000 };
const media = getMediaTools(bridgeOptions);
const metadata = getMetadataTools(bridgeOptions);
const project = getProjectTools(bridgeOptions);
const trackTargeting = getTrackTargetingTools(bridgeOptions);

beforeEach(() => {
  mockedSendCommand.mockReset();
  mockedSendCommand.mockResolvedValue({ success: true, data: {} });
});

function lastScript(): string {
  return String(mockedSendCommand.mock.calls[0][0]);
}

describe("issue #805 — import_media with interchange files", () => {
  it("reports an XML import as committed_unverified instead of an error", async () => {
    await media.import_media.handler({ file_paths: [resolve("package.json")] });
    const script = lastScript();
    expect(script).toContain("[.](xml|aaf|edl|prproj)$");
    expect(script).toContain("interchange: true");
    expect(script).toContain('outcome: "committed_unverified"');
  });
});

describe("issue #806 — set_footage_interpretation field_type", () => {
  it("accepts field_type alone and reads it back", async () => {
    await metadata.set_footage_interpretation.handler({ item_id: "i1", field_type: 2 });
    const script = lastScript();
    expect(script).toContain("interp.fieldType = 2;");
    expect(script).toContain("observedField !== wantedField");
    expect(script).toContain("fieldType: observedField");
  });

  it("rejects an out-of-range field_type before contacting Premiere", async () => {
    const result = await metadata.set_footage_interpretation.handler({ item_id: "i1", field_type: 3 });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("field_type must be") });
    expect(mockedSendCommand).not.toHaveBeenCalled();
  });
});

describe("issue #807 — import_folder target_bin", () => {
  it("resolves target_bin, skips OS junk files, and imports into the bin", async () => {
    await media.import_folder.handler({ folder_path: process.cwd(), target_bin: 'clips"x' });
    const script = lastScript();
    expect(script).toContain('__findProjectItem("clips\\"x")');
    expect(script).toContain("thumbs[.]db|desktop[.]ini|[.]ds_store");
    expect(script).toContain("importFiles(filePaths, true, targetBin, false)");
    expect(script).toContain("targetBin: targetBin.name");
  });

  it("defaults to the project root", async () => {
    await media.import_folder.handler({ folder_path: process.cwd() });
    expect(lastScript()).toContain("var targetBin = app.project.rootItem;");
  });
});

describe("issue #808 — get_encoder_presets paging", () => {
  const presets = Array.from({ length: 10 }, (_, i) => ({ name: `P${i}`, path: `/p/${i}.epr`, format: "3F3F3F3F_4D6F6F56" }));

  it("pages after filtering and reports total and offset", async () => {
    mockedSendCommand.mockResolvedValueOnce({ success: true, data: { presets } });
    const result = await trackTargeting.get_encoder_presets.handler({ limit: 3, offset: 2 }) as { data: { count: number; total: number; offset: number; presets: Array<{ name: string }> } };
    expect(result.data).toMatchObject({ count: 3, total: 10, offset: 2 });
    expect(result.data.presets.map((p) => p.name)).toEqual(["P2", "P3", "P4"]);
  });

  it("returns everything when unpaged and rejects bad values", async () => {
    mockedSendCommand.mockResolvedValueOnce({ success: true, data: { presets } });
    const all = await trackTargeting.get_encoder_presets.handler({}) as { data: { count: number; total: number } };
    expect(all.data).toMatchObject({ count: 10, total: 10 });
    await expect(trackTargeting.get_encoder_presets.handler({ limit: 0 })).resolves.toMatchObject({ success: false });
  });
});

describe("set_active_sequence", () => {
  function show(openSequence: (id: string) => unknown, active: string | null) {
    const list = ["a", "b"].map((id) => ({ sequenceID: id, name: `Timeline ${id}` }));
    const at: { path: string; sequences: object; activeSequence: unknown; openSequence: typeof openSequence } = {
      path: "/p/one.prproj", sequences: Object.assign({ numSequences: 2 }, list), activeSequence: list.find((s) => s.sequenceID === active) ?? null, openSequence,
    };
    mockedSendCommand.mockImplementation(async (script: string) => JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, { app: { project: at } }))));
    return project.set_active_sequence.handler({ sequence_id: "b" });
  }
  it("opens the sequence's tab, as making it active alone doesn't", async () => {
    const openSequence = vi.fn(() => true);
    await expect(show(openSequence, "b")).resolves.toMatchObject({ success: true, data: { id: "b", opened: true } });
    expect(openSequence).toHaveBeenCalledWith("b");
  });
  it("fails when Premiere won't open it", async () => {
    await expect(show(() => false, "a")).resolves.toMatchObject({ success: false, error: expect.stringContaining("did not open") });
  });
  it("says when it can't tell, for one that was active already", async () => {
    await expect(show(() => false, "b")).resolves.toMatchObject({ success: true, data: { opened: false } });
  });
});

describe("issue #811 — import_fcp_xml into_open_project", () => {
  it("imports into the open project and verifies the sequence count grew", async () => {
    await project.import_fcp_xml.handler({ path: "/tmp/edit.xml", mode: "into_open_project", target_bin: "edits" });
    const script = lastScript();
    expect(script).toContain("app.project.importFiles([xmlFile.fsName], true, targetBin, false)");
    expect(script).toContain("sequencesAfter > sequencesBefore");
    expect(script).toContain('__findProjectItem("edits")');
    expect(script).not.toContain("openFCPXML");
  });

  it("reports the pre-existing project items, with their bins, that the imported sequences reuse", async () => {
    type Node = { nodeId: string; name: string; type: number; children?: { numItems: number; [i: number]: Node } };
    const bin = (nodeId: string, name: string, kids: Node[]): Node => ({ nodeId, name, type: 2, children: Object.assign({ numItems: kids.length }, kids) });
    const bgm = { nodeId: "bgm", name: "BGM.wav", type: 1 };
    const fresh = { nodeId: "fresh", name: "Card.png", type: 1 };
    const oldBin = bin("old", "Old Edit", [bin("music", "Music", [bgm])]);
    const root = bin("root", "Project", [oldBin]);
    const sequences: Record<string | number, unknown> & { numSequences: number } = { numSequences: 1, 0: { sequenceID: "s-old", name: "Old", videoTracks: { numTracks: 0 }, audioTracks: { numTracks: 0 } } };
    const imported = {
      sequenceID: "s-new", name: "EP1",
      videoTracks: { numTracks: 1, 0: { clips: { numItems: 1, 0: { projectItem: fresh } } } },
      audioTracks: { numTracks: 1, 0: { clips: { numItems: 2, 0: { projectItem: bgm }, 1: { projectItem: bgm } } } },
    };
    mockedSendCommand.mockImplementation(async (script: string) => JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, {
      File: function File(this: { exists: boolean; fsName: string }, p: string) { this.exists = true; this.fsName = p; },
      app: { project: { rootItem: root, sequences, importFiles: () => { sequences[1] = imported; sequences.numSequences = 2; return true; } } },
    }))));
    await expect(project.import_fcp_xml.handler({ path: "/tmp/edit.xml", mode: "into_open_project" })).resolves.toMatchObject({
      success: true,
      data: {
        verified: true,
        newSequences: 1,
        newSequenceNames: ["EP1"],
        reusedItems: [{ nodeId: "bgm", name: "BGM.wav", bin: "/Old Edit/Music" }],
        reusedItemCount: 1,
        newClipItemCount: 1,
        reuseNote: expect.stringContaining("find_item_usages"),
      },
    });
  });

  describe("when Premiere adds nothing at first", () => {
    const empty = { numTracks: 0 };
    function host(onImport: (sequences: Record<string | number, unknown> & { numSequences: number }, quiet: boolean, items: { numItems: number; [i: number]: unknown }) => unknown) {
      const items: { numItems: number; [i: number]: unknown } = { numItems: 0 };
      const sequences: Record<string | number, unknown> & { numSequences: number } = { numSequences: 0 };
      const tries: boolean[] = [];
      const world = createContext({
        File: function File(this: { exists: boolean; fsName: string }, p: string) { this.exists = true; this.fsName = p; },
        app: { project: { path: "/p/one.prproj", rootItem: { nodeId: "root", name: "Project", type: 3, children: items }, sequences,
          importFiles: (_files: string[], quiet: boolean) => { tries.push(quiet); return onImport(sequences, quiet, items); } } },
      });
      runInContext(getHelpersSource(), world); // one engine for every command, as in the panel
      mockedSendCommand.mockImplementation(async (script: string) => JSON.parse(String(runInContext(script, world))));
      return { tries, world };
    }
    const add = (sequences: Record<string | number, unknown> & { numSequences: number }) => { sequences[0] = { sequenceID: "new", name: "EP1", videoTracks: empty, audioTracks: empty }; sequences.numSequences = 1; };
    const go = async () => {
      vi.useFakeTimers();
      try {
        const result = project.import_fcp_xml.handler({ path: "/tmp/edit.xml", mode: "into_open_project" });
        await vi.runAllTimersAsync();
        return await result as { success: boolean; error?: string; data: Record<string, unknown> };
      } finally { vi.useRealTimers(); }
    };

    it("waits for a sequence that turns up after the script has ended, without importing twice", async () => {
      const { tries } = host((sequences) => { setTimeout(() => add(sequences), 1200); return true; });
      expect(await go()).toMatchObject({ success: true, data: { newSequences: 1, newSequenceNames: ["EP1"] } });
      expect(tries).toEqual([true]);
    });

    it("tries again as File > Import does, with messages allowed", async () => {
      const { tries } = host((sequences, quiet) => { if (!quiet) add(sequences); return !quiet; });
      expect(await go()).toMatchObject({ success: true, data: { newSequences: 1, targetBin: "Project", attempts: [{ suppressUI: true, returned: false }, { suppressUI: false, returned: true }] } });
      expect(tries).toEqual([true, false]);
    });

    it("says nothing changed, which leaves no lock, when neither try adds anything", async () => {
      const { tries } = host(() => false);
      const result = await go();
      expect(result).toMatchObject({ success: false, error: expect.stringContaining("nothing in the project changed"), data: { mutationOutcome: "not_applied" } });
      expect(result.error).toContain("Premiere returned false; Premiere returned false");
      expect(mutationReceipt(false, result.data, { dispatched: true }, "import_fcp_xml").outcome).toBe("not_applied");
      expect(tries).toEqual([true, false]);
    });

    it("keeps the outcome unknown when files came in but no sequence", async () => {
      host((_sequences, _quiet, items) => { items[items.numItems] = { nodeId: `f${items.numItems}`, name: "C1.MP4", type: 1 }; items.numItems++; return true; });
      const result = await go();
      expect(mutationReceipt(false, result.data, { dispatched: true }, "import_fcp_xml").outcome).toBe("unknown");
      expect(result.error).toContain("2 project item(s)");
    });

    it("stops if another project is opened meanwhile", async () => {
      const { world, tries } = host(() => { (world as { app: { project: { path: string } } }).app.project.path = "/p/other.prproj"; return true; });
      const result = await go();
      expect(result.error).toContain("Another project is open");
      expect(mutationReceipt(false, result.data, { dispatched: true }, "import_fcp_xml").outcome).toBe("unknown");
      expect(tries).toEqual([true]);
    });
  });

  it("rejects an unknown mode", async () => {
    const result = await project.import_fcp_xml.handler({ path: "/tmp/edit.xml", mode: "nope" as never });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("mode must be") });
    expect(mockedSendCommand).not.toHaveBeenCalled();
  });
});
