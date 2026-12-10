import { Component } from '@angular/core';
import { PageHeaderComponent, StatePanelComponent } from '../../shared/ui';

@Component({
  imports: [PageHeaderComponent, StatePanelComponent],
  selector: 'app-audit-logs-page',
  template: `
    <app-page-header
      title="Audit Logs"
      subtitle="Administrative event history for compliance review."
      [breadcrumbs]="[{ label: 'Administration' }, { label: 'Audit Logs' }]"
    />
    <section class="surface-panel">
      <app-state-panel
        kind="info"
        icon="fact_check"
        title="Audit log review is not available yet."
        message="A searchable, exportable history of who changed what, and when, will appear here."
      />
    </section>
  `,
})
export class AuditLogsPageComponent {}
