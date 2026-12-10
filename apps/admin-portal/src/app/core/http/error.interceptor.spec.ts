import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ApiService } from './api.service';
import { apiErrorInterceptor } from './error.interceptor';
import { AuthService } from '../auth/auth.service';
import { NotificationService } from '../notifications/notification.service';

describe('apiErrorInterceptor', () => {
  const authService = {
    logout: jest.fn(),
    refreshSession: jest.fn(),
  };
  const notifications = {
    showError: jest.fn(),
  };

  let apiService: ApiService;
  let httpTesting: HttpTestingController;

  beforeEach(() => {
    authService.logout.mockReset();
    authService.refreshSession.mockReset();
    notifications.showError.mockReset();

    TestBed.configureTestingModule({
      providers: [
        ApiService,
        provideHttpClient(withInterceptors([apiErrorInterceptor])),
        provideHttpClientTesting(),
        { provide: AuthService, useValue: authService },
        { provide: NotificationService, useValue: notifications },
      ],
    });

    apiService = TestBed.inject(ApiService);
    httpTesting = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpTesting.verify();
  });

  it('should notify and rethrow server errors', (done) => {
    apiService.get('devices').subscribe({
      error: (error: unknown) => {
        expect(error).toBeTruthy();
        expect(notifications.showError).toHaveBeenCalledWith(
          'The server encountered an error. Please try again later.',
        );
        done();
      },
    });

    httpTesting
      .expectOne('/api/v1/devices')
      .flush({ message: 'failed' }, { status: 500, statusText: 'Server Error' });
  });

  it('should rethrow without a message for silent background requests', (done) => {
    apiService.get('telemetry/summary', undefined, { silent: true }).subscribe({
      error: (error: unknown) => {
        expect(error).toBeTruthy();
        expect(notifications.showError).not.toHaveBeenCalled();
        done();
      },
    });

    httpTesting
      .expectOne('/api/v1/telemetry/summary')
      .flush({ message: 'failed' }, { status: 503, statusText: 'Unavailable' });
  });

  it('should renew an expired session and retry the request', (done) => {
    authService.refreshSession.mockReturnValue(of('new-access-token'));

    apiService.get<{ items: unknown[] }>('devices').subscribe({
      next: (body) => {
        expect(body).toEqual({ items: [] });
        expect(authService.logout).not.toHaveBeenCalled();
        expect(notifications.showError).not.toHaveBeenCalled();
        done();
      },
    });

    httpTesting
      .expectOne('/api/v1/devices')
      .flush({ message: 'expired' }, { status: 401, statusText: 'Unauthorized' });
    const retry = httpTesting.expectOne('/api/v1/devices');
    expect(retry.request.headers.get('Authorization')).toBe('Bearer new-access-token');
    retry.flush({ items: [] });
  });

  it('should logout when the session cannot be renewed', (done) => {
    authService.refreshSession.mockReturnValue(throwError(() => new Error('refresh refused')));

    apiService.get('devices').subscribe({
      error: () => {
        expect(notifications.showError).toHaveBeenCalledWith(
          'Your session has expired. Please sign in again.',
        );
        expect(authService.logout).toHaveBeenCalled();
        done();
      },
    });

    httpTesting
      .expectOne('/api/v1/devices')
      .flush({ message: 'unauthorized' }, { status: 401, statusText: 'Unauthorized' });
  });

  it('should leave failed sign-ins to the caller instead of treating them as expired sessions', (done) => {
    apiService.post('auth/login', { email: 'admin@example.com', password: 'wrong' }).subscribe({
      error: (error: unknown) => {
        expect(error).toBeTruthy();
        expect(notifications.showError).not.toHaveBeenCalled();
        expect(authService.logout).not.toHaveBeenCalled();
        done();
      },
    });

    httpTesting
      .expectOne('/api/v1/auth/login')
      .flush({ message: 'Invalid email or password' }, { status: 401, statusText: 'Unauthorized' });
  });
});
