import { ROOM_LEAVE } from '@client/store/room';

export const PLAYER_LOAD_FROM_FILE = 'PLAYER_LOAD_FROM_FILE';
export const PLAYER_LOAD_FROM_URL = 'PLAYER_LOAD_FROM_URL';
export const PLAYER_LOAD_FROM_YOUTUBE = 'PLAYER_LOAD_FROM_YOUTUBE';
export const PLAYER_LOAD_FROM_SERVER = 'PLAYER_LOAD_FROM_SERVER';
export const PLAYER_LOAD_SUBTITLE = 'PLAYER_LOAD_SUBTITLE';
export const PLAYER_COMPLETE_FROM_FILE = 'PLAYER_COMPLETE_FROM_FILE';
export const PLAYER_SET_DURATION = 'PLAYER_SET_DURATION';
export const PLAYER_SET_NAME = 'PLAYER_SET_NAME';
export const PLAYER_LOADED = 'PLAYER_LOADED';
export const PLAYER_AUTHORIZED = 'PLAYER_AUTHORIZED';
export const PLAYER_PLAY = 'PLAYER_PLAY';
export const PLAYER_PAUSE = 'PLAYER_PAUSE';
export const PLAYER_SEEK = 'PLAYER_SEEK';
export const PLAYER_END = 'PLAYER_END';
export const PLAYER_STOP = 'PLAYER_STOP';
export const PLAYER_SHOWTIME = 'PLAYER_SHOWTIME';
export const PLAYER_ERROR = 'PLAYER_ERROR';
export const PLAYER_CLEAR_ERROR = 'PLAYER_CLEAR_ERROR';

export function loadVideoFromFile(url, name, type, generation) {
    return { type: PLAYER_LOAD_FROM_FILE, payload: { url, name, type, source: 'file', generation } };
}

export function loadVideoFromUrl(url, name, type, generation) {
    return { type: PLAYER_LOAD_FROM_URL, payload: { url, name, type, source: 'url', generation } };
}

export function loadVideoFromYoutube(url, generation) {
    return { type: PLAYER_LOAD_FROM_YOUTUBE, payload: { url, source: 'youtube', generation } };
}

export function loadVideoFromServer(source, name, url = null, generation) {
    return { type: PLAYER_LOAD_FROM_SERVER, payload: { source, name, url, generation } };
}

export function completeVideoFromFile(url, name, type = null, generation) {
    return { type: PLAYER_COMPLETE_FROM_FILE, payload: { url, name, type, generation } };
}

export function loadSubtitle(url, label, generation) {
    return { type: PLAYER_LOAD_SUBTITLE, payload: { url, label, generation } };
}

export function setName(name) {
    return { type: PLAYER_SET_NAME, payload: { name } };
}

export function setDuration(duration) {
    return { type: PLAYER_SET_DURATION, payload: { duration } };
}

export function setLoaded(loaded) {
    return { type: PLAYER_LOADED, payload: { loaded } };
}

export function setAuthorized(authorized) {
    return { type: PLAYER_AUTHORIZED, payload: { authorized } };
}

export function play(time) {
    return { type: PLAYER_PLAY, payload: { time } };
}

export function pause(time) {
    return { type: PLAYER_PAUSE, payload: { time } };
}

export function seek(time) {
    return { type: PLAYER_SEEK, payload: { time } };
}

export function end() {
    return { type: PLAYER_END };
}

export function stop() {
    return { type: PLAYER_STOP };
}

export function setShowtime(active) {
    return { type: PLAYER_SHOWTIME, payload: { active } };
}

export function videoError(label, message = null) {
    return { type: PLAYER_ERROR, payload: { kind: 'video', label, message } };
}

export function subtitleError(label, message = null) {
    return { type: PLAYER_ERROR, payload: { kind: 'subtitle', label, message } };
}

export function clearError(kind = null) {
    return { type: PLAYER_CLEAR_ERROR, payload: { kind } };
}

