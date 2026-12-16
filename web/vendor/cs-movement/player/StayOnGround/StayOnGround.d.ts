/**
 * @license
 * @unsurf/cs-movement — Counter-Strike style movement physics
 * Copyright 2026 unsurf
 * SPDX-License-Identifier: Apache-2.0
 */
import type { MovementContext } from '../MovementContext.js';
/**
 * Keep grounded players glued to walkable slopes. Like Source, first sweep
 * up (so the down-trace starts from a position known not to be embedded),
 * then trace down to STEP_HEIGHT below the ORIGINAL position.
 */
export declare function stayOnGround(ctx: MovementContext): void;
