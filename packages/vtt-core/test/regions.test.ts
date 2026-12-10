/// <reference types="node" />
import { describe, expect, it } from "vitest";
import { VTTParser, VTTRegion, computeRegionLayout } from "../src";

function parseVTT(input: string) {
    return new VTTParser(input);
}

function timestamp(seconds: number): string {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    const millis = Math.floor((seconds % 1) * 1000);
    const pad = (n: number, len = 2) => String(n).padStart(len, "0");
    return `${pad(hours)}:${pad(minutes)}:${pad(secs)}.${pad(millis, 3)}`;
}

/** A file exercising every region setting, shared references and detached cues. */
const REGION_SHOWCASE = `WEBVTT

REGION
id:main width:32%
lines:5
regionanchor:41%,20% viewportanchor:31%,84%
scroll:up

REGION
id:plain

REGION
id:dup width:42%

REGION
id:dup
width:67%

00:00:00.000 --> 00:00:02.000 region:main
first cue in main

00:00:01.000 --> 00:00:03.000 region:main
second cue sharing main

00:00:00.000 --> 00:00:02.000 region:plain
default region cue

00:00:00.000 --> 00:00:02.000 region:dup
duplicate id resolves last

00:00:00.000 --> 00:00:02.000 region:missing
unknown region

00:00:00.000 --> 00:00:02.000 line:5 region:main
explicit line detaches

00:00:00.000 --> 00:00:02.000 region:main line:10%
explicit percent line detaches (order reversed)

00:00:00.000 --> 00:00:02.000 vertical:rl region:main
vertical detaches

00:00:00.000 --> 00:00:02.000 size:50% region:main
non-full width detaches

00:00:00.000 --> 00:00:02.000 region:main size:100%
full width keeps region

00:00:00.000 --> 00:00:02.000 position:25%,center region:main
position only keeps region
`;

describe("WebVTT regions — declaration reading and linkage (A1/A3)", () => {
    it("reads every region field from the file", () => {
        const parser = parseVTT(REGION_SHOWCASE);
        const main = parser.regions.find(r => r.id === "main")!;
        expect(main).toMatchObject({
            id: "main",
            width: 32,
            lines: 5,
            regionAnchorX: 41,
            regionAnchorY: 20,
            viewportAnchorX: 31,
            viewportAnchorY: 84,
            scroll: "up",
        });
        const plain = parser.regions.find(r => r.id === "plain")!;
        expect(plain).toMatchObject({
            id: "plain",
            width: 100,
            lines: 3,
            regionAnchorX: 0,
            regionAnchorY: 100,
            viewportAnchorX: 0,
            viewportAnchorY: 100,
            scroll: "",
        });
    });

    it("resolves cues to the shared region object (same layout instance for all references)", () => {
        const parser = parseVTT(REGION_SHOWCASE);
        const mainRegions = parser.regions.filter(r => r.id === "main");
        expect(mainRegions).toHaveLength(1);
        const main = mainRegions[0];
        const mainCues = parser.cues.filter(c => c.text.startsWith("first cue") || c.text.startsWith("second cue"));
        expect(mainCues).toHaveLength(2);
        for (const cue of mainCues) {
            expect(cue.region).toBe(main);
        }
        // The region list exposes the same object the cues point at.
        expect(parser.cues[0]!.region).toBe(parser.regions[0]);
    });

    it("resolves duplicate identifiers to the last declaration", () => {
        const parser = parseVTT(REGION_SHOWCASE);
        const dupRegions = parser.regions.filter(r => r.id === "dup");
        expect(dupRegions.map(r => r.width)).toEqual([42, 67]);
        const dupCue = parser.cues.find(c => c.text === "duplicate id resolves last")!;
        expect(dupCue.region).toBe(dupRegions[1]);
        expect(dupCue.region?.width).toBe(67);
    });

    it("leaves region null for unknown identifiers and empty references", () => {
        const parser = parseVTT(REGION_SHOWCASE);
        const missing = parser.cues.find(c => c.text === "unknown region")!;
        expect(missing.region).toBeNull();
    });

    it("parses tab/newline separated region settings across lines", () => {
        const vtt = [
            "WEBVTT",
            "",
            "REGION",
            "id:split\t\twidth:10%",
            "lines:5",
            "regionanchor:40%,20%    viewportanchor:30%,80% \tscroll:up",
            "",
            "00:00:00.000 --> 00:00:02.000 region:split",
            "ok",
            "",
        ].join("\n");
        const region = parseVTT(vtt).regions[0]!;
        expect(region).toMatchObject({
            id: "split", width: 10, lines: 5,
            regionAnchorX: 40, regionAnchorY: 20,
            viewportAnchorX: 30, viewportAnchorY: 80, scroll: "up",
        });
    });
});

