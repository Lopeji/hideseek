/**
 * @license
 * @unsurf/cs-movement — Counter-Strike style movement physics
 * Copyright 2026 unsurf
 * SPDX-License-Identifier: Apache-2.0
 */
import type { AccelerateModifiers } from '../../physics/Accelerate/Accelerate.types.js';
import type { MovementContext } from '../MovementContext.js';
/** IN_DUCK || m_bDucking || FL_DUCKING: any duck-related state, including transitions. */
export declare function isDuckingState(ctx: MovementContext): boolean;
/** The walk key is ignored while ducking. */
export declare function isWalkKeyActive(ctx: MovementContext): boolean;
/**
 * HandleDuckingSpeedCrop: max speed (and the move vector) scale by
 * crouchSpeed/runSpeed lerped by how far into the duck the player is, so
 * the crop eases in and out with the duck amount rather than switching.
 */
export declare function duckSpeedModifier(ctx: MovementContext): number;
export declare function currentMaxSpeed(ctx: MovementContext): number;
/** CCSGameMovement::Accelerate's duck/walk state, derived from the live context. Reused object. */
export declare function accelerateModifiers(ctx: MovementContext): AccelerateModifiers;
