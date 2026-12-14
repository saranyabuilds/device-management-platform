import { HttpClient, HttpContext, HttpParams, HttpResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '../../../environments/environment';
import { SILENT_ERRORS } from './http-context';

export type ApiQueryParams = Record<
  string,
  string | number | boolean | readonly (string | number | boolean)[]
>;

@Injectable({ providedIn: 'root' })
export class ApiService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = environment.apiBaseUrl.replace(/\/$/, '');

  /**
   * `options.silent`: for background polling; a failure shows no error message, because the
   * page reports it itself.
   */
  get<TResponse>(
    path: string,
    params?: ApiQueryParams,
    options?: { readonly silent?: boolean },
  ): Observable<TResponse> {
    return this.http.get<TResponse>(this.url(path), {
      params: this.params(params),
      context: new HttpContext().set(SILENT_ERRORS, options?.silent ?? false),
    });
  }

  download(path: string, params?: ApiQueryParams): Observable<Blob> {
    return this.http.get(this.url(path), {
      params: this.params(params),
      responseType: 'blob',
    });
  }

  /** A file download that also returns the response headers (file name, flags). */
  downloadWithHeaders(path: string, params?: ApiQueryParams): Observable<HttpResponse<Blob>> {
    return this.http.get(this.url(path), {
      params: this.params(params),
      responseType: 'blob',
      observe: 'response',
    });
  }

  post<TRequest, TResponse>(path: string, body: TRequest): Observable<TResponse> {
    return this.http.post<TResponse>(this.url(path), body);
  }

  put<TRequest, TResponse>(path: string, body: TRequest): Observable<TResponse> {
    return this.http.put<TResponse>(this.url(path), body);
  }

  patch<TRequest, TResponse>(path: string, body: TRequest): Observable<TResponse> {
    return this.http.patch<TResponse>(this.url(path), body);
  }

  delete<TResponse>(path: string): Observable<TResponse> {
    return this.http.delete<TResponse>(this.url(path));
  }

  private url(path: string): string {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    return `${this.baseUrl}${normalizedPath}`;
  }

  private params(params?: ApiQueryParams): HttpParams {
    let httpParams = new HttpParams();

    for (const [key, value] of Object.entries(params ?? {})) {
      if (Array.isArray(value)) {
        for (const item of value) {
          httpParams = httpParams.append(key, String(item));
        }
      } else {
        httpParams = httpParams.set(key, String(value));
      }
    }

    return httpParams;
  }

  getFirmwareCatalog<TResponse>(): Observable<TResponse> {
    return this.get<TResponse>('firmware/catalog');
  }

  uploadFirmware<TResponse>(formData: FormData): Observable<TResponse> {
    return this.http.post<TResponse>(`${this.baseUrl}/firmware/upload`, formData);
  }

  approveFirmware<TResponse>(firmwareId: string): Observable<TResponse> {
    return this.patch<unknown, TResponse>(`firmware/${firmwareId}/approve`, {});
  }

  verifyFirmware<TResponse>(firmwareId: string): Observable<TResponse> {
    return this.get<TResponse>(`firmware/${firmwareId}/verify`);
  }

  getFirmwareDownloadUrl(firmwareId: string): Observable<{ url: string }> {
    return this.get<{ url: string }>(`firmware/${firmwareId}/download-url`);
  }

  getSigningKeyInfo<TResponse>(): Observable<TResponse> {
    return this.get<TResponse>('firmware/signing-key');
  }

  rotateSigningKey<TResponse>(): Observable<TResponse> {
    return this.post<unknown, TResponse>('firmware/signing-key/rotate', {});
  }
}
