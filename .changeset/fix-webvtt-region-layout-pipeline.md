---
"@react-av/vtt-core": patch
---

Make WebVTT regions work end to end: region id, width, line count, region/viewport anchors and scroll direction are parsed and applied with the spec geometry; cues referencing one region share a single layout box instead of duplicating it; cues with explicit line position, vertical writing direction or non-full width detach from their region and position independently (regardless of setting order); region id lookup is O(1) so large region/cue files parse near-linearly, repeated parses leave no state, and invalid or out-of-range region values are ignored while keeping defaults.
