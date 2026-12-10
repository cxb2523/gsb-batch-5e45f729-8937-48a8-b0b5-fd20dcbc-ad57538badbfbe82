// What `:hover` and `:active` answer (Selectors 4, 9.2): the element a pointer designates and the element it is
// activating, each with its ancestors. index.js sends every pointer event to the element under the pointer -- a canvas the
// screen composites there, else <body> -- and keeps here what Chromium keeps:
//
//   mouse  hovered: the element under it, from before its first event there is dispatched (pointerover already sees
//          it). Active: the element a press began on, from before its pointerdown until before the pointerup that
//          releases the last button -- a drag moves the hover, not the active element.
//   touch  nothing while a finger is down. A tap -- a touch not cancelled at its touchstart that lifts where it went
//          down -- leaves its element hovered until a tap or the mouse lands elsewhere, which is the hover a touch-screen
//          Chromium gives. Chromium makes a tap's element active only while it dispatches the tap's compatibility mouse
//          events, which a host that reports touches alone does not have here, so a touch never makes one active.
//
// An element is designated with its ancestors as its events bubble through them (index.js): the screen, when the page
// never attached it, through <body> and <html>.

let hovered = null;
let active = null;

const through = (target) => {
  const screen = globalThis.canvas;
  const document = globalThis.document;
  return target === screen && !target.parentNode && document ? document.body : target.parentNode;
};

function designates(target, element) {
  if (!target || !element) return false;
  if (target === element) return true;
  for (let node = through(target); node; node = node.parentNode) if (node === element) return true;
  return false;
}

/// Whether `element` matches `:hover`.
export const isHovered = (element) => designates(hovered, element);
/// Whether `element` matches `:active`.
export const isActivated = (element) => designates(active, element);

export function setHovered(target) { hovered = target || null; }
export function setActivated(target) { active = target || null; }
export const activated = () => active;
