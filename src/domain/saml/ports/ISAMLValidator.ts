// Puerto de dominio: lo que el dominio necesita del motor SAML.
// La infraestructura (samlify) lo implementa; el dominio no conoce la librería.

import { IdPConfig, SAMLValidationResult } from '@shared/types/saml.types';

export interface ValidateResponseOptions {
  // URL exacta donde se recibió la respuesta. Debe coincidir con el Recipient.
  acsUrl: string;
  // ID de la AuthnRequest enviada; ausente en el flujo iniciado por el IdP.
  expectedRequestId?: string;
}

export interface ISAMLValidator {
  validateResponse(
    encodedSAMLResponse: string,
    idpConfig: IdPConfig,
    options: ValidateResponseOptions
  ): Promise<SAMLValidationResult>;
}
