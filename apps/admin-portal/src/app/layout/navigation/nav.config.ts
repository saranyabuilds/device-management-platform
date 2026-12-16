import { NavGroup, NavItem } from './nav-item.model';

export const ADMIN_NAV_GROUPS: readonly NavGroup[] = [
  {
    label: 'Fleet',
    items: [
      { label: 'Dashboard', icon: 'space_dashboard', route: '/dashboard' },
      { label: 'Devices', icon: 'devices_other', route: '/devices', permission: 'DEVICE_READ' },
      {
        label: 'Alerts',
        icon: 'notifications_active',
        route: '/alerts',
        permission: 'TELEMETRY_READ',
      },
    ],
  },
  {
    label: 'Software',
    items: [
      { label: 'Firmware', icon: 'memory', route: '/firmware', permission: 'FIRMWARE_READ' },
      {
        label: 'OTA Updates',
        icon: 'system_update_alt',
        route: '/ota-updates',
        permission: 'CAMPAIGN_READ',
      },
    ],
  },
  {
    label: 'Administration',
    items: [
      { label: 'Users', icon: 'group', route: '/users', permission: 'USER_READ' },
      { label: 'Audit Logs', icon: 'fact_check', route: '/audit-logs', permission: 'AUDIT_READ' },
      { label: 'Settings', icon: 'settings', route: '/settings' },
    ],
  },
];

/** Every nav item in order, for code that does not care about the groups. */
export const ADMIN_NAV_ITEMS: readonly NavItem[] = ADMIN_NAV_GROUPS.flatMap((group) => group.items);
