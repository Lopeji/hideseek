/**
 * @license
 * @unsurf/cs-movement — Counter-Strike style movement physics
 * Copyright 2026 unsurf
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Vec3 } from '../../math/vec3.js';
/** sv_maxvelocity: clamps each velocity axis to ±3500 and scrubs NaNs. */
export declare function checkVelocity(vel: Vec3): void;
