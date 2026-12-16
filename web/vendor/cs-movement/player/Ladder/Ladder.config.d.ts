export declare const LADDER_SPEED = 200;
export declare const LADDER_JUMP_OFF_SPEED = 270;
/** ClimbSpeed(): holding duck or walk climbs at this fraction (CS_PLAYER_SPEED_CLIMB_MODIFIER). */
export declare const LADDER_SLOW_CLIMB_MODIFIER = 0.34;
/** sv_ladder_scale_speed: final scale on every climb velocity. */
export declare const LADDER_SCALE_SPEED = 0.78;
/** sv_ladder_dampen: lateral drift is cut to this fraction when moving off the ladder face at a steep angle. */
export declare const LADDER_DAMPEN = 0.2;
/** sv_ladder_angle: cosine of the incidence angle below which LADDER_DAMPEN applies. */
export declare const LADDER_ANGLE = -0.707;
/** IGNORE_JUMP_TIME: seconds after grabbing a ladder during which jump is ignored. */
export declare const LADDER_IGNORE_JUMP_TIME = 0.2;
export declare const LADDER_REGRIP_COOLDOWN = 0.25;
/**
 * On the ground, a ladder whose top is less than this above the feet is
 * underfoot, not in front: it is not grabbed. Source attaches by tracing the
 * hull 2u along the wish direction, which never reaches a ladder top the
 * player stands level with. Without this, topping out onto a ledge level with
 * the ladder top re-grabs it while W is held and the climber bounces. One
 * step height (not in Source).
 */
export declare const LADDER_UNDERFOOT_HEIGHT = 18;
