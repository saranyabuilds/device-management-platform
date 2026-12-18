import { inject, Injectable } from '@angular/core';
import { firstValueFrom, Observable } from 'rxjs';
import { environment } from '../../../environments/environment';
import { AuthService } from '../auth/auth.service';

/** What a live stream delivers: a new value, or word that the values shown are out of date. */
export type LiveUpdate<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'unavailable' };

export interface ServerSentEvent {
  readonly type?: string;
  readonly data: string;
}

const ACCESS_TOKEN_KEY = 'admin-portal.access-token';
const MAX_BACKOFF_MS = 30_000;

/**
 * Reads the server-sent event streams of firmware-api and telemetry-api. It uses fetch rather
 * than EventSource, which cannot send the Authorization header. The stream reconnects by
 * itself: at once when the server ends it (every few minutes, so access is checked again),
 * after a growing pause when the connection fails, and with a renewed token after a 401.
 */
@Injectable({ providedIn: 'root' })
export class LiveStreamService {
  private readonly auth = inject(AuthService);
  private readonly baseUrl = environment.apiBaseUrl.replace(/\/$/, '');

  watch<T>(path: string): Observable<LiveUpdate<T>> {
    const url = `${this.baseUrl}/${path.replace(/^\//, '')}`;
    return new Observable<LiveUpdate<T>>((subscriber) => {
      const abort = new AbortController();
      let failures = 0;

      const connect = async (): Promise<void> => {
        while (!abort.signal.aborted) {
          try {
            const response = await this.open(url, abort.signal);
            if (response.status === 401) {
              // The access token expired: renew it once; a refused refresh ends the session.
              await firstValueFrom(this.auth.refreshSession()).catch(() => {
                this.auth.logout();
                throw new Error('Session expired');
              });
              continue;
            }
            if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
            failures = 0;
            await readEvents(response.body, (event) => {
              if (event.type === undefined || event.type === 'message') {
                subscriber.next({ kind: 'value', value: JSON.parse(event.data) as T });
              } else if (event.type === 'unavailable') {
                subscriber.next({ kind: 'unavailable' });
              }
            });
          } catch (error) {
            if (abort.signal.aborted) return;
            if ((error as Error).message === 'Session expired') {
              subscriber.complete();
              return;
            }
            subscriber.next({ kind: 'unavailable' });
            failures += 1;
            await delay(Math.min(1_000 * 2 ** (failures - 1), MAX_BACKOFF_MS), abort.signal);
          }
        }
      };

      void connect();
      return () => abort.abort();
    });
  }

  private open(url: string, signal: AbortSignal): Promise<Response> {
    const token = localStorage.getItem(ACCESS_TOKEN_KEY);
    return fetch(url, {
      signal,
      cache: 'no-store',
      headers: {
        Accept: 'text/event-stream',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
  }
}

/** Calls onEvent for each complete event in the stream, until the stream ends. */
export async function readEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: ServerSentEvent) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    const parsed = parseEvents(buffer);
    buffer = parsed.rest;
    parsed.events.forEach(onEvent);
  }
}

/** Splits text into complete events (a blank line ends each) and the incomplete rest. */
export function parseEvents(text: string): { events: ServerSentEvent[]; rest: string } {
  const blocks = text.replace(/\r\n?/g, '\n').split('\n\n');
  const rest = blocks.pop() ?? '';
  const events: ServerSentEvent[] = [];
  for (const block of blocks) {
    let type: string | undefined;
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') type = value;
      else if (field === 'data') data.push(value);
    }
    if (type !== undefined || data.length > 0) events.push({ type, data: data.join('\n') });
  }
  return { events, rest };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
