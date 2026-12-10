export type ScrollSetting = "" | "up";

export default interface VTTRegion {
    id: string;
    width: number;
    lines: number;
    regionAnchorX: number;
    regionAnchorY: number;
    viewportAnchorX: number;
    viewportAnchorY: number;
    scroll: ScrollSetting;
}

export default class VTTRegion implements VTTRegion {
    id: string = "";
    width: number = 100;
    lines: number = 3;
    regionAnchorX: number = 0;
    regionAnchorY: number = 100;
    viewportAnchorX: number = 0;
    viewportAnchorY: number = 100;
    scroll: ScrollSetting = "";
}

/**
 * Per the WebVTT rendering rules, one line of a region is 6vh of the video
 * rendering area. The region box height is `lines` line heights.
 */
export const REGION_LINE_HEIGHT_RATIO = 0.06;

export interface RegionLayout {
    /** Region box width in CSS pixels. */
    width: number;
    /** Region box maximum height in CSS pixels (lines * 6vh). */
    height: number;
    /** Left offset of the region box from the video viewport's left edge in px. */
    left: number;
    /** Top offset of the region box from the video viewport's top edge in px. */
    top: number;
}

/**
 * Compute the CSS box geometry of a WebVTT region from its parsed declaration.
 *
 * The anchor invariants are:
 * - the region anchor point (`regionAnchorX/Y`, a percentage of the region
 *   box) maps to the viewport anchor point (`viewportAnchorX/Y`, a percentage
 *   of the video rendering area);
 * - `left = viewportAnchorX - regionAnchorX * regionWidth / 100` (in vw
 *   percentage points), converted to pixels;
 * - `top  = viewportAnchorY - regionAnchorY * lines * 6 / 100` (in vh
 *   percentage points), converted to pixels.
 *
 * Keeping the math pure makes it testable without a DOM and guarantees the
 * renderer positions every cue sharing the region against one shared layout.
 */
export function computeRegionLayout(
    region: Pick<VTTRegion, "width" | "lines" | "regionAnchorX" | "regionAnchorY" | "viewportAnchorX" | "viewportAnchorY">,
    viewportWidth: number,
    viewportHeight: number,
): RegionLayout {
    const safeWidth = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 0;
    const safeHeight = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0;

    const regionWidthPercent = Number.isFinite(region.width) ? region.width : 100;
    const lineCount = Number.isFinite(region.lines) && region.lines >= 0 ? region.lines : 3;
    const regionAnchorX = Number.isFinite(region.regionAnchorX) ? region.regionAnchorX : 0;
    const regionAnchorY = Number.isFinite(region.regionAnchorY) ? region.regionAnchorY : 100;
    const viewportAnchorX = Number.isFinite(region.viewportAnchorX) ? region.viewportAnchorX : 0;
    const viewportAnchorY = Number.isFinite(region.viewportAnchorY) ? region.viewportAnchorY : 100;

    const width = (regionWidthPercent / 100) * safeWidth;
    const height = lineCount * REGION_LINE_HEIGHT_RATIO * safeHeight;

    // Offsets expressed as percentage points of the viewport dimension.
    // One region line is 6vh (= 6 percentage points of viewport height), so the
    // region-anchor offset in vh points is regionAnchorY * lineCount * 6 / 100.
    const leftPercentPoints = viewportAnchorX - (regionAnchorX * regionWidthPercent) / 100;
    const topPercentPoints = viewportAnchorY - (regionAnchorY * lineCount * (REGION_LINE_HEIGHT_RATIO * 100)) / 100;

    const left = (leftPercentPoints / 100) * safeWidth;
    const top = (topPercentPoints / 100) * safeHeight;

    return { width, height, left, top };
}
