/** HTTP helpers for the end-to-end tests. Addresses and accounts match tools/e2e/compose.yaml. */

export const urls = {
  deviceApi: process.env['E2E_DEVICE_API_URL'] ?? 'http://127.0.0.1:18080',
  firmwareApi: process.env['E2E_FIRMWARE_API_URL'] ?? 'http://127.0.0.1:13001',
  telemetryApi: process.env['E2E_TELEMETRY_API_URL'] ?? 'http://127.0.0.1:13002',
  simulator: process.env['E2E_SIMULATOR_URL'] ?? 'http://127.0.0.1:13010',
};

export const accounts = {
  admin: { email: 'admin@example.com', password: 'E2e-Admin-Password-1' },
  operator: { email: 'operator@example.com', password: 'E2e-Operator-Password-1' },
  viewer: { email: 'viewer@example.com', password: 'E2e-Viewer-Password-1' },
};

export interface ApiResponse<T = unknown> {
  status: number;
  body: T;
}

export async function request<T = unknown>(
  method: string,
  url: string,
  options: { token?: string; json?: unknown; form?: FormData } = {},
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {};
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  let body: string | FormData | undefined;
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.json);
  } else if (options.form) {
    body = options.form;
  }
  const response = await fetch(url, { method, headers, body });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: keep the text.
  }
  return { status: response.status, body: parsed as T };
}

export async function signIn(account: { email: string; password: string }): Promise<string> {
  const response = await request<{ accessToken: string }>(
    'POST',
    `${urls.deviceApi}/api/v1/auth/login`,
    { json: account },
  );
  if (response.status !== 200) {
    throw new Error(`Sign-in as ${account.email} failed: ${response.status}`);
  }
  return response.body.accessToken;
}

/** Calls `probe` until it returns a value other than undefined, or fails after `timeoutMs`. */
export async function waitFor<T>(
  description: string,
  probe: () => Promise<T | undefined>,
  timeoutMs = 120_000,
  intervalMs = 2_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const reason = lastError instanceof Error ? `: ${lastError.message}` : '';
  throw new Error(`Timed out after ${timeoutMs / 1000}s waiting for ${description}${reason}`);
}

/**
 * Reads a server-sent event stream until `accept` returns a value for one of its data events,
 * then closes it. Pings and `unavailable` events are skipped.
 */
export async function nextEvent<T, R>(
  url: string,
  token: string,
  accept: (data: T) => R | undefined,
  timeoutMs = 30_000,
): Promise<R> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
      signal: abort.signal,
    });
    if (response.status !== 200 || !response.body) {
      throw new Error(`${url} answered ${response.status}`);
    }
    expectEventStream(response);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`${url} ended before the expected event`);
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        const lines = block.split('\n');
        if (lines.some((line) => line.startsWith('event:'))) continue;
        const data = lines
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (!data) continue;
        const result = accept(JSON.parse(data) as T);
        if (result !== undefined) return result;
      }
    }
  } catch (error) {
    if (abort.signal.aborted) throw new Error(`No matching event from ${url} in ${timeoutMs} ms`);
    throw error;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

function expectEventStream(response: Response): void {
  const type = response.headers.get('content-type') ?? '';
  if (!type.startsWith('text/event-stream')) throw new Error(`Not an event stream: ${type}`);
}
