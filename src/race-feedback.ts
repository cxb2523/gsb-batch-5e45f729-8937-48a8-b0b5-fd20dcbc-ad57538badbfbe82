import { createBoxVolume, intersectVolumes, racerVolume, CAR_HALF_LENGTH } from './collision';
import { angleDifference, sampleTrack, TRACK_LENGTH, wrapDistance } from './track';
import type { Projectile, Racer, RaceState } from './types';

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const ROCKET_RANGE = 220;
const THREAT_RANGE = 150;
const THREAT_HORIZON = 2.5;
const PLAYER_BASE_SPEED = 52;
const MAX_SPEED = 84;
const EPSILON = 1e-8;
const ROLL_STEP = 1 / 90;
// A warning horizon of 2.5 s bounds the longitudinal interception, but contact can
// register up to one contact-window after the ETA and the rocket may outlive the
// horizon. The longest projectile lifetime is 5 s; rolling for 5.2 s stays tightly
// capped (468 sub-steps) while covering every credible in-horizon contact.
const MAX_ROLL_STEPS = Math.ceil(5.2 / ROLL_STEP);

export interface DriftFeedback {
  active: boolean;
  ready: boolean;
  progress: number;
  charge: number | null;
  charged: boolean;
}

export interface RocketTarget {
  racerId: number;
  name: string;
  /** Forward circuit distance, in metres, as used by the firing simulation. */
  distance: number;
}

export interface IncomingThreat {
  projectileId: number;
  direction: 'left' | 'right' | 'rear' | 'front';
  distance: number;
  /** Estimated seconds until longitudinal interception at current velocities. */
  eta: number;
  /**
   * Seconds until the rolled-forward flight path first overlaps the player's
   * collision box. This is the moment a shield or hit-protection must survive to;
   * it is always at or before the analytic centreline ETA.
   */
  contactIn: number;
  urgent: boolean;
}

/** The release boost and inventory upgrade are separate rewards with separate clocks. */
export function getDriftFeedback(player: Racer): DriftFeedback {
  const charge = player.item ? clamp01(player.charge) : null;
  return {
    active: player.driftTime >= 0.1,
    // Keep the strict threshold in RaceSimulation.moveRacer: 0.5 itself cannot boost.
    ready: player.driftTime > 0.5,
    progress: clamp01(player.driftTime / 0.5),
    charge,
    charged: charge !== null && charge >= 0.99,
  };
}

/** Mirror findTarget's forward wrap, exclusive 220 m limit, and first-match tie order. */
export function getRocketTarget(state: RaceState): RocketTarget | null {
  const player = state.racers.find(racer => racer.isPlayer);
  if (state.phase !== 'racing' || !player || player.finished || player.item !== 'rocket') return null;
  let target: RocketTarget | null = null;
  let nearest = ROCKET_RANGE;
  for (const racer of state.racers) {
    if (racer.id === player.id || racer.finished) continue;
    const gap = wrapDistance(racer.distance - player.distance);
    if (gap < nearest) {
      nearest = gap;
      target = { racerId: racer.id, name: racer.name, distance: gap };
    }
  }
  return target;
}

const rocketSpeed = (powered: boolean) => (powered ? 148 : 125);
const rocketTracking = (powered: boolean) => (powered ? 20 : 13);
const rocketHalfWidth = (powered: boolean) => (powered ? 0.42 : 0.24);
const ROCKET_HALF_LENGTH = 0.95;

/**
 * Advance one racer ghost for one sub-step with no input, mirroring moveRacer's
 * coasting velocity (passive decay plus the exponential pull toward base speed),
 * the grip spring and the road-curvature frame. Mutates the passed ghost in place.
 */
function coastRacer(ghost: { distance: number; lateral: number; heading: number; speed: number }): void {
  if (ghost.speed > 0) ghost.speed = Math.max(0, ghost.speed - 5.4 * ROLL_STEP);
  else ghost.speed = Math.min(0, ghost.speed + 3.5 * ROLL_STEP);
  // PLAYER_BASE_SPEED = 52; on-road approach rate 4. This exponential pull bleeds
  // off a high-speed coast far faster than the 5.4 m/s^2 passive term alone.
  if (ghost.speed > PLAYER_BASE_SPEED) {
    ghost.speed = ghost.speed + (PLAYER_BASE_SPEED - ghost.speed) * (1 - Math.exp(-4 * ROLL_STEP));
  }
  ghost.speed = clamp(ghost.speed, -8, MAX_SPEED);
  ghost.heading += -ghost.heading * 3.7 * ROLL_STEP;
  const advance = ghost.speed * Math.cos(ghost.heading) * ROLL_STEP;
  const roadTurn = angleDifference(sampleTrack(ghost.distance + advance).heading,
    sampleTrack(ghost.distance).heading);
  ghost.heading = clamp(ghost.heading - roadTurn * 0.88, -0.9, 0.9);
  ghost.distance += advance;
  ghost.lateral -= Math.sin(ghost.heading) * ghost.speed * ROLL_STEP;
}

/**
 * Bounded forward roll that mirrors the simulation's own moveRacer (coasting) and
 * moveProjectiles (clamped homing) integration at the same 1/90 s sub-step. The
 * analytic ETA stays exact, but the credibility decision — does the missile's real
 * flight corridor reach the player's rotating collision box — is taken from this
 * replay instead of a straight-line lateral estimate. It therefore agrees with SAT
 * on curved sections and on the discrete per-step homing overshoot. Returns the
 * first contact time, else null.
 */
