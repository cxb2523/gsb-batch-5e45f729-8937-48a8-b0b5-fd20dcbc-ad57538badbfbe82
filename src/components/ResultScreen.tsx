import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import {
  finalTimeAtom,
  screenAtom,
  levelIndexDataAtom,
  currentLevelIndexAtom,
  selectedLevelInfoAtom,
  levelDataAtom,
} from '../atoms/gameAtoms';
import { useEffect, useCallback, useRef } from 'react';
import { audioManager } from '../lib/audio';
import { inputEngine } from '../lib/inputEngine';
import { INDEX_BY_CODE } from '../lib/keyboard';
import { useFullscreen } from '../hooks/useFullscreen';
import { useScreenOrientation } from '../hooks/useScreenOrientation';

function ResultScreen() {
  const { enterFullscreen } = useFullscreen();
  const { lockOrientation, unlockOrientation } = useScreenOrientation();
  const finalTime = useAtomValue(finalTimeAtom);
  const levelData = useAtomValue(levelDataAtom);
  const levelIndex = useAtomValue(levelIndexDataAtom);
  const [currentLevelIdx, setCurrentLevelIndex] = useAtom(currentLevelIndexAtom);
  const setScreen = useSetAtom(screenAtom);
  const setSelectedLevelInfo = useSetAtom(selectedLevelInfoAtom);

  // Ensure no sound survives the transition into the result screen.
  useEffect(() => {
    audioManager.releaseAll();
  }, []);

  const hasNextLevel = !!levelIndex && currentLevelIdx + 1 < levelIndex.length;
  const advancingRef = useRef(false);

  const handleNextLevel = useCallback(async () => {
    if (!hasNextLevel || !levelIndex || advancingRef.current) return;
    advancingRef.current = true;
    const nextLevelIndex = currentLevelIdx + 1;
    const nextLevelInfo = levelIndex[nextLevelIndex];

    // Any finger still resting on the screen is dropped before the new level
    // starts, so its press cannot leak into the next session.
    inputEngine.hardReset();
    audioManager.releaseAll();

    await enterFullscreen();
    await lockOrientation('landscape');

    setSelectedLevelInfo(nextLevelInfo);
    setCurrentLevelIndex(nextLevelIndex);
    setScreen('game');
  }, [hasNextLevel, levelIndex, currentLevelIdx, setSelectedLevelInfo, setCurrentLevelIndex, setScreen, enterFullscreen, lockOrientation]);

  // "Any key to continue" — ignores auto-repeat so a key that was held down
  // while the level finished cannot immediately skip the result screen. Only
  // the nine gameplay keys act, so the result screen has no moves it cannot undo.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (INDEX_BY_CODE[e.code] === undefined) return;
      e.preventDefault();
      handleNextLevel();
    };
    if (hasNextLevel) {
      window.addEventListener('keydown', handleKeyDown);
    }
    return () => {
      if (hasNextLevel) {
        window.removeEventListener('keydown', handleKeyDown);
      }
    };
  }, [hasNextLevel, handleNextLevel]);

  if (!levelData) {
    return (
      <div className="text-center">
        <p>Error: No level data found.</p>
        <button onClick={() => setScreen('levelSelect')}>Back to Menu</button>
      </div>
    );
  }

  const finalTimeInSeconds = finalTime / 1000;
  const levelId = levelIndex?.[currentLevelIdx]?.id;
  const ranks = levelData.ranks;
  let rank = 'C';
  let rankColor = 'text-slate-500';

  if (finalTimeInSeconds <= ranks[0]) {
    rank = 'S';
    rankColor = 'text-yellow-400';
  } else if (finalTimeInSeconds <= ranks[1]) {
    rank = 'A';
    rankColor = 'text-slate-400';
  } else if (finalTimeInSeconds <= ranks[2]) {
    rank = 'B';
    rankColor = 'text-amber-700';
  }

  const handleBackToMenu = () => {
    inputEngine.releaseAll();
    audioManager.releaseAll();
    unlockOrientation();
    setSelectedLevelInfo(null);
    setScreen('levelSelect');
  };

  return (
    <section className="w-[90%] max-w-3xl p-5 rounded-2xl bg-black/10 backdrop-blur-lg border border-white/20 text-center">
      <h2 className="text-3xl font-black mb-6">Level {levelId} Complete!</h2>
      <div className={`text-9xl font-black leading-none mb-2.5 ${rankColor}`}>{rank}</div>
      <div className="text-2xl font-bold mb-8">Your Time: {finalTimeInSeconds.toFixed(2)}s</div>

      <div className="flex justify-center gap-4">
        {hasNextLevel && (
          <button onClick={handleNextLevel} className="bg-white text-emerald-600 text-lg font-bold py-3 px-5 rounded-xl cursor-pointer transition-transform hover:scale-105">
            Next Level (Any Key)
          </button>
        )}
        <button onClick={handleBackToMenu} className="bg-white text-emerald-600 text-lg font-bold py-3 px-5 rounded-xl cursor-pointer transition-transform hover:scale-105">
          Back to Menu
        </button>
      </div>
    </section>
  );
}

export default ResultScreen;
