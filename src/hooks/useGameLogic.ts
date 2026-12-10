import { useEffect, useCallback, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  screenAtom,
  selectedLevelInfoAtom,
  levelDataAtom,
  levelErrorAtom,
  playerStateAtom,
  currentStepAtom,
  startTimeAtom,
  finalTimeAtom,
  type Level,
  type Screen,
} from '../atoms/gameAtoms';
import { audioManager } from '../lib/audio';
import { inputEngine, type PressTransition } from '../lib/inputEngine';
import { INDEX_BY_CODE, NOTE_BY_INDEX, ZERO_STATE } from '../lib/keyboard';
import { getCachedLevel, loadLevel } from '../lib/levelData';

/**
 * Owns the whole play session:
 *  - one subscription to the unified input engine (keyboard + touch),
 *  - one judgment loop, one timer, one audio path,
 *  - level loading, restart and teardown with no leftover pressed state or sound.
 */
export function useGameLogic() {
  const screen = useAtomValue(screenAtom);
  const selectedLevelInfo = useAtomValue(selectedLevelInfoAtom);
  const levelData = useAtomValue(levelDataAtom);
  const setLevelData = useSetAtom(levelDataAtom);
  const setLevelError = useSetAtom(levelErrorAtom);
  const setScreen = useSetAtom(screenAtom);
  const setPlayerState = useSetAtom(playerStateAtom);
  const setCurrentStep = useSetAtom(currentStepAtom);
  const setStartTime = useSetAtom(startTimeAtom);
  const setFinalTime = useSetAtom(finalTimeAtom);

  // All judgment-critical state lives in refs so a rapid burst of input is
  // judged against the step/time that is current *right now*, not the last render.
  const stepRef = useRef(0);
  const startRef = useRef(0);
  const levelRef = useRef<Level | null>(null);
  const levelDataRef = useRef<Level | null>(null);
  const activeRef = useRef(false);
  const completedRef = useRef(false);
  const screenRef = useRef<Screen>(screen);
  const prevScreenRef = useRef<Screen>(screen);
  const hiddenAtRef = useRef(0);
  const loadedFileRef = useRef<string | null>(null);
  const loadingFileRef = useRef<string | null>(null);
  const loadTokenRef = useRef(0);

  const isSessionLive = useCallback(
    () => screenRef.current === 'game' && levelRef.current !== null && !completedRef.current,
    [],
  );

  const resetSession = useCallback(() => {
    // Drop every held source (and any queued transition) before the new session
    // starts; the synthetic releases must not fire judgment or sound (a rest
    // step would otherwise "pass" on the reset itself).
    inputEngine.hardReset();
    audioManager.releaseAll();

    completedRef.current = false;
    stepRef.current = 0;
    startRef.current = 0;
    setCurrentStep(0);
    setStartTime(0);
    setFinalTime(0);
    setPlayerState(ZERO_STATE());
    activeRef.current = isSessionLive();
  }, [isSessionLive, setCurrentStep, setStartTime, setFinalTime, setPlayerState]);

  const clearInputs = useCallback(() => {
    inputEngine.hardReset();
    audioManager.releaseAll();
    setPlayerState(ZERO_STATE());
    activeRef.current = false;
  }, [setPlayerState]);

  const completeLevel = useCallback(() => {
    if (completedRef.current) return;
    completedRef.current = true;
    activeRef.current = false;

    const start = startRef.current;
    setFinalTime(start > 0 ? Date.now() - start : 0);

    clearInputs();
    startRef.current = 0;
    setStartTime(0);
    setScreen('result');
  }, [setFinalTime, setStartTime, setScreen, clearInputs]);

  const judge = useCallback((state: number[]) => {
    const level = levelRef.current;
    if (!level) return;
    const step = stepRef.current;
    const target = level.patterns[step];
    if (!target) return;
    if (!state.every((value, index) => value === target[index])) return;

    if (step < level.patterns.length - 1) {
      stepRef.current = step + 1;
      setCurrentStep(step + 1);
    } else {
      completeLevel();
    }
  }, [setCurrentStep, completeLevel]);

  const handleTransitions = useCallback((transitions: PressTransition[]) => {
    const currentScreen = screenRef.current;
    // Sound follows the visible context: played on the menu and in a live game,
    // muted on the result screen and while a level is still loading.
    const soundAllowed =
      currentScreen === 'levelSelect' ||
      (currentScreen === 'game' && activeRef.current);
    if (!soundAllowed) return;

    for (const transition of transitions) {
      if (transition.pressed) {
        audioManager.playNote(NOTE_BY_INDEX[transition.index]);
      } else {
        audioManager.releaseNote(NOTE_BY_INDEX[transition.index]);
      }
    }

    if (!activeRef.current || currentScreen !== 'game') return;

    if (startRef.current === 0 && transitions.some((transition) => transition.pressed)) {
      startRef.current = Date.now();
      setStartTime(startRef.current);
    }

    const state = inputEngine.snapshot();
    setPlayerState(state);
    judge(state);
  }, [judge, setPlayerState, setStartTime]);

  // ---- Level loading ------------------------------------------------------------------
  useEffect(() => {
    if (screen !== 'game' || !selectedLevelInfo) return;
    const file = selectedLevelInfo.file;
    if (loadedFileRef.current === file && levelDataRef.current) return;
    if (loadingFileRef.current === file) return;

    const token = ++loadTokenRef.current;
    loadingFileRef.current = file;
    setLevelError(null);


    const cached = getCachedLevel(file);
    if (cached) {
      loadingFileRef.current = null;
      loadedFileRef.current = file;
      levelRef.current = cached;
      levelDataRef.current = cached;
      setLevelData(cached);
      activeRef.current = screen === 'game' && !completedRef.current;
      return;
    }

    // Blank out the previous level before the new data arrives so input can
    // never be judged against a level the player is not looking at.
    levelRef.current = null;
    levelDataRef.current = null;
    setLevelData(null);
    resetSession();

    loadLevel(file)
      .then((level) => {
        if (token !== loadTokenRef.current) return;
        loadingFileRef.current = null;
        loadedFileRef.current = file;
        levelRef.current = level;
        levelDataRef.current = level;
        setLevelData(level);
        // Enable judgment right away; a press landing before React commits the
        // new level should still count instead of being silently swallowed.
        activeRef.current = screenRef.current === 'game' && !completedRef.current;
      })
      .catch((error: unknown) => {
        if (token !== loadTokenRef.current) return;
        loadingFileRef.current = null;
        setLevelError(error instanceof Error ? error.message : 'Failed to load level');
      });
  }, [screen, selectedLevelInfo, resetSession, setLevelData, setLevelError]);

  // Keep refs in sync with the committed atoms.
  useEffect(() => {
    levelDataRef.current = levelData;
    if (screenRef.current === 'game') {
      activeRef.current = levelData !== null && !completedRef.current;
    }
  }, [levelData]);

  // ---- Session lifecycle --------------------------------------------------------------
  useEffect(() => {
    screenRef.current = screen;
    if (screen === 'game') {
      if (prevScreenRef.current !== 'game') {
        resetSession();
      }
      activeRef.current = isSessionLive();
    } else {
      if (prevScreenRef.current === 'game') {
        clearInputs();
      }
      activeRef.current = false;
    }
    prevScreenRef.current = screen;
  }, [screen, resetSession, clearInputs, isSessionLive]);

  // ---- Unified input subscription -----------------------------------------------------
  useEffect(() => {
    return inputEngine.connect(handleTransitions);
  }, [handleTransitions]);

  // ---- Keyboard path ------------------------------------------------------------------
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const index = INDEX_BY_CODE[event.code];
      if (index === undefined) return;
      event.preventDefault();
      if (event.repeat) return;
      inputEngine.press(`key:${event.code}`, index);
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (INDEX_BY_CODE[event.code] === undefined) return;
      event.preventDefault();
      inputEngine.release(`key:${event.code}`);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      inputEngine.releaseAll('key:');
    };
  }, []);

  // ---- Interruptions: window blur, page hidden, page unload --------------------------
  useEffect(() => {
    const handleBlur = (event: FocusEvent) => {
      // A blur caused by clicking one of our own buttons keeps focus inside the
      // page, so the player's held input is still real. Only a genuine loss of
      // focus (switching apps, alt-tab) should clear the pressed state.
      if (event.relatedTarget) {
        activeRef.current = isSessionLive();
        return;
      }
      clearInputs();
      activeRef.current = isSessionLive();
    };

    const handleVisibility = () => {
      if (document.hidden) {
        hiddenAtRef.current = Date.now();
        clearInputs();
      } else {
        if (hiddenAtRef.current !== 0) {
          const away = Date.now() - hiddenAtRef.current;
          hiddenAtRef.current = 0;
          // Resume the clock without counting the time spent backgrounded.
          if (startRef.current > 0 && screenRef.current === 'game' && !completedRef.current) {
            startRef.current += away;
            setStartTime(startRef.current);
          }
        }
        activeRef.current = isSessionLive();
      }
    };

    const handlePageHide = () => {
      inputEngine.hardReset();
      audioManager.releaseAll();
      setPlayerState(ZERO_STATE());
      activeRef.current = false;
    };

    window.addEventListener('blur', handleBlur);
    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [clearInputs, isSessionLive, setPlayerState, setStartTime]);

  return { resetGameState: resetSession };
}
