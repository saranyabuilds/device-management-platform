export const environment = {
  production: true,
  // Served from the same address as the portal; the reverse proxy routes each /api/v1 path to
  // the service that owns it (see deploy/gcp/Caddyfile).
  apiBaseUrl: '/api/v1',
  /** Shown as a badge in the top bar; the production build is the hosted demo. */
  environmentName: 'Demo',
} as const;
