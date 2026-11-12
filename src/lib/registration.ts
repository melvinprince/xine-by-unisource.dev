// ============================================================
// Xine — Registration policy
//
// REGISTRATION_MODE controls self-service sign-up:
//   closed      (default) no sign-ups; /api/auth/register returns 403
//   invite_only sign-up only with a valid, unexpired, single-use invite token
//   open        anyone may sign up; an invite token, if presented, is claimed
//
// Bootstrap: when the users table is empty, the first registration is always
// allowed and becomes the platform admin, so a fresh self-hosted install can
// be set up without changing the mode.
// ============================================================

export type RegistrationMode = "closed" | "invite_only" | "open";

export function getRegistrationMode(): RegistrationMode {
  const raw = (process.env.REGISTRATION_MODE || "").trim().toLowerCase().replace("-", "_");
  if (raw === "open" || raw === "invite_only") return raw;
  return "closed";
}
