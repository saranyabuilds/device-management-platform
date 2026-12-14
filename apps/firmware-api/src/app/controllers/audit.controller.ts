import { Controller, Get, Header, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { PermissionGuard, RequirePermission } from '../auth/permission.guard';
import { AuditQuery, AuditService } from '../services/audit.service';

/**
 * The platform audit trail for compliance review. Requires the AUDIT_READ permission (Super Admin
 * and Admin in device-api).
 */
@Controller('audit-logs')
@UseGuards(PermissionGuard)
@RequirePermission('AUDIT_READ')
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  /** GET /api/v1/audit-logs?from&to&actor&source&action&search&page&pageSize */
  @Get()
  list(@Query() query: AuditQuery) {
    return this.auditService.query(query);
  }

  /** GET /api/v1/audit-logs/filters: the values the filters can take. */
  @Get('filters')
  filters() {
    return this.auditService.filterOptions();
  }

  /** GET /api/v1/audit-logs/export: CSV with the same filters (up to 10,000 rows). */
  @Get('export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async export(@Query() query: AuditQuery, @Res({ passthrough: true }) res: Response) {
    const { csv, truncated } = await this.auditService.exportCsv(query);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Disposition', `attachment; filename="audit-log-${stamp}.csv"`);
    res.setHeader('X-Audit-Export-Truncated', String(truncated));
    return csv;
  }
}
