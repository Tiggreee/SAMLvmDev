// Caso de uso: validar la respuesta SAML y abrir la sesión.
//
// Es el único lugar que registra el resultado del login en auditoría. El uso
// facturable se cuenta desde esos registros: un login, un registro.

import { createHash, randomUUID } from 'crypto';
import { InvalidSAMLResponseException } from '../exceptions/SAMLExceptions';
import { ISessionRepository, IAuditLogRepository } from '../repositories/SAMLRepositories';
import { ISAMLValidator } from '../ports/ISAMLValidator';
import { IdPConfig, SessionData } from '@shared/types/saml.types';

export interface ProcessSAMLResponseInput {
  samlResponse: string;
  idpConfig: IdPConfig;
  acsUrl: string;
  expectedRequestId?: string;
  ipAddress: string;
  userAgent: string;
}

// Identifica a una persona por su IdP y su NameID. El correo solo no basta: dos
// empresas pueden declarar el mismo, y no deben confundirse entre sí.
export function subjectFor(idpId: string, nameID: string): string {
  return createHash('sha256').update(JSON.stringify([idpId, nameID])).digest('base64url');
}

export class ProcessSAMLResponse {
  constructor(
    private sessionRepository: ISessionRepository,
    private auditLogRepository: IAuditLogRepository,
    private samlValidator: ISAMLValidator,
    private sessionTtlSeconds: number
  ) {}

  async execute(input: ProcessSAMLResponseInput): Promise<SessionData> {
    const { idpConfig, ipAddress, userAgent } = input;
    const audit = { idpName: idpConfig.id, ipAddress, userAgent };
    try {
      const session = await this.openSession(input);
      await this.auditLogRepository.save({
        ...audit,
        id: randomUUID(),
        timestamp: new Date(),
        eventType: 'LOGIN_SUCCESS',
        userId: session.email,
        status: 'SUCCESS',
        details: { sessionId: session.id },
      });
      return session;
    } catch (error) {
      await this.auditLogRepository.save({
        ...audit,
        id: randomUUID(),
        timestamp: new Date(),
        eventType: 'LOGIN_FAILURE',
        status: 'FAILURE',
        errorMessage: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  private async openSession(input: ProcessSAMLResponseInput): Promise<SessionData> {
    const { idpConfig } = input;
    const validation = await this.samlValidator.validateResponse(input.samlResponse, idpConfig, {
      acsUrl: input.acsUrl,
      expectedRequestId: input.expectedRequestId,
    });
    const { attributes, assertionId, assertionExpiresAt } = validation;
    if (!validation.isValid || !attributes || !assertionId || !assertionExpiresAt) {
      throw new InvalidSAMLResponseException(
        validation.errors.join('; ') || 'SAML Response validation failed'
      );
    }

    // Cada assertion se acepta una sola vez, aunque siga vigente.
    const firstUse = await this.sessionRepository.reserveAssertion(
      idpConfig.id,
      assertionId,
      assertionExpiresAt
    );
    if (!firstUse) {
      throw new InvalidSAMLResponseException('SAML assertion has already been used');
    }

    const now = new Date();
    const session: SessionData = {
      id: randomUUID(),
      userId: subjectFor(idpConfig.id, attributes.nameID),
      tenantId: idpConfig.tenantId,
      idpName: idpConfig.id,
      email: attributes.email,
      attributes,
      sessionIndex: validation.sessionIndex,
      createdAt: now,
      expiresAt: new Date(now.getTime() + this.sessionTtlSeconds * 1000),
      lastActivityAt: now,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
    };
    await this.sessionRepository.save(session);
    return session;
  }
}
