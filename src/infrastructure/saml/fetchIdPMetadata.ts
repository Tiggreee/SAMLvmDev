// Descarga la metadata de un IdP desde su URL pública.
//
// La URL la escribe un administrador, pero la petición sale desde el servidor:
// sin límites serviría para alcanzar servicios internos (SSRF). Por eso solo se
// admite HTTPS hacia direcciones públicas, sin redirecciones y con tope de
// tiempo y tamaño.

import { lookup } from 'dns/promises';
import { BlockList, isIPv6 } from 'net';

const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 5000;

const internal = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3],
] as const) {
  internal.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [['::', 127], ['fc00::', 7], ['fe80::', 10]] as const) {
  internal.addSubnet(network, prefix, 'ipv6');
}

export function isInternalAddress(address: string): boolean {
  return internal.check(address, isIPv6(address) ? 'ipv6' : 'ipv4');
}

export async function fetchIdPMetadata(rawUrl: string): Promise<string> {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:') {
    throw new Error('metadataUrl must use https');
  }
  const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ''), { all: true });
  if (addresses.some(({ address }) => isInternalAddress(address))) {
    throw new Error('metadataUrl must point to a public address');
  }

  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    throw new Error(`metadataUrl responded with status ${response.status}`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error('IdP metadata is too large');
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks).toString('utf-8');
}
