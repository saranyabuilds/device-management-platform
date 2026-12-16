import { AsyncPipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { BehaviorSubject, finalize, forkJoin } from 'rxjs';
import { AuthService } from '../../core/auth/auth.service';
import { ApiService } from '../../core/http/api.service';
import { NotificationService } from '../../core/notifications/notification.service';
import { MaterialModule } from '../../shared/material/material.module';
import { PageHeaderComponent } from '../../shared/ui';

interface RoleResponse {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly permissions: readonly string[];
  readonly active: boolean;
  readonly systemRole: boolean;
}

interface UserAccessResponse {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
  readonly active: boolean;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
}

interface UserDraft {
  readonly email: string;
  readonly displayName: string;
  readonly password: string;
  readonly roles: readonly string[];
}

const EMPTY_USER_DRAFT: UserDraft = { email: '', displayName: '', password: '', roles: [] };

/** The API's error message (for example the password policy or a permission refusal). */
function messageOf(error: unknown, fallback: string): string {
  const body = (error as HttpErrorResponse | null)?.error as
    | { message?: string; fieldErrors?: { message: string }[] }
    | undefined;
  const details = body?.fieldErrors?.map((field) => field.message).join(' ');
  return details || body?.message || fallback;
}

interface RoleDraft {
  readonly name: string;
  readonly description: string;
  readonly permissions: readonly string[];
}

@Component({
  imports: [AsyncPipe, FormsModule, MaterialModule, PageHeaderComponent],
  selector: 'app-users-page',
  styles: `
    .access-grid {
      display: grid;
      gap: 16px;
      grid-template-columns: minmax(0, 1.2fr) minmax(280px, 0.8fr);
    }

    .access-list {
      display: grid;
      gap: 12px;
    }

    .user-row,
    .role-row {
      display: grid;
      gap: 12px;
      padding: 16px 0;
    }

    .user-row__header,
    .role-row__header {
      align-items: center;
      display: flex;
      gap: 12px;
      justify-content: space-between;
    }

    .role-options,
    .permission-list {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 16px;
    }

    .user-form,
    .reset-row {
      display: grid;
      gap: 12px;
      padding: 16px 0;
    }

    .user-form h3 {
      margin: 0;
    }

    .user-form__fields {
      display: grid;
      gap: 8px 12px;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    }

    .reset-row {
      align-items: baseline;
      grid-template-columns: minmax(200px, 1fr) auto auto;
    }

    .user-row__actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      justify-content: flex-end;
    }

    .user-row--inactive strong {
      color: rgba(0, 0, 0, 0.5);
    }

    .status-chip {
      border: 1px solid currentColor;
      border-radius: 4px;
      color: #b3261e;
      font-size: 0.75rem;
      margin-left: 8px;
      padding: 0 6px;
    }

    .muted {
      color: rgba(0, 0, 0, 0.62);
      margin: 0;
    }

    @media (max-width: 900px) {
      .access-grid {
        grid-template-columns: 1fr;
      }
    }
  `,
  template: `
    <app-page-header
      title="Users and Roles"
      subtitle="Add people, deactivate them, reset passwords and manage what each role may do."
      [breadcrumbs]="[{ label: 'Administration' }, { label: 'Users' }]"
    />

    @if (vm$ | async; as vm) {
      <section class="access-grid">
        <div class="surface-panel">
          <div class="user-row__header">
            <h2>Users</h2>
            <button mat-button type="button" (click)="loadAccessModel()" [disabled]="vm.loading">
              <mat-icon>refresh</mat-icon>
              <span>Refresh</span>
            </button>
          </div>

          @if (canWriteUsers) {
            <form class="user-form" (ngSubmit)="createUser()" #userForm="ngForm">
              <h3>Add a user</h3>
              <div class="user-form__fields">
                <mat-form-field appearance="outline">
                  <mat-label>Email</mat-label>
                  <input
                    matInput
                    type="email"
                    name="userEmail"
                    required
                    email
                    [ngModel]="vm.userDraft.email"
                    (ngModelChange)="updateUserDraft({ email: $event })"
                  />
                </mat-form-field>
                <mat-form-field appearance="outline">
                  <mat-label>Name</mat-label>
                  <input
                    matInput
                    name="userDisplayName"
                    required
                    [ngModel]="vm.userDraft.displayName"
                    (ngModelChange)="updateUserDraft({ displayName: $event })"
                  />
                </mat-form-field>
                <mat-form-field appearance="outline">
                  <mat-label>First password</mat-label>
                  <input
                    matInput
                    type="password"
                    name="userPassword"
                    autocomplete="new-password"
                    required
                    [ngModel]="vm.userDraft.password"
                    (ngModelChange)="updateUserDraft({ password: $event })"
                  />
                  <mat-hint
                    >12+ characters with upper and lower case, a number and a symbol</mat-hint
                  >
                </mat-form-field>
              </div>
              <div class="role-options" aria-label="New user roles">
                @for (role of vm.roles; track role.id) {
                  @if (role.active) {
                    <mat-checkbox
                      [ngModel]="vm.userDraft.roles.includes(role.id)"
                      [ngModelOptions]="{ standalone: true }"
                      (ngModelChange)="setDraftRole(role.id, $event)"
                    >
                      {{ role.name }}
                    </mat-checkbox>
                  }
                }
              </div>
              <button
                mat-flat-button
                color="primary"
                type="submit"
                data-testid="create-user"
                [disabled]="userForm.invalid || vm.userDraft.roles.length === 0 || vm.loading"
              >
                Add User
              </button>
            </form>
            <mat-divider />
          }

          <div class="access-list">
            @for (user of vm.users; track user.id) {
              <article class="user-row" [class.user-row--inactive]="!user.active">
                <div class="user-row__header">
                  <div>
                    <strong>{{ user.displayName }}</strong>
                    @if (!user.active) {
                      <span class="status-chip">Deactivated</span>
                    }
                    <p class="muted">{{ user.email }}</p>
                  </div>
                  <div class="user-row__actions">
                    @if (canManageRoles) {
                      <button
                        mat-flat-button
                        color="primary"
                        type="button"
                        (click)="saveRoles(user)"
                        [disabled]="vm.loading"
                      >
                        Save Roles
                      </button>
                    }
                    @if (canWriteUsers) {
                      <button
                        mat-button
                        type="button"
                        (click)="startPasswordReset(user.id)"
                        [disabled]="vm.loading"
                        [attr.data-testid]="'reset-' + user.id"
                      >
                        Reset Password
                      </button>
                      <button
                        mat-button
                        type="button"
                        (click)="setUserActive(user, !user.active)"
                        [disabled]="vm.loading"
                        [attr.data-testid]="'user-toggle-' + user.id"
                      >
                        {{ user.active ? 'Deactivate' : 'Activate' }}
                      </button>
                    }
                  </div>
                </div>

                @if (vm.resetFor === user.id) {
                  <form class="reset-row" (ngSubmit)="resetPassword(user)" #resetForm="ngForm">
                    <mat-form-field appearance="outline">
                      <mat-label>New password for {{ user.displayName }}</mat-label>
                      <input
                        matInput
                        type="password"
                        name="resetPassword"
                        autocomplete="new-password"
                        required
                        [ngModel]="vm.resetPassword"
                        (ngModelChange)="updateResetPassword($event)"
                      />
                    </mat-form-field>
                    <button
                      mat-flat-button
                      color="primary"
                      type="submit"
                      [disabled]="resetForm.invalid || vm.loading"
                    >
                      Set Password
                    </button>
                    <button mat-button type="button" (click)="startPasswordReset(null)">
                      Cancel
                    </button>
                  </form>
                }

                <div class="role-options" aria-label="Assigned roles">
                  @for (role of vm.roles; track role.id) {
                    <mat-checkbox
                      [ngModel]="hasRole(user, role.id)"
                      (ngModelChange)="setRole(user, role.id, $event)"
                      [disabled]="!canManageRoles || !role.active || vm.loading"
                    >
                      {{ role.name }}
                    </mat-checkbox>
                  }
                </div>

                <p class="muted">Effective permissions: {{ user.permissions.join(', ') }}</p>
                <mat-divider />
              </article>
            }
          </div>
        </div>

        <aside class="surface-panel">
          <h2>Permission Matrix</h2>

          @if (canManageRoles) {
            <form class="role-row" (ngSubmit)="createRole()" #roleForm="ngForm">
              <mat-form-field appearance="outline">
                <mat-label>Role name</mat-label>
                <input
                  matInput
                  name="roleName"
                  required
                  [ngModel]="vm.roleDraft.name"
                  (ngModelChange)="updateRoleDraft({ name: $event })"
                />
              </mat-form-field>

              <mat-form-field appearance="outline">
                <mat-label>Description</mat-label>
                <input
                  matInput
                  name="roleDescription"
                  [ngModel]="vm.roleDraft.description"
                  (ngModelChange)="updateRoleDraft({ description: $event })"
                />
              </mat-form-field>

              <div class="permission-list" aria-label="New role permissions">
                @for (permission of vm.permissions; track permission) {
                  <mat-checkbox
                    [ngModel]="vm.roleDraft.permissions.includes(permission)"
                    [ngModelOptions]="{ standalone: true }"
                    (ngModelChange)="setDraftPermission(permission, $event)"
                  >
                    {{ permission }}
                  </mat-checkbox>
                }
              </div>

              <button
                mat-flat-button
                color="primary"
                type="submit"
                [disabled]="roleForm.invalid || vm.roleDraft.permissions.length === 0 || vm.loading"
              >
                Create Role
              </button>
            </form>

            <mat-divider />
          }

          <div class="access-list">
            @for (role of vm.roles; track role.id) {
              <article class="role-row">
                <div class="role-row__header">
                  <div>
                    <strong>{{ role.name }}</strong>
                    <p class="muted">{{ role.description }}</p>
                  </div>
                  @if (!role.active) {
                    <span class="muted">Inactive</span>
                  }
                  @if (canManageRoles && !role.systemRole) {
                    <button
                      mat-button
                      type="button"
                      (click)="setRoleActive(role, !role.active)"
                      [disabled]="vm.loading"
                      [attr.data-testid]="'role-toggle-' + role.id"
                    >
                      {{ role.active ? 'Deactivate' : 'Activate' }}
                    </button>
                  }
                </div>
                <div class="permission-list">
                  @for (permission of role.permissions; track permission) {
                    <span>{{ permission }}</span>
                  }
                </div>
                <mat-divider />
              </article>
            }
          </div>
        </aside>
      </section>
    }
  `,
})
export class UsersPageComponent implements OnInit {
  private readonly api = inject(ApiService);
  private readonly notifications = inject(NotificationService);
  private readonly auth = inject(AuthService);
  /** Add, deactivate and reset passwords (USER_WRITE). */
  readonly canWriteUsers = this.auth.hasPermission('USER_WRITE');
  /** Create roles and assign them (ROLE_MANAGE). */
  readonly canManageRoles = this.auth.hasPermission('ROLE_MANAGE');
  private readonly vmSubject = new BehaviorSubject<{
    readonly users: UserAccessResponse[];
    readonly roles: RoleResponse[];
    readonly permissions: string[];
    readonly roleDraft: RoleDraft;
    readonly userDraft: UserDraft;
    /** The user whose password is being reset, if any. */
    readonly resetFor: string | null;
    readonly resetPassword: string;
    readonly loading: boolean;
  }>({
    users: [],
    roles: [],
    permissions: [],
    roleDraft: { name: '', description: '', permissions: [] },
    userDraft: EMPTY_USER_DRAFT,
    resetFor: null,
    resetPassword: '',
    loading: true,
  });

  readonly vm$ = this.vmSubject.asObservable();

  ngOnInit(): void {
    this.loadAccessModel();
  }

  loadAccessModel(): void {
    this.vmSubject.next({ ...this.vmSubject.value, loading: true });
    forkJoin({
      users: this.api.get<UserAccessResponse[]>('/users'),
      roles: this.api.get<RoleResponse[]>('/roles'),
      permissions: this.api.get<string[]>('/permissions'),
    })
      .pipe(finalize(() => this.vmSubject.next({ ...this.vmSubject.value, loading: false })))
      .subscribe({
        next: (model) =>
          this.vmSubject.next({
            ...this.vmSubject.value,
            ...model,
            loading: false,
          }),
        error: () => this.notifications.showError('Unable to load role management data.'),
      });
  }

  hasRole(user: UserAccessResponse, roleId: string): boolean {
    return user.roles.includes(roleId);
  }

  setRole(user: UserAccessResponse, roleId: string, assigned: boolean): void {
    const nextRoles = new Set(user.roles);
    if (assigned) {
      nextRoles.add(roleId);
    } else {
      nextRoles.delete(roleId);
    }

    this.replaceUser({ ...user, roles: [...nextRoles].sort() });
  }

  saveRoles(user: UserAccessResponse): void {
    this.vmSubject.next({ ...this.vmSubject.value, loading: true });
    this.api
      .put<{ roles: readonly string[] }, UserAccessResponse>(`/users/${user.id}/roles`, {
        roles: user.roles,
      })
      .pipe(finalize(() => this.vmSubject.next({ ...this.vmSubject.value, loading: false })))
      .subscribe({
        next: (updatedUser) => {
          this.replaceUser(updatedUser);
          this.notifications.showInfo('User roles updated.');
        },
        error: (error) =>
          this.notifications.showError(messageOf(error, 'Unable to update user roles.')),
      });
  }

  updateUserDraft(update: Partial<UserDraft>): void {
    this.vmSubject.next({
      ...this.vmSubject.value,
      userDraft: { ...this.vmSubject.value.userDraft, ...update },
    });
  }

  setDraftRole(roleId: string, assigned: boolean): void {
    const roles = new Set(this.vmSubject.value.userDraft.roles);
    if (assigned) {
      roles.add(roleId);
    } else {
      roles.delete(roleId);
    }
    this.updateUserDraft({ roles: [...roles].sort() });
  }

  createUser(): void {
    const draft = this.vmSubject.value.userDraft;
    this.vmSubject.next({ ...this.vmSubject.value, loading: true });
    this.api
      .post<UserDraft, UserAccessResponse>('/users', draft)
      .pipe(finalize(() => this.vmSubject.next({ ...this.vmSubject.value, loading: false })))
      .subscribe({
        next: (user) => {
          this.vmSubject.next({
            ...this.vmSubject.value,
            users: [...this.vmSubject.value.users, user].sort((left, right) =>
              left.email.localeCompare(right.email),
            ),
            userDraft: EMPTY_USER_DRAFT,
          });
          this.notifications.showInfo(`${user.displayName} can now sign in.`);
        },
        error: (error) => this.notifications.showError(messageOf(error, 'Unable to add the user.')),
      });
  }

  setUserActive(user: UserAccessResponse, active: boolean): void {
    this.vmSubject.next({ ...this.vmSubject.value, loading: true });
    this.api
      .patch<{ active: boolean }, UserAccessResponse>(`/users/${user.id}`, { active })
      .pipe(finalize(() => this.vmSubject.next({ ...this.vmSubject.value, loading: false })))
      .subscribe({
        next: (updated) => {
          this.replaceUser(updated);
          this.notifications.showInfo(
            active
              ? `${updated.displayName} can sign in again.`
              : `${updated.displayName} is deactivated and signed out.`,
          );
        },
        error: (error) =>
          this.notifications.showError(
            messageOf(
              error,
              active ? 'Unable to activate the user.' : 'Unable to deactivate the user.',
            ),
          ),
      });
  }

  startPasswordReset(userId: string | null): void {
    this.vmSubject.next({ ...this.vmSubject.value, resetFor: userId, resetPassword: '' });
  }

  updateResetPassword(password: string): void {
    this.vmSubject.next({ ...this.vmSubject.value, resetPassword: password });
  }

  resetPassword(user: UserAccessResponse): void {
    const password = this.vmSubject.value.resetPassword;
    this.vmSubject.next({ ...this.vmSubject.value, loading: true });
    this.api
      .post<{ password: string }, void>(`/users/${user.id}/password`, { password })
      .pipe(finalize(() => this.vmSubject.next({ ...this.vmSubject.value, loading: false })))
      .subscribe({
        next: () => {
          this.startPasswordReset(null);
          this.notifications.showInfo(
            `Password changed. ${user.displayName} was signed out everywhere.`,
          );
        },
        error: (error) =>
          this.notifications.showError(messageOf(error, 'Unable to reset the password.')),
      });
  }

  updateRoleDraft(update: Partial<RoleDraft>): void {
    this.vmSubject.next({
      ...this.vmSubject.value,
      roleDraft: { ...this.vmSubject.value.roleDraft, ...update },
    });
  }

  setDraftPermission(permission: string, assigned: boolean): void {
    const permissions = new Set(this.vmSubject.value.roleDraft.permissions);
    if (assigned) {
      permissions.add(permission);
    } else {
      permissions.delete(permission);
    }
    this.updateRoleDraft({ permissions: [...permissions].sort() });
  }

  createRole(): void {
    const roleDraft = this.vmSubject.value.roleDraft;
    this.vmSubject.next({ ...this.vmSubject.value, loading: true });
    this.api
      .post<
        { name: string; description: string; permissions: readonly string[]; active: boolean },
        RoleResponse
      >('/roles', { ...roleDraft, active: true })
      .pipe(finalize(() => this.vmSubject.next({ ...this.vmSubject.value, loading: false })))
      .subscribe({
        next: (role) => {
          this.vmSubject.next({
            ...this.vmSubject.value,
            roles: [...this.vmSubject.value.roles, role].sort((left, right) =>
              left.id.localeCompare(right.id),
            ),
            roleDraft: { name: '', description: '', permissions: [] },
          });
          this.notifications.showInfo('Role created.');
        },
        error: () => this.notifications.showError('Unable to create role.'),
      });
  }

  setRoleActive(role: RoleResponse, active: boolean): void {
    this.vmSubject.next({ ...this.vmSubject.value, loading: true });
    this.api
      .put<
        { name: string; description: string; permissions: readonly string[]; active: boolean },
        RoleResponse
      >(`/roles/${role.id}`, {
        name: role.name,
        description: role.description,
        permissions: role.permissions,
        active,
      })
      .subscribe({
        next: () => {
          this.notifications.showInfo(active ? 'Role activated.' : 'Role deactivated.');
          // Users' effective roles and permissions depend on role status, so reload both;
          // the reload also clears the loading state.
          this.loadAccessModel();
        },
        error: () => {
          this.vmSubject.next({ ...this.vmSubject.value, loading: false });
          this.notifications.showError(
            active ? 'Unable to activate role.' : 'Unable to deactivate role.',
          );
        },
      });
  }

  private replaceUser(user: UserAccessResponse): void {
    this.vmSubject.next({
      ...this.vmSubject.value,
      users: this.vmSubject.value.users.map((candidate) =>
        candidate.id === user.id ? user : candidate,
      ),
    });
  }
}
