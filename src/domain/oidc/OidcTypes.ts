// Tipos y contrato de repositorio de los clientes OIDC (las aplicaciones de
// cada tenant que delegan su login en el gateway).

export interface OidcClient {
  id: string;
  tenantId: string;
  name: string;
  secretHash: string;
  redirectUris: string[];
  postLogoutRedirectUris: string[];
  createdAt: Date;
}

export interface IOidcClientRepository {
  save(client: OidcClient): Promise<void>;
  findById(id: string): Promise<OidcClient | null>;
  findByTenant(tenantId: string): Promise<OidcClient[]>;
  delete(id: string): Promise<void>;
}

// Petición de /oidc/authorize ya validada.
export interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  scope: string[];
  state?: string;
  nonce?: string;
  codeChallenge: string;
}
