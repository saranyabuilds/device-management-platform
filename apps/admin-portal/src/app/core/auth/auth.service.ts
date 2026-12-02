import { inject, Injectable } from '@angular/core';
import { Router } from '@angular/router';
import { HttpClient } from '@angular/common/http';
import { BehaviorSubject, Observable, tap } from 'rxjs';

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

  readonly authenticated$: Observable<boolean> = this.authenticatedSubject.asObservable();
  readonly currentUser$: Observable<AdminUser | null> = this.currentUserSubject.asObservable();

  isAuthenticated(): boolean {
    return this.authenticatedSubject.value;
  }

  hasPermission(permission: string): boolean {
    return this.currentUserSubject.value?.permissions.includes(permission) ?? false;
  }

  login(): void {
    this.http
      .post<LoginResponse>('http://localhost:8080/api/v1/auth/login', {
        email: 'admin@example.com',
        password: 'ChangeMe123!',
      })
      .subscribe({
        next: (response) => {
          const user: AdminUser = {
            displayName: response.user.displayName,
            email: response.user.email,
            roles: response.user.roles,
            permissions: response.user.permissions,
          };
          localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(user));
          localStorage.setItem('admin-portal.access-token', response.accessToken);
          localStorage.setItem('admin-portal.refresh-token', response.refreshToken);
          this.authenticatedSubject.next(true);
          this.currentUserSubject.next(user);
          void this.router.navigateByUrl('/dashboard');
        },
      });
  }

  logout(redirectToLogin = true): void {
    localStorage.removeItem(AUTH_STORAGE_KEY);
    localStorage.removeItem('admin-portal.access-token');
    localStorage.removeItem('admin-portal.refresh-token');
    this.authenticatedSubject.next(false);
    this.currentUserSubject.next(null);

    if (redirectToLogin) {
      void this.router.navigateByUrl('/login');
    }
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
