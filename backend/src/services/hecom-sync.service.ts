import type { RowDataPacket } from 'mysql2/promise';
import { pool } from '../config/database';
import { normalizarFechaHora } from '../utils/datetime';
import { logger } from '../utils/logger';

/** Esperas antes de cada reintento ante fallos transitorios (red, timeout, HTTP 5xx). */
const ESPERAS_REINTENTO_MS = [2000, 6000, 15000];

interface NombreFila extends RowDataPacket {
  nombre: string;
}

function variable(nombre: string): string {
  return process.env[nombre]?.trim() ?? '';
}

function esperar(ms: number): Promise<void> {
  return new Promise((resolver) => setTimeout(resolver, ms));
}

/**
 * La hora guardada es de pared en Lima, sin zona.
 * Hecom Club hace `new Date(timestamp)` en un servidor UTC: sin offset,
 * "09:20" se lee como 09:20 UTC y se muestra como 04:20 en Lima.
 * El sufijo -05:00 conserva los mismos dígitos de reloj.
 */
function timestampLima(valor: unknown): string {
  const texto = String(valor ?? '').trim();
  const pared = normalizarFechaHora(texto);
  if (!pared) return texto;
  return `${pared.replace(' ', 'T')}-05:00`;
}

/** Nombre actual del colaborador. Si la consulta falla, la marcacion se envia sin nombre. */
async function nombreDeColaborador(pin: string): Promise<string> {
  try {
    const [filas] = await pool.query<NombreFila[]>(
      'SELECT nombre FROM asist_empleados WHERE pin = ? LIMIT 1',
      [pin],
    );
    return filas[0]?.nombre?.trim() ?? '';
  } catch (error) {
    logger.error('No se pudo leer el nombre del colaborador para Hecom Club', { pin, error });
    return '';
  }
}

/**
 * Avisa a Hecom Club de una marcacion ya confirmada en MySQL.
 * Sin URL o sin secreto no hace nada. Un fallo de red no se propaga.
 * Reintenta solo fallos transitorios; un 4xx se registra y no se repite.
 */
export async function sincronizarMarcacion(marca: any): Promise<void> {
  const url = variable('HECOM_SYNC_URL');
  const secreto = variable('HECOM_SYNC_SECRET');
  if (!url || !secreto) return;

  const pin = String(marca.pin);
  const nombre = typeof marca.nombre === 'string' && marca.nombre.trim()
    ? marca.nombre.trim()
    : await nombreDeColaborador(pin);
  const cuerpo = {
    biotimeUserId: pin,
    tipo: Number(marca.tipo_evento),
    timestamp: timestampLima(marca.fecha_hora),
    rawId: Number(marca.id),
    ...(nombre ? { nombre } : {}),
  };
  const json = JSON.stringify(cuerpo);

  let ultimoFallo: unknown = null;
  for (let intento = 0; intento <= ESPERAS_REINTENTO_MS.length; intento += 1) {
    if (intento > 0) await esperar(ESPERAS_REINTENTO_MS[intento - 1] ?? 0);
    try {
      const respuesta = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-BioTime-Sync-Secret': secreto,
        },
        body: json,
        signal: AbortSignal.timeout(8000),
      });
      if (respuesta.ok) return;
      if (respuesta.status < 500) {
        logger.error('Hecom Club rechazo la marcacion', {
          rawId: cuerpo.rawId,
          estado: respuesta.status,
        });
        return;
      }
      ultimoFallo = `HTTP ${respuesta.status}`;
    } catch (error) {
      ultimoFallo = error;
    }
  }

  logger.error('Hecom Club no recibio la marcacion', {
    rawId: cuerpo.rawId,
    intentos: ESPERAS_REINTENTO_MS.length + 1,
    error: ultimoFallo,
  });
}
