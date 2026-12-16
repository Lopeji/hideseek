/**
 * @license
 * @unsurf/cs-movement — Counter-Strike style movement physics
 * Copyright 2026 unsurf
 * SPDX-License-Identifier: Apache-2.0
 */
export declare const MAX_CLIP_PLANES = 5;
export declare const NUM_BUMPS = 4;
/** Hits that cover less of the move than this count as zero movement (MINIMUM_MOVE_FRACTION). */
export declare const MINIMUM_MOVE_FRACTION = 0.0001;
/** |normal.y| below this is treated as a perfectly vertical wall (EFFECTIVELY_HORIZONTAL_NORMAL_Z). */
export declare const EFFECTIVELY_VERTICAL_NORMAL_Y = 0.0001;
/** normal.y above this (and below STANDABLE_NORMAL) is a surf ramp, not a wall. */
export declare const SURF_MIN_NORMAL_Y = 0.05;
/**
 * Ramp seam lift (not in Source; a surf-server style ramp-bug mitigation).
 * Heights, in units off the ramp face, tried in order when an airborne surfer
 * is blocked by a sub-unit lip where two ramp brushes meet. The largest bounds
 * the lip that gets cleared: anything taller is a real ledge or wall.
 */
export declare const RAMP_SEAM_LIFTS: readonly [0.0625, 0.25, 0.5];
/**
 * A seam lip is hit nearly head-on: the move runs along the ramp into the next
 * brush's end face. Below this share of the speed going into the blocking
 * plane it is a wall being slid along, and the seam lift leaves it alone.
 */
export declare const SEAM_MIN_IMPACT = 0.1;
/** Slower than this (u/s) a surfer is pinned in a corner, not riding a seam: no lift. */
export declare const SEAM_MIN_SPEED = 150;
/** Normals at least this parallel count as the same face (seam lift skips them). */
export declare const SAME_FACE_DOT = 0.99;
