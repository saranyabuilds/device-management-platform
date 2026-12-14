package com.devicemanagement.deviceapi.security;

/**
 * Permissions carried in access tokens. firmware-api and telemetry-api check the ones below
 * AUDIT_READ; keep them in step with libs/auth/src/lib/permissions.ts.
 */
public enum Permission {
  DEVICE_READ,
  DEVICE_WRITE,
  USER_READ,
  USER_WRITE,
  ROLE_MANAGE,
  AUDIT_READ,
  /** View firmware builds, their history, download links and signing key details. */
  FIRMWARE_READ,
  /** Upload and delete firmware builds. */
  FIRMWARE_WRITE,
  /** View campaigns, their audit trail and reports. */
  CAMPAIGN_READ,
  /** Create, change, run, pause, cancel, retry and roll back campaigns. */
  CAMPAIGN_WRITE,
  /** Approve a firmware build for release, or a campaign that needs approval. */
  RELEASE_APPROVE,
  /** Rotate the firmware signing key. */
  SIGNING_KEY_MANAGE,
  /** View the fleet summary, alerts and device telemetry history. */
  TELEMETRY_READ
}
