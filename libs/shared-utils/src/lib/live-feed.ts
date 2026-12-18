import {
  catchError,
  distinctUntilChanged,
  exhaustMap,
  finalize,
  from,
  interval,
  map,
  merge,
  Observable,
  of,
  shareReplay,
  takeUntil,
  timer,
} from 'rxjs';

/** One server-sent event, in the shape NestJS's @Sse() writes. */
export interface LiveEvent {
  readonly data: string;
  readonly type?: string;
}

export interface LiveFeedOptions {
  /** How often the feed reloads its value while anyone is listening. */
  readonly intervalMs?: number;
  /** A stream ends after this long; the client reconnects, and its access is checked again. */
  readonly maxDurationMs?: number;
  /** A `ping` event this often keeps proxies from closing a quiet connection. */
  readonly keepAliveMs?: number;
}

const UNAVAILABLE = '\u0000unavailable';

/**
 * Pushes a value to every listener when it changes. While at least one stream is open, the
 * value is reloaded every `intervalMs` (one load per copy of the service, however many
 * browsers listen) and sent only when it differs from the last one sent. Because the load
 * reads the shared database, a change made by any copy of the service reaches every listener.
 *
 * Events: the JSON value with no event type; `unavailable` when a load fails (the value
 * shown is then out of date); `ping` to keep the connection open.
 */
export class LiveFeed<T> {
  private readonly values: Observable<string>;

  constructor(
    load: () => Promise<T>,
    private readonly options: LiveFeedOptions = {},
    onIdle?: () => void,
  ) {
    this.values = timer(0, options.intervalMs ?? 2_000).pipe(
      exhaustMap(() =>
        from(load()).pipe(
          map((value) => JSON.stringify(value)),
          catchError(() => of(UNAVAILABLE)),
        ),
      ),
      distinctUntilChanged(),
      finalize(() => onIdle?.()),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
  }

  stream(): Observable<LiveEvent> {
    const events = this.values.pipe(
      map(
        (data): LiveEvent => (data === UNAVAILABLE ? { type: 'unavailable', data: '' } : { data }),
      ),
    );
    const pings = interval(this.options.keepAliveMs ?? 15_000).pipe(
      map((): LiveEvent => ({ type: 'ping', data: '' })),
    );
    return merge(events, pings).pipe(takeUntil(timer(this.options.maxDurationMs ?? 300_000)));
  }
}

/** One LiveFeed per key (for example a campaign ID), dropped when its last listener leaves. */
export class LiveFeeds<T> {
  private readonly feeds = new Map<string, LiveFeed<T>>();

  constructor(
    private readonly load: (key: string) => Promise<T>,
    private readonly options: LiveFeedOptions = {},
  ) {}

  stream(key: string): Observable<LiveEvent> {
    let feed = this.feeds.get(key);
    if (!feed) {
      feed = new LiveFeed(
        () => this.load(key),
        this.options,
        () => this.feeds.delete(key),
      );
      this.feeds.set(key, feed);
    }
    return feed.stream();
  }

  /** Keys with at least one feed (for tests). */
  get size(): number {
    return this.feeds.size;
  }
}
