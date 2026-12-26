import { ISAMLConfigRepository } from '@domain/saml/repositories/SAMLRepositories';
import { IdPConfig } from '@shared/types/saml.types';

// Une los IdP globales (declarados por entorno, viven en memoria) con los de
// cada empresa (base de datos).
//
// De la base solo se aceptan IdP con tenant. Las versiones anteriores guardaban
// los de empresa sin su tenant: tratarlos como globales daría acceso por la
// ruta general, así que se ignoran hasta que se vuelvan a dar de alta.
export class ConfigRepositoryWithGlobals implements ISAMLConfigRepository {
  constructor(
    private readonly tenantConfigs: ISAMLConfigRepository,
    private readonly globals: IdPConfig[]
  ) {}

  async getByIdP(idpName: string): Promise<IdPConfig | null> {
    const global = this.globals.find((config) => config.id === idpName);
    if (global) {
      return global;
    }
    const config = await this.tenantConfigs.getByIdP(idpName);
    return config?.tenantId ? config : null;
  }

  async getAll(): Promise<IdPConfig[]> {
    const globalIds = new Set(this.globals.map((config) => config.id));
    const stored = await this.tenantConfigs.getAll();
    return [
      ...this.globals,
      ...stored.filter((config) => config.tenantId && !globalIds.has(config.id)),
    ];
  }

  async save(config: IdPConfig): Promise<void> {
    await this.tenantConfigs.save(config);
  }

  async delete(idpName: string): Promise<void> {
    await this.tenantConfigs.delete(idpName);
  }
}
