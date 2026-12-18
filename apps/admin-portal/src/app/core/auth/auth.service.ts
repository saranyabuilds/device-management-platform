import { inject, Injectable } from '@angular/core';
import { Router } from '@angular/router';
import { HttpClient } from '@angular/common/http';
import {
  BehaviorSubject,
  catchError,
  EMPTY,
  finalize,
  map,
  Observable,
  of,
  shareReplay,
  tap,
  throwError,
} from 'rxjs';
import { environment } from '../../../environments/environment';

/** Base URL of the device-api auth endpoints (login, logout, refresh). */
export const AUTH_API_URL = `${environment.apiBaseUrl.replace(/\/$/, '')}/auth`;
const ACCESS_TOKEN_KEY = 'admin-portal.access-token';
const REFRESH_TOKEN_KEY = 'admin-portal.refresh-token';

export interface AdminUser {
  readonly displayName: string;
  readonly email: string;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
}

const AUTH_STORAGE_KEY = 'admin-portal.session';

interface LoginResponse {
  accessToken: string;
  refreshToken: string;
  user: {
    displayName: string;
    email: string;
    roles: readonly string[];
    permissions: readonly string[];
  };
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly router = inject(Router);
  private readonly http = inject(HttpClient);
  private readonly currentUserSubject = new BehaviorSubject<AdminUser | null>(
    this.readStoredUser(),
  );
  private readonly authenticatedSubject = new BehaviorSubject<boolean>(
    this.currentUserSubject.value !== null,
  );

  /** The refresh in flight, shared so parallel 401s trigger only one refresh. */
  private refreshInFlight: Observable<string> | null = null;

  readonly authenticated$: Observable<boolean> = this.authenticatedSubject.asObservable();
  readonly currentUser$: Observable<AdminUser | null> = this.currentUserSubject.asObservable();

  isAuthenticated(): boolean {
    return this.authenticatedSubject.value;
  }

  hasPermission(permission: string): boolean {
    return this.currentUserSubject.value?.permissions.includes(permission) ?? false;
  }

  /**
   * Authenticates against device-api. Emits the signed-in user on success and
   * navigates to the dashboard; errors are passed to the caller to display.
   */
  login(email: string, password: string): Observable<AdminUser> {
    return this.http
      .post<LoginResponse>(`${AUTH_API_URL}/login`, { email: email.trim(), password })
      .pipe(
        map((response) => {
          const user: AdminUser = {
            displayName: response.user.displayName,
            email: response.user.email,
            roles: response.user.roles,
            permissions: response.user.permissions,
          };
          this.storeSession(response);
          return user;
        }),
        tap(() => void this.router.navigateByUrl('/dashboard')),
      );
  }

  /**
   * Exchange the refresh token for a new access token (device-api access tokens last
   * 15 minutes). The refresh token is single-use, so concurrent callers share one request.
   * Emits the new access token; errors when there is no session or the refresh is refused.
   */
  refreshSession(): Observable<string> {
    if (this.refreshInFlight) return this.refreshInFlight;

    const refreshToken = localStorage.getItem(REFRESH_TOKEN_KEY);
    if (!refreshToken) {
      return throwError(() => new Error('No refresh token'));
    }

    this.refreshInFlight = this.http
      .post<LoginResponse>(`${AUTH_API_URL}/refresh`, { refreshToken })
      .pipe(
        map((response) => {
          this.storeSession(response);
          return response.accessToken;
        }),
        finalize(() => (this.refreshInFlight = null)),
        shareReplay({ bufferSize: 1, refCount: false }),
      );
    return this.refreshInFlight;
  }

  /** Whether device-api offers single sign-on, and through which provider. */
  singleSignOn(): Observable<{ enabled: boolean; name?: string }> {
    return this.http
      .get<{ enabled: boolean; name?: string }>(`${AUTH_API_URL}/sso`)
      .pipe(catchError(() => of({ enabled: false })));
  }

  /** Sends the browser to the identity provider; it comes back to /login#sso=…. */
  startSingleSignOn(): void {
    window.location.assign(`${AUTH_API_URL}/sso/start`);
  }

  /**
   * Turns the short-lived token device-api hands over after single sign-on into a session, then
   * opens the dashboard.
   */
  completeSingleSignOn(handOffToken: string): Observable<AdminUser | null> {
    return this.http
      .post<LoginResponse>(`${AUTH_API_URL}/refresh`, { refreshToken: handOffToken })
      .pipe(
        tap((response) => this.storeSession(response)),
        map(() => this.currentUserSubject.value),
        tap(() => void this.router.navigateByUrl('/dashboard')),
      );
  }

  logout(redirectToLogin = true): void {
    const refreshToken = localStorage.getItem(REFRESH_TOKEN_KEY);
    if (refreshToken) {
      // Revoke the refresh token server-side; local sign-out must not depend on it.
      this.http
        .post<void>(`${AUTH_API_URL}/logout`, { refreshToken })
        .pipe(catchError(() => EMPTY))
        .subscribe();
    }

    localStorage.removeItem(AUTH_STORAGE_KEY);
    localStorage.removeItem(ACCESS_TOKEN_KEY);
    localStorage.removeItem(REFRESH_TOKEN_KEY);
    this.authenticatedSubject.next(false);
    this.currentUserSubject.next(null);

    if (redirectToLogin) {
      void this.router.navigateByUrl('/login');
    }
  }

  /**
   * Changes the signed-in user's password. device-api ends all their sessions and returns
   * new tokens for this one.
   */
  changePassword(currentPassword: string, newPassword: string): Observable<void> {
    return this.http
      .post<LoginResponse>(`${AUTH_API_URL}/password`, { currentPassword, newPassword })
      .pipe(
        tap((response) => this.storeSession(response)),
        map(() => undefined),
      );
  }

  private storeSession(response: LoginResponse): void {
    localStorage.setItem(ACCESS_TOKEN_KEY, response.accessToken);
    localStorage.setItem(REFRESH_TOKEN_KEY, response.refreshToken);
    if (response.user) {
      const user: AdminUser = {
        displayName: response.user.displayName,
        email: response.user.email,
        roles: response.user.roles,
        permissions: response.user.permissions,
      };
      localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(user));
      this.currentUserSubject.next(user);
    }
    this.authenticatedSubject.next(true);
  }

  private readStoredUser(): AdminUser | null {
    const storedSession = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!storedSession) {
      return null;
    }

    try {
      return JSON.parse(storedSession) as AdminUser;
    } catch {
      localStorage.removeItem(AUTH_STORAGE_KEY);
      return null;
    }
  }
}
