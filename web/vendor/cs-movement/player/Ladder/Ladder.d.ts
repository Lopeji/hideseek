/**
 * @license
 * @unsurf/cs-movement — Counter-Strike style movement physics
 * Copyright 2026 unsurf
 * SPDX-License-Identifier: Apache-2.0
 */
import type { LadderVolume } from '../../physics/Collision/Collision.types.js';
import { type MovementContext } from '../MovementContext.js';
export declare function checkLadder(ctx: MovementContext): LadderVolume | null;
/**
 * One tick of ladder movement. Returns true while the player stays on the
 * ladder; false when they jumped off, in which case velocity is already the
 * jump-off push and the caller runs the normal walk/air move for this tick
 * (Source switches movetype to WALK mid-LadderMove and falls into
 * FullWalkMove).
 */
export declare function ladderMove(ctx: MovementContext, dt: number, ladder: LadderVolume): boolean;
