// Tareas periódicas: limpieza de auditoría y aviso de certificados por vencer.

import {
  IAuditLogRepository,
  ISAMLConfigRepository,
} from '@domain/saml/repositories/SAMLRepositories';
import { IdPConfig } from '@shared/types/saml.types';

const DAY_MS = 24 * 60 * 60 * 1000;
const WARNING_DAYS = 30;

export interface MaintenanceReport {
  deletedAuditLogs: number;
  expiringCertificates: { idpId: string; expiresAt: Date }[];
}

export class MaintenanceService {
  constructor(
    private auditLogRepository: IAuditLogRepository,
    private samlConfigRepository: ISAMLConfigRepository,
    private certificateExpiry: (config: IdPConfig) => Date,
    private onCertificateChecked: (idpId: string, expiresAt: Date) => void,
    private retentionDays: number
  ) {}

  async run(now = new Date()): Promise<MaintenanceReport> {
    const deletedAuditLogs = await this.auditLogRepository.deleteOlderThan(this.retentionDays);
    const expiringCertificates: MaintenanceReport['expiringCertificates'] = [];

    for (const config of await this.samlConfigRepository.getAll()) {
      if (!config.enabled) {
        continue;
      }
      let expiresAt: Date;
      try {
        expiresAt = this.certificateExpiry(config);
      } catch {
        continue; // IdP sin certificado utilizable: ya falla y se ve al usarlo.
      }
      this.onCertificateChecked(config.id, expiresAt);
      if (expiresAt.getTime() - now.getTime() < WARNING_DAYS * DAY_MS) {
        expiringCertificates.push({ idpId: config.id, expiresAt });
      }
    }
    return { deletedAuditLogs, expiringCertificates };
  }
}
