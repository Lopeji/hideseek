/**
 * @license
 * @unsurf/cs-movement — Counter-Strike style movement physics
 * Copyright 2026 unsurf
 * SPDX-License-Identifier: Apache-2.0
 */
export declare const NON_JUMP_VELOCITY = 140;
export declare const RISING_SURFACE_FRICTION = 0.25;
/** PlayerMove: a walker moving up faster than this at the start of a tick is lifted off the ground before anything else. */
export declare const START_OF_TICK_LIFTOFF_VELOCITY = 250;
export declare const GROUND_TRACE_DIST = 2;
/**
 * Hull quadrants for the fallback ground trace (TracePlayerBBoxForGround).
 * Each entry is [clampMinX, clampMinZ, clampMaxX, clampMaxZ]: 1 means that
 * bound is pulled in to the hull centre (0), 0 leaves it at the hull edge.
 * Order matches the C++: (-x,-z), (+x,+z), (-x,+z), (+x,-z).
 */
export declare const QUADRANTS: readonly [readonly [0, 0, 1, 1], readonly [1, 1, 0, 0], readonly [0, 1, 1, 0], readonly [1, 0, 0, 1]];
