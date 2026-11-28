import { describe, expect, it } from 'vitest';
import {
  PASSWORD_MIN_LENGTH,
  passwordStrength,
  validatePasswordChange,
} from '../passwordPolicy';

describe('passwordPolicy', () => {
  it('scores an empty/short password as weak', () => {
    expect(passwordStrength('')).toBe('weak');
    expect(passwordStrength('abc')).toBe('weak');
    expect(passwordStrength('abcdefgh')).toBe('weak'); // one class only
  });

  it('scores a reasonable password as ok and a long mixed one as strong', () => {
    expect(passwordStrength('abcdefg1')).toBe('ok');
    expect(passwordStrength('Abcdefg1')).toBe('ok');
    expect(passwordStrength('Abcdefgh1!xy')).toBe('strong');
  });

  it('accepts a valid change', () => {
    expect(validatePasswordChange('old-pass', 'new-pass-1', 'new-pass-1')).toBeNull();
  });

  it('requires the current password', () => {
    expect(validatePasswordChange('', 'new-pass-1', 'new-pass-1')).toBe('keys.errEnterYourPassword');
  });

  it('requires a new password of the minimum length', () => {
    expect(validatePasswordChange('old-pass', '', '')).toBe('keys.errEnterPassword');
    expect(validatePasswordChange('old-pass', 'short', 'short')).toBe('keys.errShortPassword');
    expect(PASSWORD_MIN_LENGTH).toBe(6);
  });

  it('requires confirmation to match', () => {
    expect(validatePasswordChange('old-pass', 'new-pass-1', 'new-pass-2')).toBe('keys.errMismatch');
  });

  it('refuses reusing the current password', () => {
    expect(validatePasswordChange('same-pass', 'same-pass', 'same-pass')).toBe('keys.errSamePassword');
  });
});
