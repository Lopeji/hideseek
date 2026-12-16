/**
 * @license
 * @unsurf/cs-movement — Counter-Strike style movement physics
 * Copyright 2026 unsurf
 * SPDX-License-Identifier: Apache-2.0
 */
// Provenance (cstrike15_src@f82112a, game/shared/gamemovement.cpp): CGameMovement::TryPlayerMove
import { copy, cross, dot, lengthSq, normalize, scale, addScaled, set, vec3 } from '../../math/vec3.js';
import { STANDABLE_NORMAL } from '../../constants.js';
import { clipVelocity } from '../../physics/ClipVelocity/ClipVelocity.js';
import { OVERBOUNCE } from '../../physics/ClipVelocity/ClipVelocity.config.js';
import { createTraceResult } from '../../physics/Collision/Collision.js';
import { EFFECTIVELY_VERTICAL_NORMAL_Y, MAX_CLIP_PLANES, MINIMUM_MOVE_FRACTION, NUM_BUMPS, RAMP_SEAM_LIFTS, SAME_FACE_DOT, SEAM_MIN_IMPACT, SEAM_MIN_SPEED, SURF_MIN_NORMAL_Y, } from './TryPlayerMove.config.js';
// Scratch state, reused every call (tryPlayerMove is not re-entrant).
const planePool = Array.from({ length: MAX_CLIP_PLANES }, () => vec3());
const originalVel = vec3();
const primalVel = vec3();
const rampNormal = vec3();
const liftStart = vec3();
const liftEnd = vec3();
const liftTrace = createTraceResult();
/** Last ramp face each mover surfed, so a tick that hits a seam first still knows its ramp. */
const lastRamp = new WeakMap();
function isSurfNormal(n) {
    return n.y > SURF_MIN_NORMAL_Y && n.y < STANDABLE_NORMAL;
}
/**
 * Ramp seam lift. Map ramps are built from several brushes, and where two meet
 * the next face can sit a hair above the one being ridden (float hulls, see
 * the CS2 import: lips of 0.001 to 0.25 units). The trace treats anything
 * within DIST_EPSILON as touching, so the hull catches the next brush's end
 * face or bevel and the surfer dead-stops on a step nobody can see. This is
 * Source's own "ramp bug". Like surf servers' ramp fixes, retry the move from
 * a little above the ramp face; if that clears the blocking plane, keep it.
 * A real wall or ledge still blocks the lifted move and is clipped as usual.
 */
function liftOverRampSeam(ctx, timeLeft, blocked) {
    const lip = blocked.normal;
    if (lip === null || lip.y >= STANDABLE_NORMAL || dot(lip, rampNormal) >= SAME_FACE_DOT)
        return null;
    const speed = Math.sqrt(lengthSq(ctx.velocity));
    if (speed < SEAM_MIN_SPEED || dot(ctx.velocity, lip) > -SEAM_MIN_IMPACT * speed)
        return null;
    for (const lift of RAMP_SEAM_LIFTS) {
        addScaled(liftStart, ctx.origin, rampNormal, lift);
        // Nothing solid between the hull and its lifted spot (a ceiling, the lip itself).
        const up = ctx.world.trace(ctx.origin, liftStart, ctx.mins, ctx.maxs, liftTrace);
        if (up.fraction < 1 || up.startSolid)
            return null;
        addScaled(liftEnd, liftStart, ctx.velocity, timeLeft);
        const tr = ctx.world.trace(liftStart, liftEnd, ctx.mins, ctx.maxs, liftTrace);
        if (tr.startSolid)
            return null;
        const cleared = tr.fraction === 1 || (tr.fraction > blocked.fraction && tr.normal !== null && dot(tr.normal, lip) < SAME_FACE_DOT);
        if (cleared) {
            ctx.log(`tryPlayerMove: lifted ${lift}u over a ramp seam`);
            copy(ctx.origin, liftStart);
            return tr;
        }
    }
    return null;
}
/**
 * Source's TryPlayerMove: sweep, clip velocity against every plane touched
 * this tick (creases slide along the shared edge), repeat up to 4 bumps.
 */
