/**
 * Tests for the pure input-tracking logic behind both keyboard and touch input.
 * Run with: npx tsx src/lib/inputEngine.check.ts  (or `npm run check`)
 * Kept dependency-free so it works without a test runner.
 */
import { PressTracker } from './inputEngine';

let failures = 0;

function check(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failures += 1;
    console.error(`FAIL ${name}\n  expected: ${e}\n  actual:   ${a}`);
  } else {
    console.log(`ok   ${name}`);
  }
}

// Two fingers on two zones, then one lifts: the other must stay pressed.
const t1 = new PressTracker();
check('two presses', t1.press('touch:1', 0).concat(t1.press('touch:2', 3)),
  [{ index: 0, pressed: true }, { index: 3, pressed: true }]);
check('one lifts, other stays', t1.release('touch:1'), [{ index: 0, pressed: false }]);
check('snapshot after one lift', t1.snapshot(), [0, 0, 0, 1, 0, 0, 0, 0, 0]);

// Two fingers on the SAME zone: key stays down until both let go.
const t2 = new PressTracker();
t2.press('touch:1', 2);
check('same-zone second finger adds no press event', t2.press('touch:2', 2), []);
check('same-zone first lift', t2.release('touch:1'), []);
check('same-zone last lift releases', t2.release('touch:2'), [{ index: 2, pressed: false }]);

// Sliding one finger from F to J releases F and presses J in one transition set.
const t3 = new PressTracker();
t3.press('touch:1', 3);
check('slide F->J', t3.move('touch:1', 5),
  [{ index: 3, pressed: false }, { index: 5, pressed: true }]);
check('slide snapshot', t3.snapshot(), [0, 0, 0, 0, 0, 1, 0, 0, 0]);

// Sliding out of every zone releases the key instead of leaving it stuck.
const t4 = new PressTracker();
t4.press('touch:1', 4);
check('slide out releases', t4.release('touch:1'), [{ index: 4, pressed: false }]);

// Keyboard + touch on the same key: releasing the keyboard alone must not cancel.
const t5 = new PressTracker();
t5.press('key:KeyD', 2);
t5.press('touch:1', 2);
check('cross-source first lift', t5.release('key:KeyD'), []);
check('cross-source second lift', t5.release('touch:1'), [{ index: 2, pressed: false }]);

// A forced clear (restart / leaving the page) drops everything at once.
const t6 = new PressTracker();
t6.press('touch:1', 0);
t6.press('touch:2', 8);
check('releaseAll', t6.releaseAll(), [
  { index: 0, pressed: false },
  { index: 8, pressed: false },
]);
check('releaseAll snapshot', t6.snapshot(), [0, 0, 0, 0, 0, 0, 0, 0, 0]);

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall input-engine checks passed');
