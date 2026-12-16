/**
 * @license
 * @unsurf/cs-movement — Counter-Strike style movement physics
 * Copyright 2026 unsurf
 * SPDX-License-Identifier: Apache-2.0
 */
import type { MovementContext } from '../MovementContext.js';
export declare const STAND_MINS: import("../../index.js").Vec3;
export declare const STAND_MAXS: import("../../index.js").Vec3;
export declare const DUCK_MINS: import("../../index.js").Vec3;
export declare const DUCK_MAXS: import("../../index.js").Vec3;
/**
 * CCSGameMovement::Duck. Ducking is timed on the ground: the duck amount
 * ramps toward 1 at `duckSpeed * 0.8` per second and the hull only switches
 * to the ducked one when it arrives (or immediately if airborne); unducking
 * ramps back at `max(1.5, duckSpeed)` and the standing hull returns as soon as
 * it is allowed to start. The max-speed crop follows the amount (see
 * CurrentMaxSpeed). Mashing the key burns `duckSpeed`, which recovers over
 * time and gates the key off entirely when depleted.
 */
export declare function updateDuck(ctx: MovementContext, dt: number): void;
