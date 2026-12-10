import '@/views/css/discover.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type ReelPayload } from '../../../discover/model.js';
import { useAutoHeight } from '../../hooks.js';
import { ICON } from '../cover.js';
import { Icon } from '../Icon.js';
import { PreviewPlayerLazy } from './PreviewPlayerLazy.js';
import { ReelController } from './reelController.js';
import { CoverImage, Credits, FilmMeta, ModelContext, Topbar, WatchButton } from './shared.js';

/** Stable identity for the pre-payload render so effect deps do not churn. */
const EMPTY_FILMS: ReelPayload['films'] = [];

/**
 * The Trailer Reel: previews played back to back, built for the side panel
 * next to a conversation (ChatGPT's thread entry point), where it keeps
 * running while the user chats. Each preview ends on a hand-off to the full
 * film; after a short beat the reel moves to the next one, and it stops after
 * the last.
 *
 * Ownership model: the {@link ReelController} is the single source of truth for
 * the active index, the queue ids, the failure streak and the advance timer.
 * Every switch bumps a generation token and cancels the pending beat, and
 * player callbacks are accepted only for the film id at the controller's
 * current index, so a late event or timer from a superseded preview can never
 * repaint the old film or advance to the wrong next one. The player itself is
 * keyed by film id and fully torn down on switch, so at most one player
 * instance is alive.
 */
export function TrailerReel({ payload, licenseKey }: { payload?: ReelPayload; licenseKey: string }) {
  const rootRef = useRef<HTMLDivElement>(null);
  useAutoHeight(rootRef);
  const [index, setIndex] = useState(0);
  const [autoAdvance, setAutoAdvance] = useState(true);

  const films = payload?.films ?? EMPTY_FILMS;
  const film = films[index];

  // One controller per panel mount. It keeps the synchronous authoritative
  // index (so a burst of clicks in one task cannot read a stale render index)
  // and pushes changes into React through the stable setState listeners.
  const [controller] = useState(
    () =>
      new ReelController({
        filmIds: films.map(f => f.id),
        onIndexChange: setIndex,
        onAutoAdvanceChange: setAutoAdvance,
      }),
  );

  // The payload normally arrives with the mount props; if it ever changes,
  // re-sync the queue identity/length before the next user event.
  useEffect(() => {
    controller.setQueue(films.map(f => f.id));
  }, [controller, films]);

  // Release the advance timer (and invalidate its generation) on unmount.
  useEffect(() => () => controller.dispose(), [controller]);

  const selectFilm = useCallback((target: number) => controller.select(target), [controller]);
  const nextFilm = useCallback(() => controller.next(), [controller]);
  const toggleAuto = useCallback((enabled: boolean) => controller.setAutoAdvance(enabled), [controller]);

  // Stable player callbacks: the controller itself scopes each reported film id
  // to its current index, so a callback from a superseded player is ignored.
  const handleEnded = useCallback((filmId: string) => controller.handleEnded(filmId), [controller]);
  const handleError = useCallback((filmId: string) => controller.handleError(filmId), [controller]);
  const handleReplay = useCallback((filmId: string) => controller.handleReplay(filmId), [controller]);

  if (!payload || !film) {
    return (
      <div ref={rootRef} className="bitflix-root reel-root">
        <div className="empty">Loading the Trailer Reel…</div>
      </div>
    );
  }

  const provider = payload.brand.watchProvider;

  return (
    <div ref={rootRef} className="bitflix-root reel-root">
      <Topbar
        brand={payload.brand}
        label="Trailer Reel"
        right={
          <span className="reel-count" aria-live="polite">
            {index + 1} / {films.length}
          </span>
        }
      />

      <div className="player-shell">
        <PreviewPlayerLazy
          key={film.id}
          film={film}
          licenseKey={licenseKey}
          onEnded={handleEnded}
          onError={handleError}
          onReplay={handleReplay}
          handoff={<WatchButton film={film} provider={provider} />}
        />
      </div>

      <div className="film-bar reel-bar">
        <div className="titleblock">
          <h2>{film.title}</h2>
          <FilmMeta film={film} showPreviewBadge={false} />
          <p className="syn">{film.logline}</p>
        </div>
        <div className="controls">
          <WatchButton film={film} provider={provider} />
          {films.length > 1 ? (
            <button className="iconbtn" onClick={nextFilm}>
              <Icon html={ICON.next} />
              Next preview
            </button>
          ) : null}
        </div>
      </div>

      <label className="reel-auto">
        <input type="checkbox" checked={autoAdvance} onChange={e => toggleAuto(e.target.checked)} />
        Play the next preview automatically
      </label>

      <ol className="reel-queue" aria-label="Up next in the reel">
        {films.map((f, i) => (
          <li key={f.id}>
            <button
              className={`reel-item ${i === index ? 'is-current' : ''}`}
              aria-current={i === index ? 'true' : undefined}
              onClick={() => selectFilm(i)}
            >
              <span className="reel-thumb" aria-hidden="true">
                <CoverImage film={f} slot="thumb" />
              </span>
              <span className="reel-text">
                <span className="t">{f.title}</span>
                <span className="k">
                  {f.year} · {f.genre}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ol>

      <Credits text={payload.credits} />
      <ModelContext
        text={`The ${payload.brand.name} Trailer Reel is playing the "${film.title}" preview (${index + 1} of ${films.length}). Full film: ${film.watchUrl}.`}
      />
    </div>
  );
}
