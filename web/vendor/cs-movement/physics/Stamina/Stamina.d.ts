/**
 * @license
 * @unsurf/cs-movement — Counter-Strike style movement physics
 * Copyright 2026 unsurf
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Add stamina (a jump or a landing), clamped to the pool max.
 */
export declare function addStamina(current: number, amount: number, max: number): number;
/**
 * Drain stamina toward 0 at `recoveryRate` units per second.
 */
export declare function recoverStamina(current: number, recoveryRate: number, dt: number): number;
/** Jump-velocity multiplier: 1 - stamina/100, clamped to 0..1. */
export declare function staminaJumpMultiplier(stamina: number): number;
/**
 * Max-speed multiplier: the jump multiplier squared, so half-full stamina
 * costs a quarter of top speed (and quarter jump height) while the jump
 * itself only loses half its velocity.
 */
export declare function staminaSpeedMultiplier(stamina: number): number;
