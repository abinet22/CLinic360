// Clinic currency for on-screen amounts. Loaded once from public settings at startup;
// Ethiopian birr is the default until the clinic changes it in Billing Settings.
let symbol = 'Br';
let code = 'ETB';

export function cur(): string {
  // Letter symbols (Br, ETB) read better with a space before the amount.
  return /[A-Za-z]$/.test(symbol) ? `${symbol} ` : symbol;
}

export function currencyCode(): string {
  return code;
}

export function money(n: unknown): string {
  return `${cur()}${Number(n || 0).toFixed(2)}`;
}

export async function loadCurrency(): Promise<void> {
  try {
    const res = await fetch('/api/settings/public', { credentials: 'include' });
    if (!res.ok) return;
    const j = (await res.json()) as { currencySymbol?: string; currencyCode?: string };
    if (j.currencySymbol) symbol = j.currencySymbol;
    if (j.currencyCode) code = j.currencyCode;
  } catch {
    // keep defaults
  }
}