function predictContact(state: RaceState, player: Racer, projectile: RaceState['projectiles'][number]): number | null {
  const powered = projectile.powered;
  const speed = rocketSpeed(powered);
  const tracking = rocketTracking(powered);
  // A missile locked onto us homes on the player ghost's CURRENT lateral each step,
  // exactly like moveProjectiles. Only a missile locked onto another racer needs a
  // separate moving-target ghost for incidental crossfire.
  const crossfireTarget = projectile.target === player.id ? null
    : state.racers.find(racer => racer.id === projectile.target && !racer.finished) ?? null;

  // Ghost scalars only — the live state is never mutated. The two ghost objects are
  // allocated once per candidate missile; no per-step allocation happens on the hot path.
  let rocketDistance = projectile.distance;
  let rocketLateral = projectile.lateral;
  let remaining = projectile.lifetime;
  const steps = Math.min(MAX_ROLL_STEPS, Math.ceil(projectile.lifetime / ROLL_STEP));
  const ghostPlayer: Racer = { ...player };
  const ghostRocket: Projectile = { ...projectile };
  const ghostTarget: Racer | null = crossfireTarget ? { ...crossfireTarget } : null;
  // Only build SAT volumes while the missile is longitudinally within reach of the
  // car; outside that band a contact is impossible, so the roll stays arithmetic.
  const contactReach = ROCKET_HALF_LENGTH + CAR_HALF_LENGTH + 0.5;
  let passed = false;

  for (let i = 0; i < steps; i++) {
    // --- moveRacer, no input, for every racer the missile's path depends on ---
    coastRacer(ghostPlayer);
    if (ghostTarget) coastRacer(ghostTarget);

    // --- moveProjectiles: bounded homing toward its real target's current lateral ---
    remaining -= ROLL_STEP;
    if (remaining <= 0) break;
    const desired = ghostTarget ? ghostTarget.lateral : ghostPlayer.lateral;
    rocketLateral += clamp(desired - rocketLateral, -tracking * ROLL_STEP, tracking * ROLL_STEP);
    rocketDistance += speed * ROLL_STEP;

    // Cheap longitudinal gate on the wrapped circuit gap before any SAT work.
    const longitudinalGap = wrapDistance(rocketDistance - ghostPlayer.distance + TRACK_LENGTH / 2)
      - TRACK_LENGTH / 2;
    if (longitudinalGap > contactReach) {
      // A rear-approaching missile that has overtaken us can never loop back within
      // this horizon, so stop rolling once it is clearly past and separating.
      if (passed) break;
      continue;
    }
    if (longitudinalGap < -contactReach) { passed = false; continue; }
    passed = true;

    // --- the simulation's exact SAT volumes on the curved, oriented bodies ---
    ghostRocket.distance = rocketDistance;
    ghostRocket.lateral = rocketLateral;
    const track = sampleTrack(rocketDistance);
    const rocketVolume = createBoxVolume(
      track.x + track.nx * rocketLateral, track.y + 1.2, track.z + track.nz * rocketLateral,
      rocketHalfWidth(powered), 0.22, ROCKET_HALF_LENGTH, track.heading,
    );
    if (intersectVolumes(rocketVolume, racerVolume(ghostPlayer))) {
      return (i + 1) * ROLL_STEP;
    }
  }
  return null;
}

/** Read-only, short-horizon warning; protection changes the HUD copy, not the trajectory. */
export function getIncomingThreat(state: RaceState): IncomingThreat | null {
  const player = state.racers.find(racer => racer.isPlayer);
  if (state.phase !== 'racing' || !player || player.finished) return null;
  const forwardSpeed = player.speed * Math.cos(player.heading);
  let nearest: IncomingThreat | null = null;

  for (const projectile of state.projectiles) {
    if (projectile.type !== 'rocket' || projectile.owner === player.id || projectile.lifetime <= 0) continue;
    const wrappedGap = (projectile.distance - player.distance) % TRACK_LENGTH;
    const gap = wrappedGap > TRACK_LENGTH / 2 ? wrappedGap - TRACK_LENGTH
      : wrappedGap < -TRACK_LENGTH / 2 ? wrappedGap + TRACK_LENGTH : wrappedGap;
    const distance = Math.abs(gap);
    if (distance > THREAT_RANGE + EPSILON) continue;
    const relativeSpeed = rocketSpeed(projectile.powered) - forwardSpeed;
    // A missile already ahead and pulling away cannot turn around on this circuit.
    if (gap * relativeSpeed > 0 || Math.abs(relativeSpeed) < 0.001) continue;
    const eta = Math.max(0, -gap / relativeSpeed);
    if (eta > THREAT_HORIZON + EPSILON || eta >= projectile.lifetime - EPSILON) continue;

    // The roll decides whether the real flight path reaches the player and gives
    // the true first-contact time used to judge shield/protection coverage.
    const contactIn = predictContact(state, player, projectile);
    if (contactIn === null) continue;

    const lateralGap = projectile.lateral - player.lateral;
    const threat: IncomingThreat = {
      projectileId: projectile.id,
      direction: lateralGap < -3 ? 'left' : lateralGap > 3 ? 'right' : gap > 0 ? 'front' : 'rear',
      distance,
      eta,
      contactIn,
      urgent: eta <= 0.9 + EPSILON,
    };
    if (!nearest || threat.eta < nearest.eta
      || (threat.eta === nearest.eta && (threat.distance < nearest.distance
        || (threat.distance === nearest.distance && threat.projectileId < nearest.projectileId)))) nearest = threat;
  }
  return nearest;
}
