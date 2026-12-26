// Orquesta el login y el logout SAML, tanto global como por tenant.

import { randomUUID } from 'crypto';
import { SAMLAdapter, SPEndpoints } from '@infrastructure/saml/SAMLAdapter';
import { ProcessSAMLResponse, subjectFor } from '@domain/saml/usecases/ProcessSAMLResponse';
import {
  IdPConfigurationException,
  InvalidSAMLResponseException,
} from '@domain/saml/exceptions/SAMLExceptions';
import { IEphemeralStore } from '@domain/saml/ports/IEphemeralStore';
import { ITenantRepository } from '@domain/saml/repositories/ITenantRepository';
import { AuthorizeRequest } from '@domain/oidc/OidcTypes';
import {
  ISAMLConfigRepository,
  ISessionRepository,
  IAuditLogRepository,
} from '@domain/saml/repositories/SAMLRepositories';
import { IdPConfig, SessionData } from '@shared/types/saml.types';

export const LOGIN_FLOW_TTL_SECONDS = 600;

// Tenant mínimo que necesita el flujo. Sin tenant se usan los IdP globales,
// declarados por variables de entorno.
export interface TenantRef {
  id: string;
  slug: string;
}

// Login en curso: se guarda en el servidor y se identifica con el RelayState.
interface LoginFlow {
  requestId: string;
  idpId: string;
  tenantId?: string;
  oidc?: AuthorizeRequest;
}

export interface CompleteLoginInput {
  samlResponse: string;
  relayState?: string;
  // Valor de la cookie de login: demuestra que este navegador inició el flujo.
  flowId?: string;
  idpId?: string;
  tenant?: TenantRef;
  ipAddress: string;
  userAgent: string;
}

export class SSOAuthenticationService {
  private processSAMLResponse: ProcessSAMLResponse;

  constructor(
    private samlAdapter: SAMLAdapter,
    private samlConfigRepository: ISAMLConfigRepository,
    private sessionRepository: ISessionRepository,
    private auditLogRepository: IAuditLogRepository,
    private tenantRepository: ITenantRepository,
    private store: IEphemeralStore,
    private baseUrl: string,
    private globalEndpoints: SPEndpoints,
    sessionTtlSeconds: number
  ) {
    this.processSAMLResponse = new ProcessSAMLResponse(
      sessionRepository,
      auditLogRepository,
      samlAdapter,
      sessionTtlSeconds
    );
  }

  endpointsFor(tenant?: TenantRef): SPEndpoints {
    return tenant
      ? {
          acsUrl: `${this.baseUrl}/saml/t/${tenant.slug}/acs`,
          sloUrl: `${this.baseUrl}/saml/t/${tenant.slug}/slo`,
        }
      : this.globalEndpoints;
  }

  getMetadata(tenant?: TenantRef): string {
    return this.samlAdapter.generateMetadata(this.endpointsFor(tenant));
  }

  // IdP habilitados de un tenant o, sin tenant, los globales. Nunca se mezclan:
  // es lo que impide entrar por la ruta general con el IdP de una empresa.
  async listIdPs(tenant?: TenantRef): Promise<IdPConfig[]> {
    const all = await this.samlConfigRepository.getAll();
    return all.filter((config) => config.enabled && config.tenantId === tenant?.id);
  }

  async startLogin(
    idpId: string,
    tenant?: TenantRef,
    oidc?: AuthorizeRequest
  ): Promise<{ redirectUrl: string; flowId: string }> {
    const idpConfig = (await this.listIdPs(tenant)).find((config) => config.id === idpId);
    if (!idpConfig) {
      throw new IdPConfigurationException(`IdP not available: ${idpId}`);
    }
    const { redirectUrl, relayState, requestId } = this.samlAdapter.createLoginRequest(
      idpConfig,
      this.endpointsFor(tenant)
    );
    const flow: LoginFlow = { requestId, idpId, tenantId: tenant?.id, oidc };
    await this.store.put(`login:${relayState}`, flow, LOGIN_FLOW_TTL_SECONDS);
    return { redirectUrl, flowId: relayState };
  }

