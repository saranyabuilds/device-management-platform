import { HttpContextToken } from '@angular/common/http';

/**
 * Set on background requests (polling) whose page shows its own "connection lost" state:
 * a failure then shows no error message. An expired session is still reported.
 */
export const SILENT_ERRORS = new HttpContextToken<boolean>(() => false);
