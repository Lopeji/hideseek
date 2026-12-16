/**
 * @license
 * @unsurf/cs-movement — Counter-Strike style movement physics
 * Copyright 2026 unsurf
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Vec3 } from '../../math/vec3.js';
import type { AccelerateModifiers } from './Accelerate.types.js';
/**
 * Ground acceleration. The `addspeed = wishspeed - dot(vel, wishdir)` term is
 * what caps ground speed at maxspeed: once you're moving at wishspeed in the
 * wish direction no more speed is added.
 *
 * CS scales the step by max(250, wishspeed) rather than by wishspeed alone,
 * times the duck/walk multiplier (`mods.speedFactor`), so slow movement states
 * keep their own acceleration instead of inheriting a tiny wishspeed. While
 * walking, acceleration also fades to nothing over the last
 * WALK_ACCEL_FADE_RANGE u/s below the walk goal so walk speed doesn't
 * overshoot.
 */
export declare function accelerate(vel: Vec3, wishdir: Vec3, wishspeed: number, accel: number, dt: number, mods?: AccelerateModifiers): void;
