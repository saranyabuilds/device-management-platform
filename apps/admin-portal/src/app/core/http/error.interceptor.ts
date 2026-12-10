import { HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { catchError, switchMap, throwError } from 'rxjs';
import { AUTH_API_URL, AuthService } from '../auth/auth.service';
import { NotificationService } from '../notifications/notification.service';
import { SILENT_ERRORS } from './http-context';

export const apiErrorInterceptor: HttpInterceptorFn = (request, next) => {
  const authService = inject(AuthService);
  const notifications = inject(NotificationService);

  // Auth calls (login, logout, refresh) report their own errors; a 401 there means
  // bad credentials, not an expired session, so skip global handling.
  if (request.url.startsWith(`${AUTH_API_URL}/`)) {
    return next(request);
  }

  const sessionExpired = (error: unknown) => {
    notifications.showError('Your session has expired. Please sign in again.');
    authService.logout();
    return throwError(() => error);
  };

  const reportError = (error: unknown) => {
    if (request.context.get(SILENT_ERRORS)) {
      return throwError(() => error);
    }
    if (error instanceof HttpErrorResponse) {
      notifications.showError(messageForStatus(error.status));
    } else {
      notifications.showError('Something went wrong. Please try again.');
    }
    return throwError(() => error);
  };

  return next(request).pipe(
    catchError((error: unknown) => {
      if (!(error instanceof HttpErrorResponse) || error.status !== 401) {
        return reportError(error);
      }

      // Access tokens are short-lived: renew the session with the refresh token and retry once.
      // Only when the refresh itself is refused (e.g. the refresh token expired) sign out.
      return authService.refreshSession().pipe(
        catchError(() => sessionExpired(error)),
        switchMap((accessToken) =>
          next(request.clone({ setHeaders: { Authorization: `Bearer ${accessToken}` } })).pipe(
            catchError((retryError: unknown) =>
              retryError instanceof HttpErrorResponse && retryError.status === 401
                ? sessionExpired(retryError)
                : reportError(retryError),
            ),
          ),
        ),
      );
    }),
  );
};

const messageForStatus = (status: number): string => {
  switch (status) {
    case 0:
      return 'Unable to reach the server. Check your network connection.';
    case 403:
      return 'You do not have permission to perform this action.';
    case 404:
      return 'The requested resource was not found.';
    case 500:
      return 'The server encountered an error. Please try again later.';
    default:
      return 'The request could not be completed. Please try again.';
  }
};
