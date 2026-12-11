"use strict";

document.addEventListener( "gsui", ( { detail: d } ) => console.warn( `uncatched event: "${ d.$event }"`, d.$args, d.$target ) );

/*
 * Startup state machine.
 *
 * The UI can only move forward along one direction:
 *
 *   IDLE (waiting for the click)
 *     -> LOADING (audio context resume + dependency-ordered resource loads)
 *       -> READY (main interface shown, terminal)
 *
 * LOADING may additionally branch into ERROR; from ERROR the only possible
 * transition is back into LOADING through an explicit user retry. No state is
 * ever re-entered implicitly and there is no way back to IDLE.
 *
 * Every asynchronous continuation is tagged with a "run id": when a run is
 * superseded by a retry, all its callbacks become no-ops and its in-flight
 * request is released, so stale requests can never mutate the interface and
 * retries never accumulate old requests.
 */
const STATE_IDLE = 0;
const STATE_LOADING = 1;
const STATE_ERROR = 2;
const STATE_READY = 3;

/*
 * Resources the DAW depends on, in dependency order. A step's `deps` are
 * guaranteed to be finished before the step runs; the chain is never
 * parallelised because later resources expect earlier ones to be defined.
 */
const STARTUP_STEPS = [
	{
		id: "audioContext",
		label: "resuming the audio engine",
		run: resumeAudioContext,
	},
	{
		id: "samples",
		label: "loading the samples library",
		deps: [ "audioContext" ],
		run: ( _runId, cancel ) => loadJSFile( "assets/gsuiLibrarySamples-v2.js", cancel ),
	},
	{
		id: "wavelets",
		label: "loading the waveforms",
		deps: [ "samples" ],
		run: ( _runId, cancel ) => loadJSFile( "assets/gsuiWaveletList-v1.js", cancel ),
	},
];

const LOAD_TIMEOUT_MS = 30000;
const RESUME_MAX_ATTEMPTS = 3;
const RESUME_RETRY_DELAY_MS = 150;
const SPLASH_REMOVAL_DELAY_MS = 800;

const el = $( "#splashScreen" );
const elFirefox = el.$query( "[data-alert=firefox]" );
const elButton = el.$query( "button" );
const elProgress = el.$query( "[data-progress]" );
const elProgressFill = el.$query( "[data-progress-fill]" );
const elStatus = el.$query( "[data-status]" );
const elError = el.$query( "[data-error]" );

let state = STATE_IDLE;
let runId = 0;
let pendingScript = null;

if ( GSUonFirefox ) {
	elFirefox.$css( "display", "block" );
} else {
	elFirefox.$remove();
}
el.$addAttr( "data-loaded" );
elButton.addEventListener( "click", onStartClick );
elButton.disabled = false;

function onStartClick() {
	switch ( state ) {
		case STATE_IDLE:
		case STATE_ERROR:
			startStartup();
			break;
		case STATE_LOADING:
		case STATE_READY:
			// Repeated clicks must never start a second run.
			break;
	}
}

/*
 * Entry point of both the first launch and every retry. It invalidates the
 * previous run (its in-flight request is released, its timers are dropped and
 * its continuations are neutralised), so a retry can never accumulate
 * requests, timers or listeners.
 */
function startStartup() {
	const currentRunId = ++runId;

	releasePendingScript();
	state = STATE_LOADING;
	el.removeAttribute( "data-error" );
	el.$addAttr( "data-starting" );
	elButton.disabled = true;
	elProgress.hidden = false;
	elError.hidden = true;
	elError.textContent = "";
	setProgress( 0 );
	setStatus( "starting…" );

	runStartup( currentRunId )
		.then( () => {
			if ( currentRunId !== runId ) {
				return;
			}
			try {
				enterMainInterface( currentRunId );
			} catch ( err ) {
				state = STATE_ERROR;
				enterErrorState( err );
			}
		} )
		.catch( err => {
			if ( currentRunId !== runId || err && err.name === "AbortError" ) {
				return;
			}
			state = STATE_ERROR;
			enterErrorState( err );
		} );
}

async function runStartup( currentRunId ) {
	const cancel = () => currentRunId !== runId;

	for ( let i = 0; i < STARTUP_STEPS.length; ++i ) {
		const step = STARTUP_STEPS[ i ];

		checkRun( currentRunId );
		setProgress( i / STARTUP_STEPS.length );
		setStatus( `${ step.label }…` );
		await step.run( currentRunId, cancel );
		checkRun( currentRunId );
	}
	setProgress( 1 );
}

/*
 * The AudioContext has to be running before any sound-producing operation.
 * The first resume() call is issued synchronously inside the click call stack
 * (the user gesture), and the step only completes once the context actually
 * reports state === "running" — a resolved resume() promise alone is not
 * sufficient on every browser. Bounded retries absorb the statechange event
 * lag, and every timer/listener is cleaned up on completion or cancellation.
 */
