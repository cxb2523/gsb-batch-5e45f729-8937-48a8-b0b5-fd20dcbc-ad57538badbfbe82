from io import BytesIO
from time import monotonic
from typing import Literal

from asanypath import AsAnyPath as Path
from textual import work
from textual.binding import Binding
from textual.containers import Center
from textual.message import Message
from textual.reactive import reactive
from textual.widget import Widget
from textual.widgets import Static
from textual_image.widget import (
    AutoImage,
    BaseImage,
    HalfcellImage,
    SixelImage,
    SixelOptions,
    TGPImage,
    UnicodeImage
)

from textual_video._audio import AudioPlayer
from textual_video._cell import fit_cells
from textual_video.core import get_video_meta, iter_frames


def _coerce_path(path: str | Path) -> str | Path:
    """Wrap `path` in AsAnyPath, falling back to the plain local path.

    AsAnyPath parses paths as URLs and cannot represent local Windows paths
    at all; every consumer of the path (ffprobe, ffmpeg, ffplay) also accepts
    a plain string or path-like, so the unwrapped value is used there.
    """
    try:
        return Path(path)
    except ValueError:
        return path


class VideoTrack(Static):
    LINE: str = "━"
    CIRCLE: str | None = "█"

    def set_watched(self, ratio: float):
        ratio = min(max(ratio, 0.0), 1.0)
        if self.CIRCLE:
            watched = round(ratio * (self.size.width - 1))
            self.update(
                f"[red]{self.LINE * watched}{self.CIRCLE}[grey]{self.LINE * (self.size.width - watched - 1)}"
            )
        else:
            watched = round(self.size.width * ratio)
            self.update(
                f"[red]{self.LINE * watched}[grey]{self.LINE * (self.size.width - watched)}"
            )


class PlayButton(Static):
    PLAY = "▶"
    PAUSE = "⏸"
    paused = reactive(False)
    DEFAULT_CSS = """
    PlayButton {
        width: auto;
    }
    """

    class Pressed(Message):
        pass

    def render(self):
        return self.PLAY if self.paused else self.PAUSE

    def on_click(self, event):
        event.stop()
        self.post_message(self.Pressed())


class NerdPlayButton(PlayButton):
    PLAY = ""
    PAUSE = ""


