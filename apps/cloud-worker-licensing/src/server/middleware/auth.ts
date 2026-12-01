// src/server/middleware/auth.ts
import type { Base } from "../../lib/sql";

import { cargarDevice, estaRevocado, normalizarRol } from "../../lib/deviceAuth";
import { leerBearer, RechazoDeAutenticacion, verificarSesion, type ClaimsSesion } from "../../lib/sesion";
import { quitarComillas } from "../../lib/texto";
import { b64ToBytes } from "../utils/base64";
import { sha256HexBytes, sha256HexStr } from "../utils/crypto";
import { ed25519Verify, bytesExactos, TOPE_FIRMA_B64 } from "../utils/ed25519";

export type AuthClaims = ClaimsSesion;

// Cache de pubkeys de dispositivos (scope de isolate de CF Worker).
// La pubkey no cambia tras el pairing, así que 60 s de TTL es suficiente para
// eliminar el round-trip a la central DB en cada petición sin riesgo real
// (la revocación puede tardar hasta 60 s en hacer efecto, aceptable en un TPV).
//
// Con la pubkey se guarda el rol de la misma fila (`tpv` | `handy`), que tampoco cambia tras el
// alta: es el que viaja al TenantHub con la identidad (`lib/enElHub.ts`) para que los vetos de rol
// que corren dentro no vuelvan a la base central. Vive lo que la entrada, ni un segundo más: una
// baja se nota en los dos a la vez, y lo que no es un dispositivo vivo con su clave no se guarda.
//
// SEC-SESION: y hasta cuándo trabaja la Handy (`enlace_hasta_ms`), que sí cambia al volver a
// vincularla. Por eso un enlace vencido no se da por bueno con lo guardado: quien va a rechazar por
// él relee la fila sin la caché (`releerDevice`, desde `middleware/enlace.ts`) y la deja al día.
type DeviceCacheEntry = { pubB64: string; rol: string; enlaceHastaMs: number | null; expiresAtMs: number };
const devicePubkeyCache = new Map<string, DeviceCacheEntry>();
const DEVICE_CACHE_TTL_MS = 60_000;

function deviceCacheKey(tenantId: string, deviceId: string): string {
	return `${tenantId}:${deviceId}`;
}

/**
 * El token y lo que afirma. Devuelve también el token porque el device-proof lo cubre con su
 * hash: quien autentica y quien comprueba la firma tienen que ver exactamente la misma cadena.
 * Un token que no vale lanza `RechazoDeAutenticacion`.
 */
export async function verifyJwt(env: any, req: Request): Promise<{ token: string; claims: AuthClaims }> {
	const token = leerBearer(req);
	if (!token) throw new RechazoDeAutenticacion("missing_token");

	return { token, claims: await verificarSesion(env, token) };
}

/**
 * Estado del dispositivo para firmar: o su pubkey, o el motivo exacto por el que no.
 *
 * Los tres motivos se distinguen a propósito. Antes los tres devolvían
 * `device_pubkey_not_registered`, así que un dispositivo **revocado** decía "no tienes
 * pubkey registrada" — un mensaje que apunta al sitio equivocado y convierte un
 * diagnóstico de diez segundos en una investigación. Además `device_revoked` sí está en el
 * catálogo compartido de códigos (`ErrorCode::DeviceRevoked`), así que el cliente puede
 * ramificar: la sync deja de reintentar en bucle y la UI enseña un texto que se entiende.
 */
type EstadoDevice =
	| { ok: true; pubB64: string; rol: string; enlaceHastaMs: number | null }
	| { ok: false; error: "device_not_registered" | "device_revoked" | "device_pubkey_not_registered" };

async function resolverDevice(
	dbCentral: Base,
	tenantId: string,
	deviceId: string,
): Promise<EstadoDevice> {
	const key = deviceCacheKey(tenantId, deviceId);
	const hit = devicePubkeyCache.get(key);
	if (hit && hit.expiresAtMs > Date.now()) {
		return { ok: true, pubB64: hit.pubB64, rol: hit.rol, enlaceHastaMs: hit.enlaceHastaMs };
	}
	return releerDevice(dbCentral, tenantId, deviceId);
}

/**
 * SEC-SESION · Lo mismo que `resolverDevice`, pero de la fila de la base central sin mirar la caché,
 * que queda al día con lo leído. Es lo que hace quien va a rechazar a una Handy por el enlace vencido
 * (`middleware/enlace.ts`): una que se acaba de volver a vincular tiene que trabajar ya, no al cabo del
 * minuto que vive la entrada guardada.
 */
