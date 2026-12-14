-- Real device certificates, signed by device-api's certificate authority (see DeviceCertificateAuthority).

-- The issued certificate, so device-signed tokens can be checked against its public key.
ALTER TABLE devices ADD COLUMN certificate_pem TEXT;

-- Certificates that must no longer be accepted; published to the MQTT broker as a revocation list.
CREATE TABLE device_certificate_revocations (
    certificate_id  VARCHAR(100) NOT NULL,
    serial_number   VARCHAR(64)  NOT NULL,
    revoked_at      TIMESTAMP    NOT NULL,
    reason          VARCHAR(50)  NOT NULL,
    CONSTRAINT pk_device_certificate_revocations PRIMARY KEY (certificate_id)
);

-- Earlier versions stored made-up certificate details at registration; no certificate existed.
UPDATE devices
SET certificate_id = NULL,
    certificate_issuer_id = NULL,
    certificate_issuer_name = NULL,
    certificate_subject = NULL,
    certificate_fingerprint_sha256 = NULL,
    certificate_issued_at = NULL,
    certificate_expires_at = NULL,
    certificate_status = NULL;
