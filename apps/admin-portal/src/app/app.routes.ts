import { Route } from '@angular/router';
import { authChildGuard, authGuard } from './core/auth/auth.guard';
import { AdminShellComponent } from './layout/admin-shell/admin-shell.component';
import { AlertsPageComponent } from './pages/alerts/alerts-page.component';
import { AuditLogsPageComponent } from './pages/audit-logs/audit-logs-page.component';
import { DashboardPageComponent } from './pages/dashboard/dashboard-page.component';
import { DeviceProfilePageComponent } from './pages/devices/device-profile-page.component';
import { DevicesPageComponent } from './pages/devices/devices-page.component';
import { FirmwarePageComponent } from './pages/firmware/firmware-page.component';
import { LoginPageComponent } from './pages/login/login-page.component';
import { NotFoundPageComponent } from './pages/not-found/not-found-page.component';
import { OtaUpdateCreatePageComponent } from './pages/ota-updates/ota-update-create-page.component';
import { OtaUpdateDetailPageComponent } from './pages/ota-updates/ota-update-detail-page.component';
import { OtaUpdatesPageComponent } from './pages/ota-updates/ota-updates-page.component';
import { SettingsPageComponent } from './pages/settings/settings-page.component';
import { UsersPageComponent } from './pages/users/users-page.component';

export const appRoutes: Route[] = [
  { path: 'login', component: LoginPageComponent },
  {
    path: '',
    component: AdminShellComponent,
    canActivate: [authGuard],
    canActivateChild: [authChildGuard],
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'dashboard' },
      { path: 'dashboard', component: DashboardPageComponent, title: 'Dashboard' },
      {
        path: 'alerts',
        component: AlertsPageComponent,
        title: 'Alerts',
        data: { permission: 'TELEMETRY_READ' },
      },
      {
        path: 'devices',
        component: DevicesPageComponent,
        title: 'Devices',
        data: { permission: 'DEVICE_READ' },
      },
      {
        path: 'devices/:serialNumber',
        component: DeviceProfilePageComponent,
        title: 'Device Profile',
        data: { permission: 'DEVICE_READ' },
      },
      {
        path: 'firmware',
        component: FirmwarePageComponent,
        title: 'Firmware',
        data: { permission: 'FIRMWARE_READ' },
      },
      {
        path: 'ota-updates',
        component: OtaUpdatesPageComponent,
        title: 'OTA Updates',
        data: { permission: 'CAMPAIGN_READ' },
      },
      {
        path: 'ota-updates/new',
        component: OtaUpdateCreatePageComponent,
        title: 'Create Campaign',
        data: { permission: 'CAMPAIGN_WRITE' },
      },
      {
        path: 'ota-updates/:id',
        component: OtaUpdateDetailPageComponent,
        title: 'Campaign Details',
        data: { permission: 'CAMPAIGN_READ' },
      },
      {
        path: 'users',
        component: UsersPageComponent,
        title: 'Users',
        data: { permission: 'USER_READ' },
      },
      {
        path: 'audit-logs',
        component: AuditLogsPageComponent,
        title: 'Audit Logs',
        data: { permission: 'AUDIT_READ' },
      },
      { path: 'settings', component: SettingsPageComponent, title: 'Settings' },
    ],
  },
  { path: '**', component: NotFoundPageComponent },
];
