/**
 * Delivery of one-time authentication secrets (2FA codes, password-reset tokens).
 *
 * Secrets are NEVER returned in API responses outside explicit development mode.
 * Supported channels:
 *   - development mode (NODE_ENV=development|test): the secret is echoed to the client
 *     so the demo login screen can auto-fill it.
 *   - AUTH_CODE_DELIVERY=console: the secret is written to the server log, for on-prem
 *     installs where an operator relays it to the staff member.
 * Any other configuration has no delivery channel, and callers must fail closed.
 */

export function isDevAuthMode(): boolean {
  const env = String(process.env.NODE_ENV || '').toLowerCase();
  return env === 'development' || env === 'test';
}

export function hasAuthDeliveryChannel(): boolean {
  return isDevAuthMode() || String(process.env.AUTH_CODE_DELIVERY || '').toLowerCase() === 'console';
}

export function deliverAuthSecret(opts: { email: string; purpose: '2fa' | 'password_reset'; secret: string }): boolean {
  const mode = String(process.env.AUTH_CODE_DELIVERY || '').toLowerCase();
  if (mode === 'console') {
    const [local, domain] = opts.email.split('@');
    const masked = `${local.slice(0, 2)}***@${domain || ''}`;
    console.log(`[Clinic360][auth-delivery] ${opts.purpose} for ${masked}: ${opts.secret}`);
    return true;
  }
  return isDevAuthMode();
}

export function demoAccountsVisible(): boolean {
  if (process.env.SEED_DEMO === 'false') return false;
  return isDevAuthMode() || process.env.SEED_DEMO === 'true';
}