class VideoPlayer(Widget, can_focus=True):
    BINDINGS = [Binding("space", "toggle_pause"), Binding("f", "toggle_fullscreen")]

    TRACK_CLASS: type[VideoTrack] = VideoTrack
    PLAY_BUTTON: type[PlayButton] = PlayButton

    def __init__(
        self,
        path: str | Path,
        *,
        fps: int = 20,
        skip_frames: bool = False,
        repeat: bool = False,
        graphics: Literal["auto", "tgp", "sixel", "halfcell", "unicode"] = "auto",
        sixel_options: SixelOptions | None = None
    ):
        """
        Args:
            path (str | Path): Path to video.
            fps (int): Video FPS. Recommended maximum: 30~40, if more video will slow down (if skip_frames=False). Defaults to 20.
            skip_frames (bool): Allow to skip some frames; video may stutter, but duration will be exact on every selected FPS. Defaults to False.
            repeat (bool): Start video from beginning when it is ended. Defaults to False.
            graphics (str): Image redner type: "auto", "tgp", "sixel", "halfcell", or "unicode". Defaults to auto.
            sixel_options (SixelOptions, optional): Sixel image options; only used when graphics is set to "sixel". Defaults to None.
        """
        super().__init__()
        self.path = _coerce_path(path)
        self.audio = AudioPlayer(self.path)
        self.fps = fps
        self.repeat = repeat
        self.skip_frames = skip_frames
        self.graphics = graphics
        self.graphics_sixel_options = sixel_options

        # `frame` is the single source of truth for playback progress: the
        # picture, the track and the audio all derive their position from it
        # (position = frame / fps). Every re-preparation of the pipeline
        # (resize, fullscreen, replay, source change) resumes from it.
        self.frame = 0
        self.paused = False
        self._start: float | None = None
        self._paused_at: float | None = None
        self._ended = False
        self._pipeline_primed = False
        self._audio_pending = False
        self._meta: tuple[int, int] | None = None
        self.duration = 0.0
        self._last_frame_update = monotonic()
        self.debug_show_fps = False
        self.timer = None
        self.iterator = None

        self.styles.layout = "vertical"

    @property
    def position(self) -> float:
        """Current playback position in seconds, derived from the frame count."""
        return self.frame / self.fps

    @work(exclusive=True, group="video-reload")
    async def _reload(self):
        """(Re)build the playback pipeline without losing playback progress.

        The old pipeline is frozen and torn down first (stale ffmpeg decoders
        and audio processes are always killed), then a new pipeline is built
        resuming from the current position. The wall clock, the audio and the
        track are all re-anchored to `self.frame`, so they can never drift
        apart or move the progress backwards.
        """
        if self._meta is None:
            return
        self.log("init video", path=self.path)

        # --- freeze the current pipeline (sync, nothing can interleave) ---
        if self.timer is not None:
            self.timer.stop()
            self.timer = None
        old_iterator, self.iterator = self.iterator, None
        position = self.position

        textual_w, textual_h, video_w, video_h = fit_cells(
            *self._meta,
            self.size.width,
            self.size.height - 2 - int(self.debug_show_fps),
            max_width=None if self.is_maximized else 500,
            upscale=self.is_maximized
        )

        image = self.query_one(BaseImage)
        image.styles.width = textual_w
        image.styles.height = textual_h
        row_width = "100%" if self.is_maximized else textual_w
        self.query_one(Center).styles.width = row_width
        self.query_one(VideoTrack).styles.width = row_width

        # --- async: kill the old decoder and the old audio ---
        if old_iterator is not None:
            try:
                await old_iterator.aclose()
            except RuntimeError:
                # A cancelled timer tick is still unwinding this generator;
                # its `finally` kills the ffmpeg process, so nothing leaks.
                pass

        await self.audio.stop()

        # --- sync: install the new pipeline, anchored to the same position ---
        # The new decoder needs time to seek and produce its first frame
        # ("priming"). The clock and the audio are (re)anchored when that
        # first frame lands (see _next_frame), so neither can run ahead of
        # the picture while the decoder warms up.
        self.log("start playback", position=position)
        self.iterator = iter_frames(
            self.path, video_w, video_h, start=position, fps=self.fps
        )
        self.timer = self.set_interval(1 / self.fps, self._next_frame)
        self._start = monotonic() - position
        self._pipeline_primed = False
        self._audio_pending = not self.paused
        if self.paused:
            self._paused_at = monotonic()
            self.timer.pause()
        else:
            self._paused_at = None
        self._update_track()

    async def on_mount(self):
        w, h, self.duration = await get_video_meta(self.path)
        self._meta = (w, h)
        self._reload()

    def on_resize(self):
        if self._meta is not None:
            self._reload()

    async def set_source(self, path: str | Path) -> None:
        """Switch to a different video and play it from the beginning.

        The old video's decoder and audio are torn down by `_reload` before
        the new pipeline is installed, so no stale frames or sound can leak
        into the new video.
        """
        path = _coerce_path(path)
        w, h, duration = await get_video_meta(path)
        self.path = path
        self.audio.path = path
        self.duration = duration
        self._meta = (w, h)
        self.frame = 0
        self._ended = False
        self._reload()

    async def _start_audio(self, position: float) -> None:
        try:
            await self.audio.start(position)
        except Exception:
            # A broken audio tool must never take down the video:
            # picture and track stay consistent without sound.
            self.audio.available = False
            self.log.warning("audio playback unavailable", exc_info=True)

    async def _next_frame(self):
        if self._start is None:
            self._start = monotonic() - self.position

        target = int((monotonic() - self._start) * self.fps)
        if self.frame > target:
            self.log.warning(
                "skip frames",
                reason="too early",
                frame=self.frame,
                count=self.frame - target
            )
            return

        try:
            if self.skip_frames and self.frame < target - 3:
                self.log.warning(
                    "skip frames",
                    reason="too late",
                    frame=self.frame,
                    count=target - self.frame
                )
                for _ in range(target - self.frame - 1):
                    await anext(self.iterator)

                self.frame = target - 1

            frame = await anext(self.iterator)
            self.frame += 1
            self.log.debug("update frame", index=self.frame)
            self._set_frame(frame)

            if not self._pipeline_primed:
                # First frame of a (re)built pipeline: anchor the clock and
                # the audio to it, so all three take off from the same
                # position regardless of how long the decoder took to seek.
                self._pipeline_primed = True
                self._start = monotonic() - self.position
                if self._audio_pending and not self.paused:
                    self.call_next(self._start_audio, self.position)
                self._audio_pending = False

        except StopAsyncIteration:
            self.log("stop playback")
            # NOTE: no awaits below this point; stopping the timer cancels
            # the task this callback is running in.
            timer, self.timer = self.timer, None
            if timer is not None:
                timer.stop()
            self._audio_pending = False
            if self.repeat:
                self.frame = 0
                self._reload()
            else:
                self._ended = True
                self.paused = True
                self._paused_at = monotonic()
                self.query_one(PlayButton).paused = True
                self.call_next(self.audio.stop)
            self._update_track()
            return

        self._update_track()

    def _update_track(self):
        ratio = self.position / self.duration if self.duration > 0 else 0.0
        self.query_one(VideoTrack).set_watched(ratio)

    def _set_frame(self, image: BytesIO):
        if self.debug_show_fps:
            self.query_one(
                Static
            ).content = f"FPS: {round(1 / (monotonic() - self._last_frame_update), 3)}"
            self._last_frame_update = monotonic()
        self.query_one(BaseImage).image = image

    def action_toggle_pause(self):
        self.log("toggle pause")
        self.paused = not self.paused
        self.query_one(PlayButton).paused = self.paused

        if self.paused:
            self._paused_at = monotonic()
            if self.timer is not None:
                self.timer.pause()
            self.call_next(self.audio.stop)
        else:
            self._last_frame_update = monotonic()
            if self._ended:
                # Replay from the beginning with a fully fresh pipeline.
                self._ended = False
                self.frame = 0
                self._reload()
            else:
                # Shift the clock by the paused duration so the picture, the
                # track and the audio all resume from the same position.
                if self._start is not None and self._paused_at is not None:
                    self._start += monotonic() - self._paused_at
                self._paused_at = None
                if self.timer is not None:
                    self.timer.resume()
                if self._pipeline_primed:
                    # Frames are already flowing; restart the sound now.
                    self.call_next(self._start_audio, self.position)
                else:
                    # The pipeline is still priming; the audio starts when
                    # the first frame lands (see _next_frame).
                    self._audio_pending = True

    def on_play_button_pressed(self):
        self.action_toggle_pause()

    def action_toggle_fullscreen(self):
        self.log("toggle fullscreen")
        if self.is_maximized:
            self.screen.minimize()
        else:
            self.screen.maximize(self)
        self._reload()

    def compose(self):
        if self.debug_show_fps:
            yield Static("FPS: 0")
        with Center():
            match self.graphics:
                case "auto":
                    yield AutoImage()
                case "unicode":
                    yield UnicodeImage()
                case "halfcell":
                    yield HalfcellImage()
                case "sixel":
                    yield SixelImage()
                case "tgp":
                    yield TGPImage()

        yield self.TRACK_CLASS()
        yield self.PLAY_BUTTON()

    async def on_unmount(self):
        if self.timer is not None:
            self.timer.stop()
            self.timer = None
        await self.audio.stop()
        if self.iterator is not None:
            try:
                await self.iterator.aclose()
            except RuntimeError:
                pass
            self.iterator = None
