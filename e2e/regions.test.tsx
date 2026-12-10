import { expect, test } from "vitest";
import { render } from "vitest-browser-react";
import * as Media from "@react-av/core";
import { InterfaceOverlay, Track } from "@react-av/vtt";
import VTT from "@react-av/vtt-core";
import clip from "./fixtures/clip.webm";
import regionsVttUrl from "./fixtures/regions.vtt?url";

// The harness video is laid out at a fixed size so region geometry assertions are stable.
const VIEW_W = 960;
const VIEW_H = 540;

async function renderRegionPlayer() {
    const screen = await render(
        <Media.Root>
            <Media.Container style={{ width: VIEW_W, height: VIEW_H }}>
                <Media.Video
                    src={clip}
                    preload="auto"
                    style={{ width: VIEW_W, height: VIEW_H, display: "block" }}
                />
                <InterfaceOverlay
                    data-testid="region-overlay"
                    style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}
                />
            </Media.Container>
            <Track kind="subtitles" src={regionsVttUrl} id="region-test-track" default />
        </Media.Root>,
    );
    const video = screen.container.querySelector("video")!;
    return { screen, video };
}

function getSlot(): HTMLSlotElement {
    const host = document.querySelector("vtt-texttrackcontainer") as HTMLElement | null;
    const slot = host?.shadowRoot?.querySelector("slot") as HTMLSlotElement | null;
    if (!slot) throw new Error("vtt-texttrackcontainer shadow slot not found");
    return slot;
}

function regionBox(id: string): HTMLElement | null {
    return getSlot().querySelector(`vtt-region[region-id="${id}"]`) as HTMLElement | null;
}

function cueRootsIn(region: HTMLElement): HTMLElement[] {
    return Array.from(region.querySelectorAll("vtt-cue-root")) as HTMLElement[];
}