describe("WebVTT regions — explicit positioning detaches cues (A2)", () => {
    const detachCases: Array<{ setting: string; expected: Partial<{ line: number | "auto"; snapToLines: boolean; vertical: "" | "rl" | "lr"; size: number }> }> = [
        { setting: "line:5", expected: { line: 5, snapToLines: true } },
        { setting: "line:10%", expected: { line: 10, snapToLines: false } },
        { setting: "line:1.5", expected: { line: 1.5, snapToLines: true } },
        { setting: "vertical:rl", expected: { vertical: "rl" } },
        { setting: "vertical:lr", expected: { vertical: "lr" } },
        { setting: "size:50%", expected: { size: 50 } },
        { setting: "size:0%", expected: { size: 0 } },
    ];

    it.each(detachCases)("detaches for $setting regardless of token order", ({ setting, expected }) => {
        for (const line of [
            `00:00:00.000 --> 00:00:02.000 ${setting} region:main`,
            `00:00:00.000 --> 00:00:02.000 region:main ${setting}`,
        ]) {
            const vtt = ["WEBVTT", "", "REGION", "id:main", "", line, "text", ""].join("\n");
            const cue = parseVTT(vtt).cues[0]!;
            expect(cue.region, `region should be null for ${line}`).toBeNull();
            expect(cue).toMatchObject(expected);
        }
    });

    it("keeps the region for size:100% and position-only settings", () => {
        const vtt = [
            "WEBVTT", "", "REGION", "id:main", "",
            "00:00:00.000 --> 00:00:02.000 region:main size:100%", "a", "",
            "00:00:00.000 --> 00:00:02.000 region:main position:25%,center", "b", "",
            "00:00:00.000 --> 00:00:02.000 region:main align:left", "c", "",
        ].join("\n");
        const cues = parseVTT(vtt).cues;
        expect(cues[0]!.region?.id).toBe("main");
        expect(cues[1]!.region?.id).toBe("main");
        expect(cues[2]!.region?.id).toBe("main");
    });

    it("does not detach when the explicit setting itself is invalid", () => {
        const vtt = [
            "WEBVTT", "", "REGION", "id:main", "",
            "00:00:00.000 --> 00:00:02.000 region:main line:abc", "a", "",
            "00:00:00.000 --> 00:00:02.000 region:main vertical:RL", "b", "",
            "00:00:00.000 --> 00:00:02.000 region:main size:101%", "c", "",
        ].join("\n");
        const cues = parseVTT(vtt).cues;
        for (const cue of cues) expect(cue.region?.id).toBe("main");
        expect(cues[0]!.line).toBe("auto");
        expect(cues[1]!.vertical).toBe("");
        expect(cues[2]!.size).toBe(100);
    });
});