function resumeAudioContext( currentRunId ) {
	const ctx = getRawAudioContext();

	if ( ctx && ctx.state === "running" ) {
		return Promise.resolve();
	}

	return new Promise( ( resolve, reject ) => {
		let attempts = 0;
		let settled = false;
		let retryTimerId = 0;

		const finish = err => {
			if ( settled ) {
				return;
			}
			settled = true;
			window.clearTimeout( retryTimerId );
			if ( ctx ) {
				ctx.removeEventListener( "statechange", onStateChange );
			}
			if ( err ) {
				reject( err );
			} else {
				resolve();
			}
		};
		const onStateChange = () => {
			if ( ctx.state === "running" ) {
				finish();
			}
		};
		const attemptResume = () => {
			if ( currentRunId !== runId ) {
				finish( new DOMException( "The startup run was cancelled.", "AbortError" ) );
				return;
			}
			if ( ctx && ctx.state === "running" ) {
				finish();
				return;
			}
			++attempts;
			Promise.resolve()
				.then( () => gswaContext.$resume() )
				.then( () => {
					if ( currentRunId !== runId ) {
						finish( new DOMException( "The startup run was cancelled.", "AbortError" ) );
					} else if ( !ctx || ctx.state === "running" ) {
						finish();
					} else if ( attempts >= RESUME_MAX_ATTEMPTS ) {
						finish( new Error( "The audio engine could not be started." ) );
					} else {
						retryTimerId = window.setTimeout( attemptResume, RESUME_RETRY_DELAY_MS );
					}
				} )
				.catch( err => {
					finish( currentRunId === runId
						? err
						: new DOMException( "The startup run was cancelled.", "AbortError" ) );
				} );
		};

		if ( ctx ) {
			ctx.addEventListener( "statechange", onStateChange );
		}
		attemptResume();
	} );
}

/*
 * gswaContext is a singleton wrapper, so at most one AudioContext ever
 * exists. The wrapper does not expose its raw context through a stable public
 * name, so first try the conventional property names and then scan the
 * singleton for a genuine AudioContext instance. Everything stays optional:
 * if nothing is found, $resume() alone is still awaited.
 */
function getRawAudioContext() {
	const ctor = window.AudioContext || window.webkitAudioContext;
	const direct = gswaContext.ctx || gswaContext._ctx || gswaContext.audioContext || null;

	if ( direct ) {
		return direct;
	}
	for ( const key in gswaContext ) {
		const val = gswaContext[ key ];

		if ( ctor && val instanceof ctor ) {
			return val;
		}
	}
	return null;
}

/*
 * Loads a JavaScript dependency with a timeout and full cleanup. The injected
 * <script> element and its listeners are removed whether the load succeeds,
 * fails or times out. If the run is superseded by a retry, the element is
 * removed immediately (which cancels the pending request in conforming
 * browsers) and the completion callbacks resolve against a dead run id, so
 * retries never pile up unreleased old requests.
 */
function loadJSFile( src, isCancelled ) {
	return new Promise( ( resolve, reject ) => {
		const script = document.createElement( "script" );
		let settled = false;

		const cleanup = () => {
			script.removeEventListener( "load", onLoad );
			script.removeEventListener( "error", onError );
			window.clearTimeout( timeoutId );
			script.remove();
			if ( pendingScript === script ) {
				pendingScript = null;
			}
		};
		const onLoad = () => {
			if ( settled ) {
				return;
			}
			settled = true;
			cleanup();
			if ( isCancelled() ) {
				reject( new DOMException( `The loading of "${ src }" was cancelled.`, "AbortError" ) );
			} else {
				resolve();
			}
		};
		const onError = () => {
			if ( settled ) {
				return;
			}
			settled = true;
			cleanup();
			reject( new Error( `Failed to load "${ src }".` ) );
		};

		script.src = src;
		script.async = false;
		script.addEventListener( "load", onLoad );
		script.addEventListener( "error", onError );
		const timeoutId = window.setTimeout( () => {
			if ( settled ) {
				return;
			}
			settled = true;
			cleanup();
			reject( new Error( `Timed out while loading "${ src }".` ) );
		}, LOAD_TIMEOUT_MS );
		pendingScript = script;
		document.head.appendChild( script );
	} );
}

function releasePendingScript() {
	if ( pendingScript ) {
		pendingScript.remove();
		pendingScript = null;
	}
}

function enterErrorState( err ) {
	const message = err && err.message ? err.message : String( err );

	console.error( "[startup] failed:", err );
	el.removeAttribute( "data-starting" );
	el.$addAttr( "data-error" );
	elProgress.hidden = true;
	elError.hidden = false;
	elError.textContent = message;
	setStatus( "loading failed" );
	elButton.disabled = false;
}

function enterMainInterface( currentRunId ) {
	const daw = new GSDAW();

	daw.$init();
	state = STATE_READY;
	el.$addAttr( "data-started" );
	setStatus( "ready" );

	// The splash screen leaves the DOM for good: its click listener and
	// every temporary timer/request are removed along with it, so no
	// callback can fire after the element is gone.
	window.setTimeout( () => {
		if ( currentRunId !== runId ) {
			return;
		}
		elButton.removeEventListener( "click", onStartClick );
		releasePendingScript();
		el.$remove();
	}, SPLASH_REMOVAL_DELAY_MS );
	// window.$daw = daw.getDAWCore();
}

function setProgress( ratio ) {
	elProgress.setAttribute( "aria-valuenow", String( Math.round( ratio * 100 ) ) );
	elProgressFill.$css( "transform", `scaleX(${ ratio })` );
}

function setStatus( text ) {
	elStatus.textContent = text;
}

function checkRun( currentRunId ) {
	if ( currentRunId !== runId ) {
		throw new DOMException( "The startup run was cancelled.", "AbortError" );
	}
}
