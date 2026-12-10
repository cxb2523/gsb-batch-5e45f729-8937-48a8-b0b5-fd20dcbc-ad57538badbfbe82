import { useCallback, useEffect, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { playerStateAtom } from '../atoms/gameAtoms';
import { inputEngine } from '../lib/inputEngine';

/**
 * Full-screen touch surface.
 *
 * It reports raw press/move/release transitions to the shared input engine and
 * renders highlight from the same `playerStateAtom` the judgment uses, so a
 * finger can never be shown as pressed on one key while a different key is
 * actually being judged.
 */
function TouchOverlay() {
  const playerState = useAtomValue(playerStateAtom);
  const zoneRefs = useRef<(HTMLDivElement | null)[]>([]);
  const overlayRef = useRef<HTMLDivElement>(null);
  const touchToZoneMap = useRef<Map<number, number>>(new Map());

  const getZoneIndexFromCoordinates = useCallback((x: number, y: number) => {
    for (let i = 0; i < zoneRefs.current.length; i++) {
      const node = zoneRefs.current[i];
      if (!node) continue;
      const rect = node.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        return i;
      }
    }
    return -1;
  }, []);

  const releaseTouch = useCallback((identifier: number) => {
    if (!touchToZoneMap.current.has(identifier)) return;
    touchToZoneMap.current.delete(identifier);
    inputEngine.release(`touch:${identifier}`);
  }, []);

  useEffect(() => {
    const overlayNode = overlayRef.current;
    if (!overlayNode) return;
    const touchMap = touchToZoneMap.current;

    const handleTouchStart = (e: TouchEvent) => {
      e.preventDefault();
      // Only new touches in this event; a finger already down keeps its zone.
      for (const touch of Array.from(e.touches)) {
        if (touchMap.has(touch.identifier)) continue;
        const zoneIndex = getZoneIndexFromCoordinates(touch.clientX, touch.clientY);
        if (zoneIndex === -1) continue;
        touchMap.set(touch.identifier, zoneIndex);
        inputEngine.press(`touch:${touch.identifier}`, zoneIndex);
      }
    };

    const handleTouchMove = (e: TouchEvent) => {
      e.preventDefault();
      for (const touch of Array.from(e.touches)) {
        const oldZoneIndex = touchMap.get(touch.identifier);
        const newZoneIndex = getZoneIndexFromCoordinates(touch.clientX, touch.clientY);

        if (oldZoneIndex === undefined) {
          // Finger entered the surface from outside a zone and is over one now.
          if (newZoneIndex !== -1) {
            touchMap.set(touch.identifier, newZoneIndex);
            inputEngine.press(`touch:${touch.identifier}`, newZoneIndex);
          }
          continue;
        }

        if (oldZoneIndex === newZoneIndex) continue;

        if (newZoneIndex === -1) {
          // Slid out of every valid zone: treat as a release, not a stale press.
          releaseTouch(touch.identifier);
        } else {
          touchMap.set(touch.identifier, newZoneIndex);
          // Releases the old key and presses the new one atomically.
          inputEngine.move(`touch:${touch.identifier}`, newZoneIndex);
        }
      }
    };

    const handleTouchEndOrCancel = (e: TouchEvent) => {
      e.preventDefault();
      for (const touch of Array.from(e.changedTouches)) {
        releaseTouch(touch.identifier);
      }
    };

    overlayNode.addEventListener('touchstart', handleTouchStart, { passive: false });
    overlayNode.addEventListener('touchmove', handleTouchMove, { passive: false });
    overlayNode.addEventListener('touchend', handleTouchEndOrCancel, { passive: false });
    overlayNode.addEventListener('touchcancel', handleTouchEndOrCancel, { passive: false });

    return () => {
      overlayNode.removeEventListener('touchstart', handleTouchStart);
      overlayNode.removeEventListener('touchmove', handleTouchMove);
      overlayNode.removeEventListener('touchend', handleTouchEndOrCancel);
      overlayNode.removeEventListener('touchcancel', handleTouchEndOrCancel);
      // Leaving the game screen must not leave any finger "held" inside the engine.
      touchMap.clear();
      inputEngine.releaseAll('touch:');
    };
  }, [getZoneIndexFromCoordinates, releaseTouch]);

  return (
    <div
      ref={overlayRef}
      className="absolute inset-0 z-10 flex flex-col"
      style={{ touchAction: 'none' }}
    >
      <div className="grow flex">
        {Array.from({ length: 8 }).map((_, i) => (
          <div
            key={i}
            ref={(el) => { zoneRefs.current[i] = el; }}
            className={`flex-1 h-full border-r border-white/10 ${
              playerState[i] === 1 ? 'bg-white/30' : 'bg-transparent'
            } transition-colors duration-200`}
          />
        ))}
      </div>
      <div
        ref={(el) => { zoneRefs.current[8] = el; }}
        className={`h-1/5 border-t border-white/10 ${
          playerState[8] === 1 ? 'bg-white/30' : 'bg-transparent'
        } transition-colors duration-200`}
      />
    </div>
  );
}

export default TouchOverlay;