describe("WebVTT regions — invalid or out-of-range values keep defaults (A4)", () => {
    const hugeDigits = "9".repeat(400);
    const vtt = [
        "WEBVTT", "",
        "REGION",
        "id:bad width:101% width:-5% width:abc",
        "lines:abc lines:-3 lines:" + hugeDigits,
        "regionanchor:150%,10% regionanchor:10%,200% regionanchor:no-comma regionanchor:50",
        "viewportanchor:999%,0% viewportanchor:x,y viewportanchor:0",
        "scroll:down scroll:UP",
        "",
        "REGION",
        "id:mixed width:101% width:40% lines:bad lines:4",
        "regionanchor:150%,10% regionanchor:20%,30%",
        "viewportanchor:10%,10% viewportanchor:0%,100%",
        "scroll:sideways scroll:up",
        "",
        "00:00:00.000 --> 00:00:02.000 region:bad",
        "bad region cue",
        "",
        "00:00:00.000 --> 00:00:02.000 region:mixed",
        "mixed region cue",
        "",
        "00:00:00.000 --> 00:00:02.000",
        "unrelated cue still parses",
        "",
    ].join("\n");

    it("never throws and keeps parsing subsequent blocks", () => {
        expect(() => parseVTT(vtt)).not.toThrow();
        const parser = parseVTT(vtt);
        expect(parser.regions).toHaveLength(2);
        expect(parser.cues).toHaveLength(3);
    });

    it("retains all default numeric/anchor/scroll values for a region whose settings are all invalid", () => {
        const bad = parseVTT(vtt).regions[0]!;
        // The id token itself is valid and is the only field allowed to differ from defaults.
        expect(bad.id).toBe("bad");
        expect(bad).toMatchObject({
            width: 100,
            lines: 3,
            regionAnchorX: 0,
            regionAnchorY: 100,
            viewportAnchorX: 0,
            viewportAnchorY: 100,
            scroll: "",
        });
    });

    it("applies the valid settings among invalid ones on the same region", () => {
        const mixed = parseVTT(vtt).regions[1]!;
        expect(mixed.id).toBe("mixed");
        expect(mixed.width).toBe(40);
        expect(mixed.lines).toBe(4);
        expect(mixed.regionAnchorX).toBe(20);
        expect(mixed.regionAnchorY).toBe(30);
        expect(mixed.viewportAnchorX).toBe(0);
        expect(mixed.viewportAnchorY).toBe(100);
        expect(mixed.scroll).toBe("up");
    });

    it("links cues to the hardened regions", () => {
        const parser = parseVTT(vtt);
        expect(parser.cues[0]!.region).toBe(parser.regions[0]);
        expect(parser.cues[1]!.region).toBe(parser.regions[1]);
        expect(parser.cues[2]!.region).toBeNull();
    });
});

describe("WebVTT regions — repeated parsing leaves no residual state (A6)", () => {
    it("produces identical region counts, fields and references over 50 parses", () => {
        const snapshot = (parser: VTTParser) => ({
            regions: parser.regions.map(r => ({ ...r })),
            links: parser.cues.map(c => (c.region ? c.region.id : null)),
            cueCount: parser.cues.length,
        });
        const first = snapshot(parseVTT(REGION_SHOWCASE));
        for (let i = 0; i < 50; i++) {
            const current = snapshot(parseVTT(REGION_SHOWCASE));
            expect(current).toEqual(first);
        }
        // Each parse builds fresh region objects (no shared mutable parser state).
        const a = parseVTT(REGION_SHOWCASE);
        const b = parseVTT(REGION_SHOWCASE);
        expect(a.regions[0]).not.toBe(b.regions[0]);
        expect(a.cues[0]!.region).toBe(a.regions[0]);
        expect(b.cues[0]!.region).toBe(b.regions[0]);
    });
});

function buildLargeFile(regionCount: number, cueCount: number): string {
    const lines: string[] = ["WEBVTT", ""];
    for (let r = 0; r < regionCount; r++) {
        lines.push("REGION");
        lines.push(`id:r${r} width:${20 + (r % 60)}% lines:${2 + (r % 6)}`);
        lines.push(`regionanchor:${(r % 100)},${(r % 100)} viewportanchor:${(r % 100)},${(r % 100)} scroll:${r % 2 === 0 ? "up" : ""}`);
        lines.push("");
    }
    for (let i = 0; i < cueCount; i++) {
        const regionId = `r${i % regionCount}`;
        const start = (i % 3600);
        lines.push(`${timestamp(start)} --> ${timestamp(start + 1)} region:${regionId}`);
        lines.push(`cue number ${i} with some text to make blocks realistic`);
        lines.push("");
    }
    return lines.join("\n");
}

