import { HttpInterceptorFn } from '@angular/common/http';
import { AUTH_API_URL } from './auth.service';

/** Sign-in, refresh and sign-out work without the access token. */
const WITHOUT_TOKEN = ['login', 'refresh', 'logout'].map((path) => `${AUTH_API_URL}/${path}`);

export const authInterceptor: HttpInterceptorFn = (request, next) => {
  const accessToken = localStorage.getItem('admin-portal.access-token');
  // device-api rejects a request carrying an expired token, so sending one with a refresh
  // would make the session refresh fail.
  if (!accessToken || WITHOUT_TOKEN.includes(request.url)) return next(request);

  return next(
    request.clone({
      setHeaders: { Authorization: `Bearer ${accessToken}` },
    }),
  );
};
