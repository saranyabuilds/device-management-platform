import { HttpInterceptorFn } from '@angular/common/http';
import { AUTH_API_URL } from './auth.service';

export const authInterceptor: HttpInterceptorFn = (request, next) => {
  const accessToken = localStorage.getItem('admin-portal.access-token');
  // Sign-in, refresh and sign-out do not need the access token, and device-api rejects a
  // request carrying an expired one, so sending it would make the session refresh fail.
  if (!accessToken || request.url.startsWith(`${AUTH_API_URL}/`)) return next(request);

  return next(
    request.clone({
      setHeaders: { Authorization: `Bearer ${accessToken}` },
    }),
  );
};
