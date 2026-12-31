import type { MiembroPerfil, PerfilesResponse } from '../types';
import { discordDefaultAvatar } from './format';

/**
 * Normalización de la respuesta de `GET /api/profiles` para la vista de
 * listado del portal.
 *
 * El backend puede devolver directamente el ARRAY RAÍZ de miembros o el objeto
 * envoltorio `{ updatedAt, perfiles }`: se acepta cualquiera de las dos formas
 * (`Array.isArray(data) ? data : data?.profiles ?? []`). Además cada miembro se
 * protege contra campos ausentes o `null` (`nombre`, `avatarUrl`, `bio`,
 * `cuentas`) para que el renderizado de React NUNCA excepciona (una excepción
 * en el árbol dejaría la pantalla en negro).
 *
 * Funciones puras: las cubren las pruebas unitarias (`tests/perfilesFrontend.test.ts`).
 */

/**
 * Normaliza UN miembro de la lista. Tolera cualquier forma parcial: sin
 * `discordId` queda como cadena vacía, sin `nombre` usa `Miembro`, sin
 * `avatarUrl` cae al embed determinista de Discord y sin `cuentas` (o con
 * `cuentas: null`) devuelve `[]`.
 */
export function normalizarMiembroPerfil(miembro: unknown): MiembroPerfil {
  const fuente = (miembro ?? {}) as Partial<MiembroPerfil>;
  const discordId = typeof fuente.discordId === 'string' ? fuente.discordId : '';
  const nombre = typeof fuente.nombre === 'string' ? fuente.nombre.trim() : '';
  const avatarUrl =
    typeof fuente.avatarUrl === 'string' && fuente.avatarUrl
      ? fuente.avatarUrl
      : discordDefaultAvatar(discordId);
  return {
    discordId,
    nombre: nombre || 'Miembro',
    avatarUrl,
    bio: fuente.bio ?? null,
    cuentas: Array.isArray(fuente.cuentas) ? fuente.cuentas : [],
  };
}

/**
 * Normaliza la respuesta COMPLETA: array raíz o envoltorio
 * `{ perfiles }`. Cualquier otra forma (null, basura, envoltorio sin array)
 * devuelve `[]` — la vista muestra su estado de lista vacía.
 */
export function normalizarRespuestaPerfiles(data: unknown): MiembroPerfil[] {
  const lista = Array.isArray(data)
    ? data
    : (data as PerfilesResponse | null | undefined)?.perfiles;
  if (!Array.isArray(lista)) return [];
  return lista.map((miembro) => normalizarMiembroPerfil(miembro));
}