export function tryPlayerMove(ctx, dt) {
    let timeLeft = dt;
    let planeCount = 0;
    let allFraction = 0;
    copy(originalVel, ctx.velocity);
    copy(primalVel, ctx.velocity);
    const airborne = !ctx.onGround && ctx.onLadder === null;
    // ctx.surfing still holds last tick's contact here.
    const remembered = airborne && ctx.surfing ? lastRamp.get(ctx) : undefined;
    let haveRamp = remembered !== undefined;
    if (remembered !== undefined)
        copy(rampNormal, remembered);
    ctx.surfing = false;
    for (let bump = 0; bump < NUM_BUMPS; bump++) {
        if (lengthSq(ctx.velocity) === 0)
            break;
        addScaled(ctx.moveEnd, ctx.origin, ctx.velocity, timeLeft);
        let tr = ctx.world.trace(ctx.origin, ctx.moveEnd, ctx.mins, ctx.maxs, ctx.traceResult);
        if (haveRamp && tr.fraction < 1 && !tr.allSolid)
            tr = liftOverRampSeam(ctx, timeLeft, tr) ?? tr;
        // Extremely tiny move fractions wreck the later distance maths.
        if (tr.fraction > 0 && tr.fraction < MINIMUM_MOVE_FRACTION)
            tr.fraction = 0;
        allFraction += tr.fraction;
        if (tr.allSolid) {
            ctx.log('tryPlayerMove: allSolid — velocity zeroed');
            set(ctx.velocity, 0, 0, 0);
            return;
        }
        if (tr.fraction > 0) {
            copy(ctx.origin, tr.endPos);
            copy(originalVel, ctx.velocity);
            planeCount = 0;
        }
        if (tr.fraction === 1)
            break;
        const n = tr.normal;
        if (n === null)
            break;
        ctx.contactsThisTick.push(n, tr.fraction);
        timeLeft -= timeLeft * tr.fraction;
        if (planeCount >= MAX_CLIP_PLANES) {
            ctx.log('tryPlayerMove: exceeded MAX_CLIP_PLANES — velocity zeroed');
            set(ctx.velocity, 0, 0, 0);
            return;
        }
        const plane = copy(planePool[planeCount++], n);
        // A plane that is vertical to within float noise is exactly vertical.
        if (Math.abs(plane.y) < EFFECTIVELY_VERTICAL_NORMAL_Y)
            plane.y = 0;
        if (isSurfNormal(n)) {
            ctx.surfing = true;
            if (airborne) {
                copy(rampNormal, n);
                haveRamp = true;
            }
        }
        if (planeCount === 1 && !ctx.onGround && ctx.onLadder === null) {
            // First impact of an airborne walker: clip the velocity against this
            // one plane and carry on. No multi-plane search and no "stopped dead"
            // test here — exactly like Source, which only reflects off the first
            // plane (bounce is 0, so this is a plain slide).
            clipVelocity(ctx.velocity, plane, OVERBOUNCE);
            copy(originalVel, ctx.velocity);
            continue;
        }
        // Find a clip of the original velocity that doesn't re-enter any plane.
        let i = 0;
        for (; i < planeCount; i++) {
            copy(ctx.velocity, originalVel);
            clipVelocity(ctx.velocity, planePool[i], OVERBOUNCE);
            let ok = true;
            for (let j = 0; j < planeCount; j++) {
                if (j !== i && dot(ctx.velocity, planePool[j]) < 0) {
                    ok = false;
                    break;
                }
            }
            if (ok)
                break;
        }
        if (i === planeCount) {
            // No single plane worked — slide along the crease of the first two.
            if (planeCount !== 2) {
                ctx.log(`tryPlayerMove: cornered by ${planeCount} planes — velocity zeroed`);
                set(ctx.velocity, 0, 0, 0);
                break;
            }
            cross(ctx.tmpB, planePool[0], planePool[1]);
            normalize(ctx.tmpB);
            scale(ctx.velocity, ctx.tmpB, dot(ctx.tmpB, ctx.velocity));
        }
        // If we've been deflected back on ourselves, stop dead (prevents
        // oscillating in corners).
        if (dot(ctx.velocity, primalVel) <= 0) {
            set(ctx.velocity, 0, 0, 0);
            break;
        }
    }
    // Never got anywhere this tick at all: nothing to carry.
    if (allFraction === 0)
        set(ctx.velocity, 0, 0, 0);
    if (ctx.surfing && haveRamp) {
        const memo = lastRamp.get(ctx);
        if (memo === undefined)
            lastRamp.set(ctx, vec3(rampNormal.x, rampNormal.y, rampNormal.z));
        else
            copy(memo, rampNormal);
    }
}
