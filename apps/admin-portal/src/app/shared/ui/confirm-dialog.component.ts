import { Component, inject, Injectable } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MAT_DIALOG_DATA, MatDialog, MatDialogModule } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { map, Observable } from 'rxjs';

export interface ConfirmOptions {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel?: string;
  /** Shows the confirm button in red, for actions that are hard to undo. */
  readonly destructive?: boolean;
}

@Component({
  imports: [MatButtonModule, MatDialogModule, MatIconModule],
  selector: 'app-confirm-dialog',
  styles: `
    .title {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .title mat-icon {
      color: var(--app-warning-dot);
    }
    .destructive .title mat-icon {
      color: var(--app-danger-dot);
    }
    p {
      max-width: 440px;
      margin: 0;
      color: var(--app-text-muted);
    }
    .danger {
      --mdc-filled-button-container-color: var(--app-danger-dot);
      --mat-button-filled-container-color: var(--app-danger-dot);
    }
  `,
  template: `
    <div [class.destructive]="data.destructive">
      <h2 mat-dialog-title class="title">
        <mat-icon aria-hidden="true">{{ data.destructive ? 'report' : 'help_outline' }}</mat-icon>
        {{ data.title }}
      </h2>
      <mat-dialog-content
        ><p>{{ data.message }}</p></mat-dialog-content
      >
      <mat-dialog-actions align="end">
        <button mat-button type="button" [mat-dialog-close]="false">Cancel</button>
        <button
          mat-flat-button
          type="button"
          cdkFocusInitial
          [class.danger]="data.destructive"
          [mat-dialog-close]="true"
        >
          {{ data.confirmLabel ?? 'Confirm' }}
        </button>
      </mat-dialog-actions>
    </div>
  `,
})
export class ConfirmDialogComponent {
  readonly data = inject<ConfirmOptions>(MAT_DIALOG_DATA);
}

/** Asks the user to confirm an action; emits true only when they confirm. */
@Injectable({ providedIn: 'root' })
export class ConfirmService {
  private readonly dialog = inject(MatDialog);

  confirm(options: ConfirmOptions): Observable<boolean> {
    return this.dialog
      .open<ConfirmDialogComponent, ConfirmOptions, boolean>(ConfirmDialogComponent, {
        data: options,
        autoFocus: 'dialog',
        width: '480px',
      })
      .afterClosed()
      .pipe(map((result) => result === true));
  }
}
