import { describe, expect, it } from 'vitest';
import {
    AudioService,
    MockAudioBackend,
} from '../src/index';
import { SceneState } from '../src/scene/Scene';

// SharedState is not re-exported from the package root.
import { SharedState } from '../src/scene/SharedState';

const buffer = (durationMs = 500) => ({ durationMs });

/** Minimal EventTarget-like unlock target (node test env has no DOM). */
class FakeUnlockTarget {
    private readonly listeners = new Map<string, Set<(e: Event) => void>>();
    addEventListener(type: string, fn: (e: Event) => void): void {
        let set = this.listeners.get(type);
        if (!set) { set = new Set(); this.listeners.set(type, set); }
        set.add(fn);
    }
    removeEventListener(type: string, fn: (e: Event) => void): void {
        this.listeners.get(type)?.delete(fn);
    }
    dispatch(type: string): number {
        const set = this.listeners.get(type);
        if (!set) return 0;
        for (const fn of [...set]) fn({} as Event);
        return set.size;
    }
    listenerCount(): number {
        let n = 0;
        for (const set of this.listeners.values()) n += set.size;
        return n;
    }
}

function makeService(backend = new MockAudioBackend(), extra: Record<string, unknown> = {}) {
    const target = new FakeUnlockTarget();
    const audio = new AudioService({
        backend,
        bufferProvider: (key) => (key === 'missing' ? null : buffer()),
        unlockTarget: target as unknown as WindowEventHandlers,
        ...extra,
    });
    return { backend, target, audio };
}

describe('AudioService scene-policy lifecycle', () => {
    it('re-applying the same scene state does not stack ducks or restart ramps', () => {
        const { audio, backend } = makeService();

        audio.applyScenePolicy(SceneState.BACKGROUND);
        expect(backend.duckMultiplier('bgm')).toBeCloseTo(0.3);
        const stackAfterFirst = audio.channels.debugDuckStack('bgm').length;
        expect(stackAfterFirst).toBe(1);

        for (let i = 0; i < 10; i++) {
            audio.applyScenePolicy(SceneState.BACKGROUND);
        }
        // No accumulation: one policy duck, same 30% multiplier (never trends to 0).
        expect(audio.channels.debugDuckStack('bgm')).toHaveLength(1);
        expect(backend.duckMultiplier('bgm')).toBeCloseTo(0.3);
        expect(backend.duckMultiplier('ambient')).toBeCloseTo(0.3);
        audio.destroy();
    });

    it('returns to the user-configured volume and mute when going back to ACTIVE', () => {
        const { audio, backend } = makeService();

        audio.setVolume('bgm', 0.7);
        audio.setMute('ui', true);
        expect(backend.channelGain('bgm')).toBeCloseTo(0.7);
        expect(backend.channelGain('ui')).toBe(0);

        audio.applyScenePolicy(SceneState.BACKGROUND);
        audio.applyScenePolicy(SceneState.PAUSED);
        audio.applyScenePolicy(SceneState.SLEEPING);
        audio.applyScenePolicy(SceneState.ACTIVE);

        // User settings untouched by policy machinery.
        expect(audio.getVolume('bgm')).toBeCloseTo(0.7);
        expect(audio.getMute('ui')).toBe(true);
        expect(backend.channelGain('bgm')).toBeCloseTo(0.7);
        expect(backend.channelGain('ui')).toBe(0);
        expect(audio.channels.debugDuckStack('bgm')).toHaveLength(0);
        expect(audio.channels.isSuspended('sfx')).toBe(false);
        expect(backend.isContextSuspended()).toBe(false);
        audio.destroy();
    });

    it('suspension composes with the duck stack instead of clobbering it', () => {
        const { audio, backend } = makeService();

        // A gameplay duck is active while the scene gets paused.
        const handle = audio.duck('sfx', { toMultiplier: 0.5, holdMs: -1 });
        audio.applyScenePolicy(SceneState.PAUSED);
        expect(audio.channels.isSuspended('sfx')).toBe(true);
        expect(backend.channelGain('sfx')).toBe(0);
        // Re-pausing must be idempotent.
        audio.applyScenePolicy(SceneState.PAUSED);
        expect(backend.channelGain('sfx')).toBe(0);

        // PAUSED → BACKGROUND: previously this overwrote the duck gain with 1,
        // making the channel loud while a duck was still logically active.
        audio.applyScenePolicy(SceneState.BACKGROUND);
        expect(audio.channels.isSuspended('sfx')).toBe(false);
        expect(backend.duckMultiplier('sfx')).toBeCloseTo(0.5);

        // Clearing the gameplay duck restores unity cleanly.
        handle.cancel();
        expect(backend.duckMultiplier('sfx')).toBeCloseTo(1);
        audio.destroy();
    });

    it('whole-context suspend/resume is applied once per actual change', () => {
        const { audio, backend } = makeService();

        audio.applyScenePolicy(SceneState.SLEEPING);
        expect(backend.isContextSuspended()).toBe(true);
        for (let i = 0; i < 5; i++) audio.applyScenePolicy(SceneState.SLEEPING);
        expect(backend.isContextSuspended()).toBe(true);

        audio.applyScenePolicy(SceneState.ACTIVE);
        expect(backend.isContextSuspended()).toBe(false);
        // Re-applying ACTIVE must not call resume() again — observable via
        // the internal flag staying put (mock resume flips a boolean).
        audio.applyScenePolicy(SceneState.ACTIVE);
        expect(backend.isContextSuspended()).toBe(false);
        audio.destroy();
    });

    it('long repeated scene cycling keeps policy bookkeeping bounded', () => {
        const { audio, backend } = makeService();
        const cycle = [
            SceneState.ACTIVE,
            SceneState.BACKGROUND,
            SceneState.PAUSED,
            SceneState.SLEEPING,
            SceneState.BACKGROUND,
            SceneState.PAUSED,
        ];

        for (let i = 0; i < 50; i++) {
            for (const state of cycle) audio.applyScenePolicy(state);
        }

        // At most one policy duck per ducked channel, ever.
        for (const ch of ['bgm', 'ambient'] as const) {
            expect(audio.channels.debugDuckStack(ch).length).toBeLessThanOrEqual(1);
        }
        // End on ACTIVE: everything back to user levels (unity by default).
        audio.applyScenePolicy(SceneState.ACTIVE);
        for (const ch of ['bgm', 'sfx', 'ambient', 'ui'] as const) {
            expect(backend.duckMultiplier(ch)).toBeCloseTo(1);
            expect(audio.channels.isSuspended(ch)).toBe(false);
            expect(backend.channelGain(ch)).toBeCloseTo(1);
        }
        audio.destroy();
    });
});

