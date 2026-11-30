const LEGACY_TOKEN_KEY = 'clinic360_token';
let memoryToken: string | null = null;

try {
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.removeItem(LEGACY_TOKEN_KEY);
  }
} catch {
  // ignore storage access errors
}

export function getAuthToken(): string | null {
  return memoryToken;
}

export function setAuthToken(token: string | null): void {
  memoryToken = token || null;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(LEGACY_TOKEN_KEY);
    }
  } catch {
    // ignore storage access errors
  }
}

export class ApiError extends Error {
  status: number;
  data?: Record<string, unknown>;
  constructor(status: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true }
    );
  });
}

function isTransientHtmlOrGateway(status: number, contentType: string, rawText: string): boolean {
  if (status === 502 || status === 503 || status === 504) return true;
  const trimmed = rawText.trimStart();
  return (
    contentType.includes('text/html') ||
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<!DOCTYPE') ||
    trimmed.startsWith('<html')
  );
}

export async function apiFetch<T = unknown>(url: string, options: RequestInit = {}): Promise<T> {
  const token = getAuthToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(url, {
      ...options,
      credentials: options.credentials ?? 'include',
      headers,
    });
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const rawText = res.status === 204 ? '' : await res.text();

    let data: Record<string, unknown> | null = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        data = null;
      }
    } else if (res.ok) {
      data = {};
    }

    if (data === null) {
      if (attempt < maxAttempts && isTransientHtmlOrGateway(res.status, contentType, rawText)) {
        await sleep(attempt === 1 ? 350 : 750, options.signal);
        continue;
      }
      if (res.ok) {
        throw new ApiError(res.status, 'Server returned a non-JSON response while loading. Please retry.');
      }
      throw new ApiError(res.status, `Server error (${res.status}). Please retry in a moment.`);
    }

    if (!res.ok) {
      const errMsg = typeof data.error === 'string' ? data.error : `Request failed (${res.status})`;
      throw new ApiError(res.status, errMsg, data);
    }

    return data as T;
  }

  throw new ApiError(503, 'Server did not return a valid JSON response. Please retry.');
}
