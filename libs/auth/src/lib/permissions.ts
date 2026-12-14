/**
 * The permissions device-api puts in its access tokens. Keep in step with device-api's Permission
 * enum (services/device-api/.../security/Permission.java) and its system roles.
 */
export const Permissions = {
  DEVICE_READ: 'DEVICE_READ',
  DEVICE_WRITE: 'DEVICE_WRITE',
  USER_READ: 'USER_READ',
  USER_WRITE: 'USER_WRITE',
  ROLE_MANAGE: 'ROLE_MANAGE',
  AUDIT_READ: 'AUDIT_READ',
  /** View firmware builds, their audit history, download links and signing key details. */
  FIRMWARE_READ: 'FIRMWARE_READ',
  /** Upload and delete firmware builds. */
  FIRMWARE_WRITE: 'FIRMWARE_WRITE',
  /** View campaigns, their audit trail and reports. */
  CAMPAIGN_READ: 'CAMPAIGN_READ',
  /** Create, change, run, pause, cancel, retry and roll back campaigns. */
  CAMPAIGN_WRITE: 'CAMPAIGN_WRITE',
  /** Approve a firmware build for release, or a campaign that needs approval. */
  RELEASE_APPROVE: 'RELEASE_APPROVE',
  /** Rotate the firmware signing key. */
  SIGNING_KEY_MANAGE: 'SIGNING_KEY_MANAGE',
  /** View the fleet summary, alerts and device telemetry history. */
  TELEMETRY_READ: 'TELEMETRY_READ',
} as const;

export type Permission = (typeof Permissions)[keyof typeof Permissions];
