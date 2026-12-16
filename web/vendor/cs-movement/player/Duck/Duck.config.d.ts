/**
 * @license
 * @unsurf/cs-movement — Counter-Strike style movement physics
 * Copyright 2026 unsurf
 * SPDX-License-Identifier: Apache-2.0
 */
export declare const HULL_HALF_WIDTH = 16;
export declare const HULL_STAND_HEIGHT = 72;
export declare const HULL_DUCK_HEIGHT = 36;
export declare const EYE_STAND = 64.09;
export declare const EYE_DUCK = 30;
/**
 * Airborne duck/unduck moves the feet by half the hull-height difference
 * (CCSGameMovement::FinishDuck / FinishUnDuck: viewDelta = -0.5 * (stand hull
 * size - duck hull size)). Ducking in the air pulls the feet up 9; unducking
 * puts them back down 9. On the ground (or a ladder) the hull mins are
 * identical, so nothing moves.
 */
export declare const AIR_DUCK_ORIGIN_SHIFT: number;
/** FixPlayerCrouchStuck: how far up (1u steps) to look for free space after ducking embeds the hull. */
export declare const CROUCH_STUCK_MAX_STEPS = 36;
export declare const DUCK_SPEED_IDEAL = 8;
export declare const DUCK_SPEED_RECOVERY = 3;
export declare const DUCK_SPEED_RECOVERY_FAR = 6;
export declare const DUCK_SPEED_RECOVERY_DISTANCE = 64;
export declare const DUCK_SPAM_PENALTY = 2;
export declare const DUCK_SPEED_MIN_ENABLED = 1.5;
export declare const DUCK_IN_SPEED_FACTOR = 0.8;
export declare const UNDUCK_SPEED_MIN = 1.5;
export declare const UNDUCK_FLAG_AMOUNT = 0.75;
export declare const TIME_BETWEEN_DUCKS = 0.4;
