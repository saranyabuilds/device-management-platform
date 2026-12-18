-- Single sign-on (OIDC): the identity provider and subject a user signs in with. A user is
-- found by these on later sign-ins, even if their email changes at the provider.
ALTER TABLE users ADD COLUMN identity_provider VARCHAR(500);
ALTER TABLE users ADD COLUMN external_subject VARCHAR(255);
-- Users created by single sign-on take their roles from the provider's groups at each sign-in;
-- other users' roles are managed in the portal.
ALTER TABLE users ADD COLUMN roles_from_provider BOOLEAN DEFAULT FALSE NOT NULL;
CREATE UNIQUE INDEX uk_users_external_identity ON users (identity_provider, external_subject);
