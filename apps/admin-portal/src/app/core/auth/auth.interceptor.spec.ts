import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { authInterceptor } from './auth.interceptor';

describe('authInterceptor', () => {
  let http: HttpClient;
  let httpTesting: HttpTestingController;

  beforeEach(() => {
    localStorage.setItem('admin-portal.access-token', 'access-token');
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpClient);
    httpTesting = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpTesting.verify();
    localStorage.clear();
  });

  it('adds the access token to API requests', () => {
    http.get('/api/v1/devices').subscribe();
    const request = httpTesting.expectOne('/api/v1/devices');
    expect(request.request.headers.get('Authorization')).toBe('Bearer access-token');
    request.flush({});
  });

  it('sends the access token for a password change, which needs a signed-in user', () => {
    http.post('/api/v1/auth/password', {}).subscribe();
    const request = httpTesting.expectOne('/api/v1/auth/password');
    expect(request.request.headers.get('Authorization')).toBe('Bearer access-token');
    request.flush({});
  });

  it('does not send the (possibly expired) access token to sign-in and refresh', () => {
    http.post('/api/v1/auth/refresh', { refreshToken: 'r' }).subscribe();
    const request = httpTesting.expectOne('/api/v1/auth/refresh');
    expect(request.request.headers.has('Authorization')).toBe(false);
    request.flush({});
  });
});