  async completeLogin(
    input: CompleteLoginInput
  ): Promise<{ session: SessionData; oidc?: AuthorizeRequest }> {
    const flow = await this.takeLoginFlow(input);
    const candidates = await this.listIdPs(input.tenant);
    const requestedId = flow?.idpId ?? input.idpId;
    const idpConfig = requestedId
      ? candidates.find((config) => config.id === requestedId)
      : this.samlAdapter.findIdPByIssuer(input.samlResponse, candidates);
    if (!idpConfig) {
      throw new IdPConfigurationException('No available IdP matches this response');
    }

    const session = await this.processSAMLResponse.execute({
      samlResponse: input.samlResponse,
      idpConfig,
      acsUrl: this.endpointsFor(input.tenant).acsUrl,
      expectedRequestId: flow?.requestId,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
    });
    return { session, oidc: flow?.oidc };
  }

  // Con cookie, la respuesta debe corresponder al login iniciado en este
  // navegador. Sin cookie solo puede ser un login iniciado desde el IdP.
  private async takeLoginFlow(input: CompleteLoginInput): Promise<LoginFlow | null> {
    if (!input.flowId) {
      return null;
    }
    if (input.relayState !== input.flowId) {
      throw new InvalidSAMLResponseException('Invalid RelayState');
    }
    const flow = await this.store.take<LoginFlow>(`login:${input.flowId}`);
    if (!flow || flow.tenantId !== input.tenant?.id) {
      throw new InvalidSAMLResponseException('Login expired. Start again.');
    }
    return flow;
  }

  // La sesión del servidor manda sobre la cookie: si se cerró desde el IdP, o
  // si su IdP o su empresa ya no están habilitados, la cookie deja de valer.
  async getActiveSession(sessionId?: string): Promise<SessionData | null> {
    const session = sessionId ? await this.sessionRepository.findById(sessionId) : null;
    if (!session || session.expiresAt.getTime() <= Date.now()) {
      return null;
    }
    const idpConfig = await this.samlConfigRepository.getByIdP(session.idpName);
    if (!idpConfig?.enabled || idpConfig.tenantId !== session.tenantId) {
      return null;
    }
    const tenant = session.tenantId ? await this.tenantRepository.findById(session.tenantId) : null;
    return !session.tenantId || tenant?.enabled ? session : null;
  }

  // Cierra la sesión local y devuelve, si el IdP lo admite, la URL para cerrar
  // también la suya. `returnTo` es a donde volver al terminar.
  async logout(
    session: SessionData,
    ipAddress: string,
    tenant?: TenantRef,
    returnTo?: string
  ): Promise<string | null> {
    await this.sessionRepository.delete(session.id);
    await this.auditLogout(session, ipAddress);

    const idpConfig = await this.samlConfigRepository.getByIdP(session.idpName);
    if (!idpConfig) {
      return null;
    }
    const relayState = randomUUID();
    const url = this.samlAdapter.createLogoutRequest(
      idpConfig,
      this.endpointsFor(tenant),
      { nameID: session.attributes.nameID, sessionIndex: session.sessionIndex },
      relayState
    );
    if (url && returnTo) {
      await this.store.put(`logout:${relayState}`, returnTo, LOGIN_FLOW_TTL_SECONDS);
    }
    return url;
  }

  // El IdP volvió tras un logout iniciado aquí. La sesión ya está cerrada; solo
  // queda saber a dónde mandar a la persona.
  async takeLogoutReturn(relayState?: string): Promise<string | null> {
    return relayState ? this.store.take<string>(`logout:${relayState}`) : null;
  }

  // Logout iniciado desde el IdP: cierra todas las sesiones de esa persona.
  async handleIdPLogout(
    rawQuery: string,
    ipAddress: string,
    tenant?: TenantRef
  ): Promise<string | null> {
    for (const idpConfig of await this.listIdPs(tenant)) {
      let request;
      try {
        request = await this.samlAdapter.readLogoutRequest(
          idpConfig,
          this.endpointsFor(tenant),
          rawQuery
        );
      } catch {
        continue; // No es de este IdP, o su firma no es válida.
      }
      const userId = subjectFor(idpConfig.id, request.nameID);
      const sessions = await this.sessionRepository.findByUserId(userId);
      await this.sessionRepository.deleteByUserId(userId);
      for (const session of sessions) {
        await this.auditLogout(session, ipAddress);
      }
      return request.responseUrl;
    }
    throw new InvalidSAMLResponseException('Invalid logout request');
  }

  private async auditLogout(session: SessionData, ipAddress: string): Promise<void> {
    await this.auditLogRepository.save({
      id: randomUUID(),
      timestamp: new Date(),
      eventType: 'LOGOUT',
      userId: session.email,
      idpName: session.idpName,
      ipAddress,
      status: 'SUCCESS',
    });
  }
}
