/**
 * Password policy shared by the wallet screens.
 *
 * Kept pure so the rules are unit-tested instead of being duplicated in the
 * create/import/change flows.
 */

export type PasswordStrength = 'weak' | 'ok' | 'strong';

/** Minimum accepted length for a new or changed wallet password. */
export const PASSWORD_MIN_LENGTH = 6;

/**
 * Rough strength for the live hint under the "new password" field. It does not
 * reject anything on its own: the minimum length is enforced separately so an
 * existing 6-character wallet keeps working.
 */
export function passwordStrength(password: string): PasswordStrength {
  if (!password) return 'weak';
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
  if (password.length >= 12 && classes >= 3) return 'strong';
  if (password.length >= 8 && classes >= 2) return 'ok';
  return 'weak';
}

/**
 * Validate a password change. Returns an i18n key for the first problem, or
 * null when the change may be submitted.
 *
 * The current password is verified by decrypting the stored wallet; this only
 * covers what can be checked locally before that expensive step.
 */
export function validatePasswordChange(
  current: string,
  next: string,
  confirm: string,
): string | null {
  if (!current) return 'keys.errEnterYourPassword';
  if (!next) return 'keys.errEnterPassword';
  if (next.length < PASSWORD_MIN_LENGTH) return 'keys.errShortPassword';
  if (next !== confirm) return 'keys.errMismatch';
  if (next === current) return 'keys.errSamePassword';
  return null;
}