const initialState = {
    url: null,
    source: null,
    type: null,
    name: null,
    duration: null,
    subtitles: [],
    loaded: false,
    authorized: true,
    playing: false,
    fromServer: false,
    time: 0,
    showtime: false,
    generation: 0,
    videoError: null,
    subtitleError: null,
};

const initialSubtitleState = {
    url: null,
    label: null,
    generation: 0,
};

// REDUCERS

function subtitle(state = initialSubtitleState, action) {
    const { type, payload } = action;

    switch (type) {
        case PLAYER_LOAD_SUBTITLE:
            return {
                ...state,
                url: payload.url,
                label: payload.label,
                generation: payload.generation,
            };

        default:
            return state;
    }
}

/**
 * Reset every piece of state describing the previously loaded video so a new
 * source always starts from a clean slate: no old subtitles, duration,
 * progress or "loaded" status can carry over.
 */
function resetForLoad(state, payload) {
    return {
        ...state,
        url: payload.url,
        sources: [],
        name: payload.name || null,
        type: payload.type || null,
        source: payload.source,
        duration: null,
        subtitles: [],
        loaded: false,
        authorized: true,
        playing: false,
        time: 0,
        videoError: null,
        subtitleError: null,
        generation: payload.generation,
    };
}

export default function player(state = initialState, action) {
    const { type, payload } = action;

    switch (type) {
        case PLAYER_LOAD_FROM_FILE:
            return { ...resetForLoad(state, payload), fromServer: false };

        case PLAYER_LOAD_FROM_URL:
            return { ...resetForLoad(state, payload), fromServer: false };

        case PLAYER_LOAD_FROM_YOUTUBE:
            return { ...resetForLoad(state, payload), fromServer: false };

        case PLAYER_LOAD_FROM_SERVER:
            return { ...resetForLoad(state, payload), fromServer: true };

        case PLAYER_COMPLETE_FROM_FILE:
            // A late completion for a superseded video must never resurrect it.
            if (payload.generation !== state.generation) {
                return state;
            }

            return {
                ...state,
                url: payload.url,
                name: payload.name,
                type: payload.type || state.type,
                loaded: false,
                playing: false,
                time: 0,
                duration: null,
                videoError: null,
            };

        case PLAYER_SET_DURATION:
            return { ...state, duration: payload.duration };

        case PLAYER_SET_NAME:
            return { ...state, name: payload.name };

        case PLAYER_LOAD_SUBTITLE:
            // Subtitles only belong to the video generation they were dropped with.
            if (payload.generation !== state.generation) {
                return state;
            }

            return { ...state, subtitles: state.subtitles.concat([ subtitle(undefined, action) ]) };

        case PLAYER_LOADED:
            return { ...state, loaded: payload.loaded };

        case PLAYER_AUTHORIZED:
            return { ...state, authorized: payload.authorized };

        case PLAYER_PLAY:
            return { ...state, playing: true, time: payload.time };

        case PLAYER_PAUSE:
            return { ...state, playing: false, time: payload.time };

        case PLAYER_SEEK:
            return { ...state, time: payload.time };

        case PLAYER_END:
            return { ...state, playing: false, time: state.duration };

        case PLAYER_STOP:
            return { ...state, playing: false, time: 0 };

        case PLAYER_SHOWTIME:
            return { ...state, showtime: payload.active };

        case PLAYER_ERROR:
            if (payload.kind === 'subtitle') {
                return { ...state, subtitleError: { label: payload.label, message: payload.message } };
            }

            // A failed video can never be considered ready: leave the controls
            // in a visible, non-loading state instead of a half-loaded one.
            return {
                ...state,
                loaded: false,
                playing: false,
                videoError: { label: payload.label, message: payload.message },
            };

        case PLAYER_CLEAR_ERROR:
            if (payload.kind === 'subtitle') {
                return { ...state, subtitleError: null };
            }

            if (payload.kind === 'video') {
                return { ...state, videoError: null };
            }

            return { ...state, videoError: null, subtitleError: null };

        case ROOM_LEAVE:
            return initialState;

        default:
            return state;
    }
}
