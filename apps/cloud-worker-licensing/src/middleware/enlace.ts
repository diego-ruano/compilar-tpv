// src/middleware/enlace.ts
//
// SEC-SESION · El enlace para trabajar de una Handy: N horas desde que se vincula
// (`devices.enlace_hasta_ms`, que escribe `recogerTokenDeLaHandyConEnlace`). Pasado el plazo, la Handy
// no trabaja (ni ficha) hasta que la vuelvan a vincular en la Main. La Main (rol `tpv`) no tiene
// enlace: pasa siempre.
//
// Esto es la comprobación, para el Worker y para el TenantHub: `tenantAuth` deja en el contexto el
// enlace de la fila del dispositivo (con la caché de un minuto de `resolverDevice`), y aquí se decide
// con él. Lo que se va a rechazar se relee antes de la base central SIN esa caché: una Handy que se
// acaba de volver a vincular tiene que trabajar ya, no al cabo de un minuto. Sobre esto se construyen
// las marcas de las rutas (`middleware/sesionPersonal.ts`): `sinSesion` (salvo con `sinEnlace`) y las
// de la sesión personal.
//
// El rechazo es `enlace_caducado` con un 403 (`lib/rechazosDeSesion.ts`), nunca un 401: el 401 es del
// aparato, y el cliente lo trata como «renueva el token», que no arregla nada.

import type { Context } from "hono";

import { enlaceVigente } from "../lib/deviceAuth";
import { enlaceCaducado } from "../lib/rechazosDeSesion";
import { getDb } from "../server/db";
import { releerDevice } from "../server/middleware/auth";

/**
 * ¿Puede trabajar el aparato de esta petición? La Main, siempre. Una Handy (o cualquier rol que no
 * sea `tpv`, también uno que falte: falla cerrado), con el enlace vigente; si el del contexto ya no lo
 * está, se relee la fila sin la caché, y el contexto queda con lo leído. Si sigue vencido (o la fila ya
 * no es la de un dispositivo vivo con su clave), lanza `enlace_caducado`.
 *
 * Necesita detrás de `tenantAuth` (el rol, el enlace, el negocio y el dispositivo) y la base central
 * (`getDb`), que se ve igual desde el Worker que desde el TenantHub.
 *
 * Con `fresco` relee la fila aunque el enlace del contexto esté vigente: es para quien le DICE a la
 * Handy hasta cuándo trabaja (el login). La caché sólo se queda vieja cuando el enlace se alarga, al
 * volver a vincularla, y lo guardado seguiría siendo la hora de antes, todavía en el futuro.
 */
export async function exigirEnlace(c: Context<any>, opciones: { fresco?: boolean } = {}): Promise<void> {
	if (c.get("rol") === "tpv") return;
	if (!opciones.fresco && enlaceVigente(c.get("enlaceHastaMs"), Date.now())) return;

	const fila = await releerDevice(getDb(c.env), c.get("tenantId"), c.get("deviceId"));
	if (fila.ok) {
		c.set("enlaceHastaMs", fila.enlaceHastaMs);
		if (fila.rol === "tpv" || enlaceVigente(fila.enlaceHastaMs, Date.now())) return;
	}
	throw enlaceCaducado();
}