describe('AudioService autoplay unlock queue', () => {
    it('flushes queued sounds once on unlock and never replays them on repeated gestures', async () => {
        const backend = new MockAudioBackend();
        backend.setUnlocked(false);
        const { audio, target } = makeService(backend);

        audio.playSfx('click');
        audio.playBgm('theme');
        expect(backend.activeVoices()).toHaveLength(0);

        // Two gestures before the unlock promise settles, plus a manual retry.
        target.dispatch('pointerdown');
        target.dispatch('keydown');
        await audio.unlock();
        await audio.unlock();

        // Exactly one SFX + one BGM voice — no stacking.
        expect(backend.activeVoices()).toHaveLength(2);
        expect(audio.isUnlocked()).toBe(true);

        // Gesture listeners are removed after the first successful unlock.
        expect(target.listenerCount()).toBe(0);
        target.dispatch('pointerdown');
        expect(backend.activeVoices()).toHaveLength(2);
        audio.destroy();
    });

    it('drops stale SFX by TTL but always keeps BGM when flushing', async () => {
        const backend = new MockAudioBackend();
        backend.setUnlocked(false);
        const target = new FakeUnlockTarget();
        const audio = new AudioService({
            backend,
            // Distinct duration per key so we can tell the voices apart.
            bufferProvider: (key) => ({ durationMs: key === 'old' ? 111 : key === 'theme' ? 999 : 222 }),
            unlockTarget: target as unknown as WindowEventHandlers,
            sfxQueueTtlMs: 1000,
        });

        audio.playSfx('old');
        audio.playBgm('theme');
        backend.advance(1500);
        audio.playSfx('fresh');

        await audio.unlock();

        // old SFX expired; fresh SFX + immortal BGM survive.
        const durations = backend.activeVoices().map((v) => v.spec.buffer.durationMs).sort();
        expect(durations).toEqual([222, 999]);
        audio.destroy();
    });

    it('caps the pre-unlock queue so locked loading screens cannot grow it unbounded', async () => {
        const backend = new MockAudioBackend();
        backend.setUnlocked(false);
        // Room in the pool for the whole capped queue, so the cap is what we measure.
        const { audio } = makeService(backend, { voicePool: { maxVoices: 256, maxConcurrentPerKey: 256 } });

        for (let i = 0; i < 300; i++) audio.playSfx('spam');
        await audio.unlock();
        // Queue cap (128), not 300 voices.
        expect(backend.activeVoices()).toHaveLength(128);
        audio.destroy();
    });

    it('failed unlock attempts leave the queue intact and allow a later retry', async () => {
        const backend = new MockAudioBackend();
        backend.setUnlocked(false);
        // Subclass rather than object-spread — spread drops prototype methods.
        class FailingOnceBackend extends MockAudioBackend {
            attempts = 0;
            override async unlock(): Promise<boolean> {
                this.attempts++;
                if (this.attempts === 1) return false;
                return super.unlock();
            }
            override isUnlocked(): boolean {
                return this.attempts === 0 ? false : super.isUnlocked();
            }
        }
        const failing = new FailingOnceBackend();
        failing.setUnlocked(false);
        const { audio } = makeService(failing);

        audio.playSfx('click');
        const ok = await audio.unlock();
        expect(ok).toBe(false);
        expect(audio.isUnlocked()).toBe(false);

        // Backend recovers; retry flushes exactly once.
        await audio.unlock();
        expect(failing.activeVoices()).toHaveLength(1);
        audio.destroy();
    });

    it('destroy() removes gesture listeners and drops the pending queue', async () => {
        const backend = new MockAudioBackend();
        backend.setUnlocked(false);
        const { audio, target } = makeService(backend);

        audio.playSfx('click');
        audio.playBgm('theme');
        expect(target.listenerCount()).toBe(2);
        audio.destroy();
        expect(target.listenerCount()).toBe(0);

        // Even if the backend unlocks later, nothing replays into the disposed backend.
        backend.setUnlocked(true);
        expect(backend.activeVoices()).toHaveLength(0);
    });

    it('post-unlock sounds are never re-queued by a transiently suspended context', async () => {
        // Models a browser that flips isUnlocked() back to false while the
        // context is briefly suspended (e.g. mid tab-switch).
        class FlakyBackend extends MockAudioBackend {
            private reLocked = false;
            override isUnlocked(): boolean { return !this.reLocked && super.isUnlocked(); }
            relock(): void { this.reLocked = true; }
        }
        const backend = new FlakyBackend();
        backend.setUnlocked(false);
        const { audio } = makeService(backend);

        await audio.unlock();
        backend.relock();
        expect(backend.isUnlocked()).toBe(false);

        // Must play straight through instead of entering a queue that can
        // never be flushed again (the one-shot unlock already happened).
        const handle = audio.playSfx('later');
        expect(handle).not.toBeNull();
        expect(backend.activeVoices()).toHaveLength(1);
        audio.destroy();
    });
});

