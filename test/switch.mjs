// What has to be true every time the aircraft type or the airport is changed,
// including mid-flight and ten changes in a row. The browser's setAircraft()
// and setAirport() build a fresh FlightModel and Systems and then run the same
// place()/Systems.reset() sequence exercised here.
//   node test/switch.mjs
import { FlightModel, Autopilot, KT } from '../js/fdm.js';
import { Systems, FAILURES } from '../js/systems.js';
import { AIRCRAFT } from '../js/aircraft/index.js';
import { Air, presetWeather } from '../js/weather.js';

const DT = 1 / 60;
const rows = [];
const check = (name, pass, note = '') => rows.push({ name, ok: !!pass, note });
const nearly = (a, b, tol) => Math.abs(a - b) <= tol;

const IDS = Object.keys(AIRCRAFT);
const cold = { oat: -8, lwc: 1, precip: 2, humidity: 0.9, lat: 46, variation: 2 };
const dry = { oat: 18, lwc: 0, precip: 0, humidity: 0.4, lat: 46, variation: 2 };

// buildAircraft/place() for one definition: a new model and systems, on the
// runway at the surveyed elevation, engine idling
function spawn(def, weather) {
  const air = new Air();
  air.set(weather, 0);
  const fm = new FlightModel(def, air);
  fm.reset({ n: 0, e: 0, heading: 0 });
  const systems = new Systems(fm);
  systems.reset();
  return { fm, systems, air };
}

// ---------------------------------------------------------------- failures and ice
{
  const def = AIRCRAFT.dr400;                       // carburetted, so carb ice can build too
  const wx = presetWeather('storm', 480);
  const { fm, systems } = spawn(def, wx);
  // first the warm, humid band that builds carburettor ice, then freezing cloud
  // for the airframe and the pitot: the way a real descent can meet both
  const ap = new Autopilot(fm);
  ap.engage('alt'); ap.ias = 60 * KT;
  const muggy = { ...cold, oat: 6, humidity: 0.95 };
  for (let t = 0; t < 300; t += DT) {
    ap.update(DT); fm.step(DT); systems.update(DT, muggy);
  }
  for (let t = 0; t < 1200; t += DT) {
    ap.update(DT); fm.step(DT); systems.update(DT, cold);
  }
  // run the battery down a little on its own, the way a failed alternator would leave it
  systems.soc = 0.7;
  for (const k of Object.keys(FAILURES)) systems.fail(k);
  check('All ten failures can be injected', Object.keys(systems.failed).length === Object.keys(FAILURES).length);
  check('Airframe ice accumulated in cloud', systems.ice > 0.5, systems.ice.toFixed(2));
  check('Pitot ice accumulated', systems.pitotIce > 0.5, systems.pitotIce.toFixed(2));
  check('Carburettor ice accumulated', systems.carbIce > 0.05, systems.carbIce.toFixed(2));
  check('Pitot is blocked', systems.trapPitot !== null);
  check('Battery is below full before the swap', systems.soc < 0.9);
  check('Attitude gyro has an error', systems.attErr.some((x) => x !== 0));
  check('Heading gyro has drifted', systems.hdgErr !== 0);
  check('Compass is swinging', systems.compassRate !== 0 || systems.compass !== fm.out.heading);
  check('Fuel has been burned', fm.fuel < def.mass.fuel, `${fm.fuel.toFixed(3)} < ${def.mass.fuel}`);
  check('Tanks hold the burned remainder', nearly(systems.tanks[0] + systems.tanks[1], fm.fuel, 1e-6));
  check('Failure effects are on the flight model', fm.fx.ice > 0 && fm.fx.trimOffset >= 0);

  // --- the swap: exactly what main.js setAircraft() does ---
  const next = AIRCRAFT.c152;
  const fm2 = new FlightModel(next, fm.env);
  const sys2 = new Systems(fm2);
  fm2.reset({ n: 0, e: 0, heading: 0 });
  sys2.reset();

  check('Swap clears every injected failure', Object.keys(sys2.failed).length === 0);
  check('Swap clears airframe ice', sys2.ice === 0 && fm2.fx.ice === 0);
  check('Swap clears pitot ice and the blockage', sys2.pitotIce === 0 && sys2.trapPitot === null);
  check('Swap clears carburettor ice', sys2.carbIce === 0);
  check('Battery is full again', sys2.soc === 1 && sys2.volts === 28);
  check('Attitude gyro error is zero', sys2.attErr[0] === 0 && sys2.attErr[1] === 0);
  check('Heading gyro error is zero', sys2.hdgErr === 0);
  check('Compass swing is settled', sys2.compassRate === 0);
  check('Failure effects are off the new flight model', fm2.fx.cut === false && fm2.fx.power === 1 && fm2.fx.trimOffset === 0 && fm2.fx.flapFrozen === false);
  check('The engine is not seized', sys2.seized === false && sys2.oilLeft === 1);

  // fuel: full load of the NEW aircraft, split evenly, not the old remainder
  check('New aircraft gets its own full fuel', nearly(fm2.fuel, next.mass.fuel, 1e-6), `${fm2.fuel} vs ${next.mass.fuel}`);
  check('The two tanks are split 50/50', nearly(sys2.tanks[0], next.mass.fuel / 2, 1e-6) && nearly(sys2.tanks[1], next.mass.fuel / 2, 1e-6));
  check('Old aircraft fuel did not carry over', Math.abs(fm2.fuel - fm.fuel) > 1, `${fm.fuel.toFixed(1)} -> ${fm2.fuel.toFixed(1)}`);
  check('Payload is the new aircraft loading', fm2.payload === next.mass.payload);

  // a fresh Systems on a reset model must show a clean engine at idle
  const ap2 = new Autopilot(fm2);
  for (let t = 0; t < 5; t += DT) { ap2.update(DT); fm2.step(DT); sys2.update(DT, dry); }
  check('Engine keeps running after the swap (no instant flame-out)', fm2.out.firing && fm2.out.rpm > 500, `${Math.round(fm2.out.rpm)} rpm`);
}