describe("WebVTT regions — parse time scales near-linearly (A5)", () => {
    const files = {
        "1k": buildLargeFile(20, 1000),
        "10k": buildLargeFile(20, 10000),
    };
    const medianParseMs = (input: string, expectedCues: number, runs: number) => {
        const times: number[] = [];
        for (let i = 0; i < runs; i++) {
            const start = performance.now();
            const parser = parseVTT(input);
            const elapsed = performance.now() - start;
            // Touch the results so the parse cannot be elided.
            expect(parser.cues.length).toBe(expectedCues);
            times.push(elapsed);
        }
        return times.sort((a, b) => a - b)[Math.floor(times.length / 2)]!;
    };

    it("parses 1k and 10k region-cue files within the scale budget", () => {
        const median1k = medianParseMs(files["1k"], 1000, 5);
        const median10k = medianParseMs(files["10k"], 10000, 5);
        // Contract from the task: 10k takes at most 15x the 1k median and stays under 2s.
        expect(median1k).toBeGreaterThan(0);
        expect(median10k).toBeLessThan(2000);
        expect(median10k / median1k).toBeLessThan(15);
        // Sanity: every cue keeps its region link in the large file.
        const parser = parseVTT(files["10k"]);
        expect(parser.regions).toHaveLength(20);
        expect(parser.cues.every(c => c.region !== null)).toBe(true);
    });
});

describe("computeRegionLayout — spec geometry for region anchors (A1)", () => {
    it("places the default region along the bottom of the viewport", () => {
        const layout = computeRegionLayout(new VTTRegion(), 1920, 1080);
        expect(layout.width).toBeCloseTo(1920, 6);
        expect(layout.height).toBeCloseTo(3 * 0.06 * 1080, 6);
        expect(layout.left).toBeCloseTo(0, 6);
        // regionAnchorY=100 (bottom of the 3-line box) maps to viewportAnchorY=100 (bottom).
        expect(layout.top).toBeCloseTo(1080 - layout.height, 6);
    });

    it("maps the region anchor exactly onto the viewport anchor", () => {
        const region = new VTTRegion();
        Object.assign(region, {
            width: 32, lines: 5,
            regionAnchorX: 41, regionAnchorY: 20,
            viewportAnchorX: 31, viewportAnchorY: 84, scroll: "up",
        });
        const width = 1280;
        const height = 720;
        const layout = computeRegionLayout(region, width, height);
        const mappedAnchorX = layout.left + (region.regionAnchorX / 100) * layout.width;
        const mappedAnchorY = layout.top + (region.regionAnchorY / 100) * layout.height;
        expect(mappedAnchorX).toBeCloseTo((region.viewportAnchorX / 100) * width, 6);
        expect(mappedAnchorY).toBeCloseTo((region.viewportAnchorY / 100) * height, 6);
        // Explicit pixel checks for the showcase region.
        expect(layout.width).toBeCloseTo(0.32 * 1280, 6);
        expect(layout.height).toBeCloseTo(5 * 0.06 * 720, 6);
        expect(layout.left).toBeCloseTo((31 - (41 * 32) / 100) / 100 * 1280, 6);
        expect(layout.top).toBeCloseTo((84 - (20 * 5 * 6) / 100) / 100 * 720, 6);
    });

    it("falls back to defaults and never emits NaN for bad viewport sizes", () => {
        const layout = computeRegionLayout(new VTTRegion(), Number.NaN, 0);
        expect(Number.isFinite(layout.width)).toBe(true);
        expect(Number.isFinite(layout.height)).toBe(true);
        expect(Number.isFinite(layout.left)).toBe(true);
        expect(Number.isFinite(layout.top)).toBe(true);
    });
});
