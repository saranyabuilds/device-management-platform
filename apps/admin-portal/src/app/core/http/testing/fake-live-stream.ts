import { Observable, Subject } from 'rxjs';
import { LiveUpdate } from '../live-stream.service';

/** A LiveStreamService double: tests push updates to the page by path. */
export class FakeLiveStream {
  readonly open = new Map<string, Subject<LiveUpdate<unknown>>>();

  readonly watch = jest.fn(<T>(path: string): Observable<LiveUpdate<T>> => {
    const subject = new Subject<LiveUpdate<unknown>>();
    this.open.set(path, subject);
    return new Observable<LiveUpdate<T>>((subscriber) => {
      const subscription = subject.subscribe(subscriber as never);
      return () => {
        subscription.unsubscribe();
        if (this.open.get(path) === subject) this.open.delete(path);
      };
    });
  });

  push(path: string, value: unknown): void {
    this.stream(path).next({ kind: 'value', value });
  }

  fail(path: string): void {
    this.stream(path).next({ kind: 'unavailable' });
  }

  private stream(path: string): Subject<LiveUpdate<unknown>> {
    const subject = this.open.get(path);
    if (!subject) throw new Error(`No open stream for ${path}`);
    return subject;
  }
}
