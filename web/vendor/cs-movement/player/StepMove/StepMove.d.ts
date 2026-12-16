import type { MovementContext } from '../MovementContext.js';
/**
 * Source's StepMove: run the move directly, then again with an 18-unit
 * step-up first; keep whichever version travelled farther horizontally.
 * Both the step up and the step back down reach STEP_HEIGHT + DIST_EPSILON.
 */
export declare function stepMove(ctx: MovementContext, dt: number): void;
