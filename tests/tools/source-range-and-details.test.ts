import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/bridge/file-bridge.js", () => ({ sendCommand: vi.fn() }));

import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { getAdvancedTools } from "../../src/tools/advanced.js";
import { getInspectionTools } from "../../src/tools/inspection.js";

const mocked = vi.mocked(sendCommand);
const options = { tempDir: "/tmp/test", timeoutMs: 1000 };
const T = 254016000000;
const time = (ticks: number) => ({ ticks: String(Math.round(ticks)), seconds: ticks / T });
const list = <V>(items: V[], count: string) => new Proxy({}, { get: (_t, key) => (key === count ? items.length : items[Number(key)]) });

function run(host: object) {
  mocked.mockImplementation(async (script) => JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, {
    Time: class { ticks = "0"; }, ...host,
  }))));
}

function footage(length = 60) {
  const item = {
    nodeId: "film", name: "Wide.mp4", a: 4 * T, b: 9 * T, refuse: false,
    getFootageInterpretation: () => ({ frameRate: 25 }),
    getInPoint: () => time(item.a), getOutPoint: () => time(item.b),
    setInPoint(s: number) { item.a = Math.floor(s * 25 + 1e-6) * T / 25; },
    setOutPoint(s: number) { item.b = Math.min(length * T, Math.floor(s * 25 + 1e-6) * T / 25); },
  };
  const tracks = [[], []] as Array<Array<Record<string, unknown>>>;
  const seq = {
    timebase: String(T / 25),
    videoTracks: Object.assign({ numTracks: 1 }, [{ clips: list(tracks[0], "numItems") }]),
    audioTracks: Object.assign({ numTracks: 1 }, [{ clips: list(tracks[1], "numItems") }]),
    overwriteClip(_i: unknown, at: string) {
      tracks.forEach((t, n) => t.push({ nodeId: `new${n}`, projectItem: item, start: { ticks: at }, inPoint: time(item.a), outPoint: time(item.b) }));
    },
  };
  run({ app: { project: { rootItem: { children: Object.assign({ numItems: 1 }, [item]) }, activeSequence: seq } } });
  return { item, tracks };
}

beforeEach(() => vi.clearAllMocks());

describe("overwrite_clip with a part of the source", () => {
  const { overwrite_clip } = getAdvancedTools(options);

  it("places that part, names the new clips and puts the item's own marks back", async () => {
    const { item, tracks } = footage();
    const got = await overwrite_clip.handler({ item_id: "film", start_seconds: 5, source_in_seconds: 20, source_out_seconds: 22 });
    expect(got).toMatchObject({ success: true, data: { videoNodeId: "new0", audioNodeId: "new1", marksRestored: true } });
    expect(tracks.map((t) => [t[0].inPoint, t[0].outPoint])).toEqual([[time(20 * T), time(22 * T)], [time(20 * T), time(22 * T)]]);
    expect([item.a, item.b]).toEqual([4 * T, 9 * T]);
  });

  it("changes nothing when the part is outside the source", async () => {
    const { item, tracks } = footage(10);
    const got = await overwrite_clip.handler({ item_id: "film", start_seconds: 5, source_in_seconds: 8, source_out_seconds: 30 });
    expect(got).toMatchObject({ success: false, error: expect.stringContaining("Nothing was placed") });
    expect(tracks).toEqual([[], []]);
    expect([item.a, item.b]).toEqual([4 * T, 9 * T]);
  });

  it("wants both ends, in order, and no auto_empty", async () => {
    for (const range of [{ source_in_seconds: 1 }, { source_out_seconds: 1 }, { source_in_seconds: 2, source_out_seconds: 2 }, { source_in_seconds: -1, source_out_seconds: 2 }]) {
      expect((await overwrite_clip.handler({ item_id: "film", ...range })).success).toBe(false);
    }
    expect((await overwrite_clip.handler({ item_id: "film", source_in_seconds: 1, source_out_seconds: 2, audio_track_index: "auto_empty" })).error).toContain("auto_empty");
    expect(mocked).not.toHaveBeenCalled();
  });
});

describe("get_full_sequence_info with include_edit_details", () => {
  const prop = (displayName: string, value: unknown, moves = false) => ({ displayName, getValue: () => value, isTimeVarying: () => moves });
  const component = (displayName: string, matchName: string, ...props: object[]) => ({ displayName, matchName, properties: list(props, "numItems") });
  const clip = (nodeId: string, linked: object[] | null, ...components: object[]) => ({
    nodeId, name: nodeId, start: time(0), end: time(T), duration: time(T), inPoint: time(0), outPoint: time(T), mediaType: "Any",
    getSpeed: () => 1, getLinkedItems: () => (linked ? list(linked, "numItems") : null), components: list(components, "numItems"),
  });
  const host = () => {
    const sound = clip("sound", [{ nodeId: "film" }, { nodeId: "sound" }], component("Volumen", "Internal Volume Stereo", prop("Silencio", false), prop("Nivel", 10 ** ((-6 - 15) / 20))));
    const film = clip("film", [{ nodeId: "film" }, { nodeId: "sound" }], component("Opacity", "AE.ADBE Opacity", prop("Opacity", 80)), component("Motion", "AE.ADBE Motion", prop("Position", [0.5, 0.4]), prop("Scale", 157, true), prop("Scale Width", 100), prop("Rotation", 0)));
    const track = (c: object) => ({ name: "x", isMuted: () => false, isLocked: () => false, clips: list([c], "numItems"), transitions: list([], "numItems") });
    const seq = { name: "s", sequenceID: "s", timebase: String(T / 25), end: String(T), videoTracks: list([track(film)], "numTracks"), audioTracks: list([track(sound)], "numTracks") };
    run({ app: { project: { sequences: list([seq], "numSequences"), activeSequence: seq } } });
  };
  const { get_full_sequence_info } = getInspectionTools(options);

  it("adds links, the level and how the picture is placed", async () => {
    host();
    const { data } = await get_full_sequence_info.handler({ include_edit_details: true }) as { data: { videoTracks: Array<{ clips: unknown[] }>; audioTracks: Array<{ clips: Array<{ levelDb: number }> }> } };
    expect(data.videoTracks[0].clips[0]).toMatchObject({ linkedNodeIds: ["sound"], picture: { opacity: 80, position: [0.5, 0.4], scale: 157, rotation: 0, animated: ["scale"] } });
    expect(data.audioTracks[0].clips[0]).toMatchObject({ linkedNodeIds: ["film"] });
    expect(data.audioTracks[0].clips[0].levelDb).toBeCloseTo(-6, 5);
  });

  it("leaves them out unless asked", async () => {
    host();
    const { data } = await get_full_sequence_info.handler({}) as { data: { videoTracks: Array<{ clips: object[] }> } };
    expect(data.videoTracks[0].clips[0]).not.toHaveProperty("linkedNodeIds");
  });
});
