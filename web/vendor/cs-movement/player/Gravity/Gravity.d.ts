/**
 * @license
 * @unsurf/cs-movement — Counter-Strike style movement physics
 * Copyright 2026 unsurf
 * SPDX-License-Identifier: Apache-2.0
 */
import type { MovementContext } from '../MovementContext.js';
/**
 * Half of this tick's gravity, applied BEFORE the move so the position
 * integrates with the mid-tick velocity. Source runs this on every walking
 * tick — including grounded ones, where the grounded branch then zeroes
 * vertical velocity again before friction. Mirroring that exactly is what
 * makes a ledge walk-off and a standing jump launch with Source's numbers.
 */
export declare function startGravity(ctx: MovementContext, dt: number): void;
/** The other half of gravity, applied after the move and categorize. */
export declare function finishGravity(ctx: MovementContext, dt: number): void;
