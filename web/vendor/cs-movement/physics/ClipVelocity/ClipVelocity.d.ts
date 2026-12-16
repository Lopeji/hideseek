/**
 * @license
 * @unsurf/cs-movement — Counter-Strike style movement physics
 * Copyright 2026 unsurf
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Vec3 } from '../../math/vec3.js';
/**
 * Slide velocity along a plane. overbounce 1.0 removes exactly the
 * into-plane component (all TryPlayerMove calls use it). Afterwards, if float
 * error left any residual into-plane component, push out by at least
 * DIST_EPSILON so the next sweep can't start re-penetrating the plane.
 */
export declare function clipVelocity(vel: Vec3, normal: Vec3, overbounce: number): void;
