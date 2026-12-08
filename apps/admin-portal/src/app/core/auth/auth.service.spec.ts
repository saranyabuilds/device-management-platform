import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { AuthService } from './auth.service';

describe('AuthService', () => {
  const router = {
    navigateByUrl: jest.fn(),
  };
  let httpTesting: HttpTestingController;

  const loginResponse = {
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    user: {
      displayName: 'Viewer',
      email: 'viewer@example.com',
      roles: ['VIEWER'],
      permissions: ['DEVICE_READ'],
    },
  };

  function loginAndFlush(service: AuthService): void {
    service.login(' viewer@example.com ', 'Secret123!').subscribe();
    const request = httpTesting.expectOne('/api/v1/auth/login');
    request.flush(loginResponse);
  }

  beforeEach(() => {
    localStorage.clear();
    router.navigateByUrl.mockClear();

    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: Router, useValue: router },
      ],
    });
    httpTesting = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpTesting.verify();
  });

  it('should start unauthenticated when no stored session exists', () => {
    const service = TestBed.inject(AuthService);

    expect(service.isAuthenticated()).toBe(false);
  });

  it('should send the entered credentials and store the returned session', () => {
    const service = TestBed.inject(AuthService);

    service.login(' viewer@example.com ', 'Secret123!').subscribe();
    const request = httpTesting.expectOne('/api/v1/auth/login');
    expect(request.request.method).toBe('POST');
    expect(request.request.body).toEqual({ email: 'viewer@example.com', password: 'Secret123!' });
    request.flush(loginResponse);

    expect(service.isAuthenticated()).toBe(true);
    expect(service.hasPermission('DEVICE_READ')).toBe(true);
    expect(service.hasPermission('ROLE_MANAGE')).toBe(false);
    expect(localStorage.getItem('admin-portal.access-token')).toBe('access-token');
    expect(router.navigateByUrl).toHaveBeenCalledWith('/dashboard');
  });

  it('should surface invalid credentials without signing in', () => {
    const service = TestBed.inject(AuthService);
    const onError = jest.fn();

    service.login('viewer@example.com', 'wrong').subscribe({ error: onError });
    httpTesting
      .expectOne('/api/v1/auth/login')
      .flush({ message: 'Invalid email or password' }, { status: 401, statusText: 'Unauthorized' });

    expect(onError).toHaveBeenCalled();
    expect(service.isAuthenticated()).toBe(false);
    expect(localStorage.getItem('admin-portal.session')).toBeNull();
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('should revoke the refresh token and clear state on logout', () => {
    const service = TestBed.inject(AuthService);
    loginAndFlush(service);

    service.logout();

    const revoke = httpTesting.expectOne('/api/v1/auth/logout');
    expect(revoke.request.body).toEqual({ refreshToken: 'refresh-token' });
    revoke.flush(null, { status: 204, statusText: 'No Content' });

    expect(service.isAuthenticated()).toBe(false);
    expect(localStorage.getItem('admin-portal.session')).toBeNull();
    expect(localStorage.getItem('admin-portal.refresh-token')).toBeNull();
    expect(router.navigateByUrl).toHaveBeenLastCalledWith('/login');
  });

  it('should still sign out locally when server-side revocation fails', () => {
    const service = TestBed.inject(AuthService);
    loginAndFlush(service);

    service.logout();
    httpTesting.expectOne('/api/v1/auth/logout').error(new ProgressEvent('network'));

    expect(service.isAuthenticated()).toBe(false);
    expect(router.navigateByUrl).toHaveBeenLastCalledWith('/login');
  });

  it('should renew the session once for concurrent callers and store the rotated tokens', () => {
    const service = TestBed.inject(AuthService);
    loginAndFlush(service);
    const tokens: string[] = [];

    service.refreshSession().subscribe((token) => tokens.push(token));
    service.refreshSession().subscribe((token) => tokens.push(token));

    const request = httpTesting.expectOne('/api/v1/auth/refresh');
    expect(request.request.body).toEqual({ refreshToken: 'refresh-token' });
    request.flush({ ...loginResponse, accessToken: 'access-2', refreshToken: 'refresh-2' });

    expect(tokens).toEqual(['access-2', 'access-2']);
    expect(localStorage.getItem('admin-portal.access-token')).toBe('access-2');
    expect(localStorage.getItem('admin-portal.refresh-token')).toBe('refresh-2');
  });
});
