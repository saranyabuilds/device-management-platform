import { AsyncLocalStorage } from 'async_hooks';
import { AuthenticatedUser } from './access-token';

/** Who made the current HTTP request, available anywhere it leads (services, audit). */
export interface RequestContext {
  readonly user: AuthenticatedUser | null;
  readonly ipAddress: string | null;
}

const storage = new AsyncLocalStorage<RequestContext>();

export const requestContext = {
  run<T>(context: RequestContext, callback: () => T): T {
    return storage.run(context, callback);
  },
  /** Undefined outside an HTTP request: the scheduler, MQTT acknowledgements, startup. */
  current(): RequestContext | undefined {
    return storage.getStore();
  },
};

/**
 * The actor to record for an action: the signed-in user's email, "anonymous" for an HTTP request
 * without a token, and "system" for work the service does on its own.
 */
export function currentActor(): string {
  const context = storage.getStore();
  if (!context) return 'system';
  return context.user?.email ?? 'anonymous';
}
