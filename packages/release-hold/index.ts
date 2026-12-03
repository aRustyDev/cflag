/** A deployment-time guard, not a coordinated recovery or drain mechanism. */
export function productionReleaseHeld(env: { CFLAG_ENVIRONMENT?: string; CFLAG_PRODUCTION_RELEASE_HOLD?: boolean }): boolean {
  return env.CFLAG_ENVIRONMENT === "production" && env.CFLAG_PRODUCTION_RELEASE_HOLD !== false;
}
