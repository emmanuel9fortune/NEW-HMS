const apiBase = new URL('/api/', window.location.origin);

export async function api<T>(url: string, options: RequestInit = {}): Promise<T> {
  const path = url.replace(/^\/+/, '');
  const response = await fetch(new URL(path, apiBase), {
    ...options,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...options.headers },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Request failed (${response.status})`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}