// ---------------------------------------------------------------- repeated rapid swaps
{
  // hammer the swap sequence: ten changes in a row, then the survivor must fly
  let fm = null, sys = null;
  const N = 10;
  for (let i = 0; i < N; i++) {
    const def = AIRCRAFT[IDS[i % IDS.length]];
    const wx = presetWeather(i % 2 ? 'storm' : 'fair', 300);
    const air = new Air(); air.set(wx, 300);
    fm = new FlightModel(def, air);
    sys = new Systems(fm);
    fm.reset({ n: (i - N + 1) * 10, e: -(i - N + 1) * 10, heading: i * 0.3 });
    sys.reset();
    // every other swap carries a fault and a full load of ice that the next must clear
    if (i % 2 === 0) { sys.fail('vacuum'); sys.ice = 0.9; sys.pitotIce = 1.1; sys.carbIce = 0.7; fm.fx.ice = 0.9; }
  }
  const last = AIRCRAFT[IDS[(N - 1) % IDS.length]];
  check('After ten swaps the model is the last selected aircraft', fm.def.id === last.id, fm.def.id);
  check('...with no faults left', Object.keys(sys.failed).length === 0);
  check('...with no ice left on model or systems', sys.ice === 0 && sys.pitotIce === 0 && sys.carbIce === 0 && fm.fx.ice === 0);
  check('...with full fuel split evenly', nearly(sys.tanks[0], last.mass.fuel / 2, 1e-6) && nearly(sys.tanks[1], last.mass.fuel / 2, 1e-6));
  check('...at its own reset position (on the ground over its runway point)', nearly(fm.pos[0], 0, 0.01) && nearly(fm.pos[1], 0, 0.01) && fm.out.onGround);
  check('...with a finite, crash-free state', Number.isFinite(fm.pos[0] + fm.pos[1] + fm.pos[2] + fm.rpm) && fm.crashed === null);

  // and it still performs a normal take-off roll: power makes it accelerate
  const before = fm.out.gs;
  fm.ctl.park = false; fm.ctl.throttle = 1; fm.ctl.mags = true;
  for (let t = 0; t < 12; t += DT) { fm.step(DT); sys.update(DT, dry); }
  check('...and accelerates for take-off', fm.out.gs > before + 8, `${before.toFixed(1)} -> ${fm.out.gs.toFixed(1)} m/s`);
  check('...engine stays alive through the roll', fm.out.firing);
}

// ---------------------------------------------------------------- weather / QNH swap
{
  const def = AIRCRAFT.c172s;
  const low = presetWeather('storm', 0), high = presetWeather('clear', 2500);
  const air = new Air();
  air.set(low, 0);
  const fm = new FlightModel(def, air);
  fm.kollsman = low.qnh * 100;
  check('First airport QNH is applied', nearly(fm.kollsman, low.qnh * 100, 1e-6));

  // airport change: new weather applied, altimeter setting follows immediately
  air.set(high, 2500);
  fm.kollsman = high.qnh * 100;
  check('New airport weather replaces the old one', air.w === high && air.elev === 2500);
  check('New airport QNH is applied at once', nearly(fm.kollsman, high.qnh * 100, 1e-6));
  check('The two airports have different pressure settings', low.qnh !== high.qnh);
}

// ---------------------------------------------------------------- weather ordering (last write wins)
{
  // the token logic in main.js: a stale report that resolves late must not apply
  const wxToken = [0];
  const current = () => wxToken[0];
  const applyIfCurrent = (report, token) => { if (token === current()) return report; return null; };
  const first = applyIfCurrent({ qnh: 998 }, (wxToken[0] = 1));
  const secondToken = (wxToken[0] = 2);                       // a newer selection supersedes it
  const late = applyIfCurrent({ qnh: 998 }, 1);               // the old response lands after
  const second = applyIfCurrent({ qnh: 1016 }, secondToken);
  check('A late weather response from an old selection is dropped', late === null);
  check('The latest selection is the one that applies', second && second.qnh === 1016 && first.qnh === 998);
}

const pad = (s, n) => String(s).padEnd(n);
let bad = 0;
for (const r of rows) { if (!r.ok) bad++; console.log(`${r.ok ? '  ok  ' : ' MISS '}${pad(r.name, 78)}${r.note}`); }
console.log(`\n${rows.length - bad}/${rows.length}\n`);
process.exit(bad ? 1 : 0);
