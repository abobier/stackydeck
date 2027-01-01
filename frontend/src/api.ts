import type { Locale } from './i18n';

export const AUTH_REQUIRED_EVENT = 'stackydeck:auth-required';

export async function apiRequest<T>(
  path: string,
  options?: RequestInit
): Promise<T> {
  const res = await fetch(path, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(options?.headers ?? {}),
    },
    ...options,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const isAuthEndpoint =
      path.startsWith('/api/auth/login') || path.startsWith('/api/auth/setup');
    if (
      !isAuthEndpoint &&
      (res.status === 401 ||
        data?.error === 'Authentication required.' ||
        data?.error === 'Not authenticated.')
    ) {
      window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT));
    }
    throw new Error(data.error || `HTTP error ${res.status}`);
  }
  return data as T;
}

export function parseNdjsonLines<T>(
  buffer: string,
  flush = false
): { events: T[]; rest: string } {
  const events: T[] = [];
  const parts = buffer.split('\n');
  const rest = flush ? '' : (parts.pop() ?? '');

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed) as T);
    } catch {
      // ignore malformed trailing fragments
    }
  }
  return { events, rest };
}

export async function streamNdjsonRequest<T>(
  path: string,
  options: RequestInit | undefined,
  onEvent: (event: T) => void
): Promise<void> {
  const res = await fetch(path, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(options?.headers ?? {}),
    },
    ...options,
  });

  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const isAuthEndpoint =
      path.startsWith('/api/auth/login') || path.startsWith('/api/auth/setup');
    if (
      !isAuthEndpoint &&
      (res.status === 401 ||
        data?.error === 'Authentication required.' ||
        data?.error === 'Not authenticated.')
    ) {
      window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT));
    }
    throw new Error(data.error || `HTTP error ${res.status}`);
  }

  if (!res.body) {
    const text = await res.text();
    const { events } = parseNdjsonLines<T>(text, true);
    for (const ev of events) {
      onEvent(ev);
    }
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const { events, rest } = parseNdjsonLines<T>(buffer, false);
      buffer = rest;
      for (const ev of events) {
        onEvent(ev);
      }
    }
    buffer += decoder.decode();
    const { events } = parseNdjsonLines<T>(buffer, true);
    for (const ev of events) {
      onEvent(ev);
    }
  } finally {
    reader.releaseLock();
  }
}

export function wsUrl(path: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${path}`;
}

export function formatBytes(
  bytes: number,
  locale: Locale = 'en',
  decimals = 1
): string {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024;
  const units =
    locale === 'fr' ? ['o', 'Ko', 'Mo', 'Go', 'To'] : ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), units.length - 1);
  return `${(bytes / Math.pow(k, i)).toFixed(decimals)} ${units[i]}`;
}

export function formatBps(bps: number, locale: Locale = 'en'): string {
  return `${formatBytes(bps, locale)}/s`;
}

export function formatUptime(secs: number, locale: Locale = 'en'): string {
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const dayUnit =
    locale === 'fr' ? 'j' : locale === 'de' ? 'T' : locale === 'it' ? 'g' : 'd';
  if (d > 0) return `${d}${dayUnit} ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}
