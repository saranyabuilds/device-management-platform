import { firstValueFrom, take, toArray } from 'rxjs';
import { LiveFeed, LiveFeeds } from './live-feed';

describe('LiveFeed', () => {
  it('sends a value only when it changes, and shares one load among listeners', async () => {
    const values = [1, 1, 2, 2, 3];
    let loads = 0;
    const feed = new LiveFeed(async () => ({ n: values[Math.min(loads++, values.length - 1)] }), {
      intervalMs: 5,
    });

    const [first, second] = await Promise.all([
      firstValueFrom(feed.stream().pipe(take(3), toArray())),
      firstValueFrom(feed.stream().pipe(take(1), toArray())),
    ]);

    expect(first.map((event) => event.data)).toEqual(['{"n":1}', '{"n":2}', '{"n":3}']);
    expect(second.map((event) => event.data)).toEqual(['{"n":1}']);
    expect(loads).toBeLessThanOrEqual(values.length + 2);
  });

  it('reports a failed load as unavailable, then recovers', async () => {
    let call = 0;
    const feed = new LiveFeed(
      async () => {
        call += 1;
        if (call === 2) throw new Error('database down');
        return { ok: call };
      },
      { intervalMs: 5 },
    );

    const events = await firstValueFrom(feed.stream().pipe(take(3), toArray()));

    expect(events).toEqual([
      { data: '{"ok":1}' },
      { type: 'unavailable', data: '' },
      { data: '{"ok":3}' },
    ]);
  });

  it('sends pings and ends after the maximum duration', async () => {
    const feed = new LiveFeed(async () => 'same', {
      intervalMs: 5,
      keepAliveMs: 10,
      maxDurationMs: 45,
    });

    const events = await firstValueFrom(feed.stream().pipe(toArray()));

    expect(events[0]).toEqual({ data: '"same"' });
    expect(events.filter((event) => event.type === 'ping').length).toBeGreaterThanOrEqual(2);
  });
});

describe('LiveFeeds', () => {
  it('keeps a feed per key and drops it when its last listener leaves', async () => {
    const feeds = new LiveFeeds(async (key) => `value of ${key}`, { intervalMs: 5 });

    const subscription = feeds.stream('a').subscribe();
    expect(feeds.size).toBe(1);
    const [event] = await firstValueFrom(feeds.stream('b').pipe(take(1), toArray()));
    expect(event.data).toBe('"value of b"');
    subscription.unsubscribe();

    expect(feeds.size).toBe(0);
  });
});