export async function releerDevice(
	dbCentral: Base,
	tenantId: string,
	deviceId: string,
): Promise<EstadoDevice> {
	const key = deviceCacheKey(tenantId, deviceId);
	const fila = await cargarDevice(dbCentral, tenantId, deviceId);

	// Nada de esto se cachea: si el dispositivo se registra, se readmite o le llega su
	// pubkey, la comprobación vuelve a la BD en la siguiente petición.
	if (!fila) {
		devicePubkeyCache.delete(key);
		return { ok: false, error: "device_not_registered" };
	}
	if (estaRevocado(fila)) {
		devicePubkeyCache.delete(key);
		return { ok: false, error: "device_revoked" };
	}

	const pubB64 = String(fila.device_pubkey_b64 || "").trim();
	if (!pubB64) {
		devicePubkeyCache.delete(key);
		return { ok: false, error: "device_pubkey_not_registered" };
	}

	const rol = normalizarRol(fila.role);
	const enlaceHastaMs = fila.enlace_hasta_ms;
	devicePubkeyCache.set(key, { pubB64, rol, enlaceHastaMs, expiresAtMs: Date.now() + DEVICE_CACHE_TTL_MS });
	return { ok: true, pubB64, rol, enlaceHastaMs };
}

/**
 * Verifica el “device proof”:
 * msg = "{ts}\n{METHOD}\n{PATH}\n{sha256(token)}\n{sha256(body)}"
 *
 * `rawBody` son los **bytes** del cuerpo tal cual llegaron (vacío si no hay). Cubrirlos con la
 * firma (FABLE-E) es lo que impide alterar el contenido de una petición ya firmada; antes la firma
 * solo ataba método y ruta.
 *
 * ⚠️ **Bytes, no texto.** Quien llame a esto tiene que leer el cuerpo como `arrayBuffer`. Leerlo
 * con `text()` lo decodifica como UTF-8, y un cuerpo binario —la subida de imágenes manda un
 * JPEG— pierde ahí todos los bytes que no forman un carácter válido: el hash deja de cuadrar y la
 * petición muere con `bad_device_signature` aunque la clave y la firma sean perfectas. En Hono,
 * `c.req.arrayBuffer()` queda cacheado y el handler puede seguir usando `c.req.json()` después.
 *
 * ⚠️ El formato debe ser idéntico al de `sign_device_proof` (`tpv-infra-licensing/src/device.rs`).
 *
 * Devuelve el rol de la fila del dispositivo (`tpv` | `handy`, normalizado), que sale de la misma
 * consulta que su clave pública: quien autentica ya lo tiene y no hace falta volver a por él. Y,
 * de la misma fila, hasta cuándo trabaja si es una Handy (SEC-SESION, `enlace_hasta_ms`).
 *
 * Lo que no vale lanza `RechazoDeAutenticacion`; un fallo al leer el dispositivo en la base central
 * sale tal cual, que no es un rechazo.
 */
export async function verifyDeviceProofOrThrow(
	req: Request,
	dbCentral: Base,
	claims: { tenantId: string; deviceId: string },
	bearerToken: string,
	rawBody: Uint8Array
): Promise<{ rol: string; enlaceHastaMs: number | null }> {
	const tsStr = (req.headers.get("X-Device-Ts") || "").trim();
	const sigCabecera = req.headers.get("X-Device-Sig") || "";
	// AUD-33: una firma son 88 caracteres. Más larga se rechaza antes de tocarla y de leer la base.
	if (sigCabecera.length > TOPE_FIRMA_B64) throw new RechazoDeAutenticacion("bad_device_signature");
	const sigB64Raw = sigCabecera.trim();
	if (!tsStr || !sigB64Raw) throw new RechazoDeAutenticacion("missing_device_proof");

	const ts = Number(tsStr);
	if (!Number.isFinite(ts)) throw new RechazoDeAutenticacion("bad_device_ts");

	const now = Date.now();
	const MAX_SKEW_MS = 2 * 60 * 1000;
	if (Math.abs(now - ts) > MAX_SKEW_MS) throw new RechazoDeAutenticacion("device_ts_out_of_range");

	const dev = await resolverDevice(dbCentral, claims.tenantId, claims.deviceId);
	if (!dev.ok) throw new RechazoDeAutenticacion(dev.error);
	const pubB64 = dev.pubB64;

	const url = new URL(req.url);
	const tokenHash = await sha256HexStr(bearerToken);
	const bodyHash = await sha256HexBytes(rawBody ?? new Uint8Array());
	const msg = `DEVICE_PROOF\n${ts}\n${req.method.toUpperCase()}\n${url.pathname}${url.search}\n${tokenHash}\n${bodyHash}`;

	// por si llega con comillas (AUD-33: recorriendo los extremos, no con una expresión regular)
	const sigB64 = quitarComillas(sigB64Raw);

	try {
		const pubU8 = bytesExactos(b64ToBytes(pubB64));
		const sigU8 = bytesExactos(b64ToBytes(sigB64));
		const payloadU8 = bytesExactos(new TextEncoder().encode(msg));

		const ok = await ed25519Verify(sigU8, payloadU8, pubU8);
		if (!ok) throw new Error("bad_device_signature");
	} catch (e: any) {
		// `cause`: sin ella se pierde la traza del fallo original (una firma mal formada y un
		// error de la cripto llegan indistinguibles al log).
		throw new RechazoDeAutenticacion(`verify_failed: ${String(e?.message || e)}`, { cause: e });
	}
	return { rol: dev.rol, enlaceHastaMs: dev.enlaceHastaMs };
}