test("WebVTT regions drive shared layout geometry and keep explicit cues independent", async () => {
    const { video } = await renderRegionPlayer();

    // The Track fetches and parses the VTT asynchronously. Wait until all seven cues and
    // three regions are registered on the media context.
    await expect
        .poll(() => VTT.getContext(video)?.tracks[0]?.cues?.length ?? 0, { timeout: 15000, interval: 100 })
        .toBe(7);

    // The vitest browser iframe throttles requestAnimationFrame and the time-march loop's
    // same-timestamp guard would skip the first evaluation after the async track load at
    // currentTime 0. Pump the state machine once (the same step the rAF loop runs in a real
    // visible player) so active cues are activated and the display rules run.
    const context = VTT.getContext(video)!;
    context.lastTimestamp = undefined;
    VTT.timeMarchesOn();
    await new Promise(resolve => setTimeout(resolve, 100));

    // --- A1: region geometry matches the declared width / lines / anchors / scroll. ---
    await expect.poll(() => regionBox("bottom") !== null, { timeout: 5000, interval: 50 }).toBe(true);
    await expect
        .poll(() => regionBox("bottom") ? cueRootsIn(regionBox("bottom")!).length : 0, { timeout: 5000, interval: 50 })
        .toBeGreaterThanOrEqual(2);

    const videoRect = video.getBoundingClientRect();

    const bottom = regionBox("bottom")!;
    const bottomRect = bottom.getBoundingClientRect();
    // width:50% of 960 = 480
    expect(bottomRect.width).toBeCloseTo(VIEW_W * 0.5, 1);
    // regionAnchor(50%,100) -> viewportAnchor(50%,100), lines:4
    // left = (50 - 50*50/100)/100*960 = 240 ; top = (100 - 100*4*6/100)/100*540 = 410.4
    expect(bottomRect.left - videoRect.left).toBeCloseTo(240, 1);
    expect(bottomRect.top - videoRect.top).toBeCloseTo(410.4, 1);
    expect(parseFloat(getComputedStyle(bottom).maxHeight)).toBeCloseTo(4 * 0.06 * VIEW_H, 1);
    expect(bottom.getAttribute("scroll")).toBe("up");
    expect(bottom.dataset.vttScroll).toBe("up");

    const topLeft = regionBox("topleft")!;
    const tlRect = topLeft.getBoundingClientRect();
    expect(tlRect.width).toBeCloseTo(VIEW_W * 0.4, 1); // width:40%
    expect(tlRect.left - videoRect.left).toBeCloseTo(0, 1); // anchors (0,0)/(0,0)
    expect(tlRect.top - videoRect.top).toBeCloseTo(0, 1);
    expect(topLeft.getAttribute("scroll")).toBe("");
    expect(cueRootsIn(topLeft).map(c => c.textContent)).toEqual(["TOP LEFT REGION"]);

    const bottomRight = regionBox("bottomright")!;
    const brRect = bottomRight.getBoundingClientRect();
    expect(brRect.width).toBeCloseTo(VIEW_W * 0.25, 1); // width:25%
    // regionAnchor(100%,100) -> viewportAnchor(100%,100), lines:2
    expect(brRect.left - videoRect.left).toBeCloseTo(720, 1); // (100 - 100*25/100)/100*960
    expect(brRect.top - videoRect.top).toBeCloseTo(475.2, 1); // (100 - 100*2*6/100)/100*540
    expect(cueRootsIn(bottomRight).map(c => c.textContent)).toEqual(["BOTTOM RIGHT REGION"]);

    // Every region box stays inside the video viewport.
    for (const rect of [bottomRect, tlRect, brRect]) {
        expect(rect.left).toBeGreaterThanOrEqual(videoRect.left - 1);
        expect(rect.top).toBeGreaterThanOrEqual(videoRect.top - 1);
        expect(rect.right).toBeLessThanOrEqual(videoRect.right + 2);
        expect(rect.bottom).toBeLessThanOrEqual(videoRect.bottom + 2);
    }

    // --- A3: one shared layout container per region object despite multiple cues. ---
    const slot = getSlot();
    expect(slot.querySelectorAll('vtt-region[region-id="bottom"]').length).toBe(1);
    const bottomCues = cueRootsIn(bottom);
    expect(bottomCues).toHaveLength(2);
    expect(bottomCues.map(c => c.textContent).sort()).toEqual(["BOTTOM REGION CUE A", "BOTTOM REGION CUE B"]);
    for (const cue of bottomCues) {
        const cueRect = cue.getBoundingClientRect();
        // The stacked cues remain inside their shared region box horizontally.
        expect(cueRect.left).toBeGreaterThanOrEqual(bottomRect.left - 2);
        expect(cueRect.right).toBeLessThanOrEqual(bottomRect.right + 2);
    }

    // --- A2: explicit line / vertical / non-full-width cues render outside any region. ---
    const directRoots = Array.from(slot.children).filter(
        el => el.tagName === "VTT-CUE-ROOT",
    ) as HTMLElement[];
    // Three detached cues are direct children of the container slot.
    expect(directRoots.length).toBe(3);

    const findRootByText = (needle: string): HTMLElement => {
        const root = directRoots.find(el => el.textContent?.includes(needle));
        if (!root) throw new Error(`detached cue root containing "${needle}" not found`);
        return root;
    };

    const lineCue = findRootByText("DETACHED LINE CUE");
    expect(lineCue.closest("vtt-region")).toBeNull();
    const lineRect = lineCue.getBoundingClientRect();
    // line:80% with start alignment positions the box top at 80% of the viewport height.
    expect(lineRect.top - videoRect.top).toBeCloseTo(0.8 * VIEW_H, 4);

    const verticalCue = findRootByText("VERTICAL DETACHED");
    expect(verticalCue.closest("vtt-region")).toBeNull();
    expect(getComputedStyle(verticalCue).writingMode).not.toBe("horizontal-tb");

    const sizeCue = findRootByText("DETACHED SIZE CUE");
    expect(sizeCue.closest("vtt-region")).toBeNull();
    expect(sizeCue.getBoundingClientRect().width).toBeCloseTo(VIEW_W * 0.4, 1);

    // The vtt-core GlobalState starts a page-lifetime requestAnimationFrame time loop.
    // Stop it from scheduling further ticks while the Vitest browser iframe is torn down,
    // so post-test teardown cannot produce unrelated renderer errors.
    window.requestAnimationFrame = (() => 0) as typeof window.requestAnimationFrame;
}, 60000);