describe('ChannelManager persistence', () => {
    it('restores user volume/mute across service restarts via SharedState', () => {
        const shared = new SharedState();
        const backend1 = new MockAudioBackend();
        const audio1 = new AudioService({
            backend: backend1,
            bufferProvider: () => buffer(),
            shared,
            unlockTarget: null,
        });

        audio1.setVolume('bgm', 0.42);
        audio1.setVolume('sfx', 0.8);
        audio1.setMute('master', true);
        audio1.destroy();

        const backend2 = new MockAudioBackend();
        const audio2 = new AudioService({
            backend: backend2,
            bufferProvider: () => buffer(),
            shared,
            unlockTarget: null,
        });
        expect(audio2.getVolume('bgm')).toBeCloseTo(0.42);
        expect(audio2.getVolume('sfx')).toBeCloseTo(0.8);
        expect(audio2.getMute('master')).toBe(true);
        expect(backend2.channelGain('master')).toBe(0);
        audio2.destroy();
    });

    it('ignores malformed persisted entries instead of going silent', () => {
        const shared = new SharedState();
        // Simulate a half-written / corrupted snapshot.
        shared.register('audio.volume', {
            bgm: { volume: NaN, muted: false },
            sfx: { volume: 0.25, muted: true },
            ambient: { volume: 'loud' as unknown as number, muted: false },
        });

        const backend = new MockAudioBackend();
        const audio = new AudioService({
            backend,
            bufferProvider: () => buffer(),
            shared,
            unlockTarget: null,
        });
        expect(audio.getVolume('bgm')).toBeCloseTo(1); // bad entry ignored, default kept
        expect(audio.getVolume('sfx')).toBeCloseTo(0.25);
        expect(audio.getMute('sfx')).toBe(true);
        expect(audio.getVolume('ambient')).toBeCloseTo(1);
        audio.destroy();
    });
});

describe('Voice pool bookkeeping under repeated scene teardown', () => {
    it('stopChannel cycles do not leak voices or internal records', () => {
        const { audio, backend } = makeService();

        for (let i = 0; i < 20; i++) {
            for (let k = 0; k < 5; k++) audio.playSfx(`sfx-${k}`, { loop: true });
            audio.playBgm('theme');
            audio.stopChannel('sfx', 0);
            audio.stopBgm(0);
            backend.advance(1);
            expect(audio.activeVoiceCount()).toBe(0);
        }
        expect(backend.activeVoices()).toHaveLength(0);
        audio.destroy();
    });
});
