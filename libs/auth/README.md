# auth

Access control for the NestJS services (firmware-api, telemetry-api). They trust the HS256 access
tokens that device-api issues, signed with the shared `JWT_SECRET`.

Import `AccessControlModule` once in the service's root module. Every route then:

- reads the `Authorization: Bearer` token and refuses a bad or expired one with 401;
- needs a signed-in user unless it is marked `@Public()` (only for routes devices or health
  checks call);
- needs the permission named by `@RequirePermission(Permissions.X)`, if any (403 otherwise).

`currentActor()` and `requestContext` give the signed-in user anywhere in the request, for audit
records. `signToken` builds tokens in tests.

`Permissions` must stay in step with device-api's `Permission` enum and system roles.

Run `nx test auth` to run the unit tests.
