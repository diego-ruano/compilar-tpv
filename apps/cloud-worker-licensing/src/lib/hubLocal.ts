// src/lib/hubLocal.ts
//
// ¿La petición en curso se está ejecutando dentro del TenantHub de su negocio? (`lib/enElHub.ts`)
//
// Lo sabe un `AsyncLocalStorage` que abre el DO al ejecutar la ruta (`MotorTenantHub.ejecutarRuta`).
// No es estado del módulo: cada petición ve sólo el suyo, y el de un negocio nunca lo ve otro aunque
// compartan isolate. Con él, las tres piezas que hablan con el DO —`tenantAuth`, las lecturas
// (`tenantClient.ts`) y las escrituras (`hub.ts`)— usan lo que tienen al lado en vez de un RPC.

import { AsyncLocalStorage } from "node:async_hooks";
import type { Base } from "./sql";

import type { ApplyParams, IdentidadDelWorker, ResultadoAplicacion } from "../durableObjects/tenantHub.rpc";
import type { SesionComprobada } from "../durableObjects/tenantHub.sesiones";

export type HubLocal = {
	/** Quién pregunta, ya comprobado por el Worker. */
	identidad: IdentidadDelWorker;
	/** La base del negocio: el SQLite de este mismo DO. */
	base: () => Promise<Base>;
	/**
	 * La misma base, en bruto: el `SqlStorage` del DO, ya aprovisionado y con el esquema al día. Es
	 * para lo que no puede pagar un objeto por fila: los volcados de sync recorren su cursor una vez
	 * (`domains/sync/volcado.ts`). Todo lo demás lee por `base`.
	 */
	sql: () => Promise<SqlStorage>;
	/** El motor de escrituras del DO, sin pasar por RPC. */
	aplicar: (params: ApplyParams) => Promise<ResultadoAplicacion>;
	/** ¿Tiene ya su base este negocio? */
	estaAprovisionado: () => boolean;
	/** El alta: el esquema y el administrador inicial (`MotorTenantHub.aprovisionar`). */
	aprovisionar: () => Promise<{ reused: boolean }>;
	// SEC-SESION · La sesión personal de las Handy (`durableObjects/tenantHub.sesiones.ts`). Las tres
	// pasan antes por la base del negocio, como `base` y `sql` (restaurando, sin aprovisionar o con la
	// migración fallida contestan lo de siempre), y sólo la primera crea la tabla. Las usa
	// `middleware/sesionPersonal.ts`: ninguna ruta escribe en una tabla `_*`.
	/** Abre la sesión de `idUsuario` en el aparato (pisa la que tuviera) y devuelve su token. */
	abrirSesionPersonal: (deviceId: string, idUsuario: string, huella: string) => Promise<string>;
	/** La persona de la sesión del aparato con ese token, o por qué no vale. */
	sesionPersonal: (deviceId: string, token: string | null) => Promise<SesionComprobada>;
	/** El logout: cierra la sesión del aparato si es la de ese hash de token. */
	cerrarSesionPersonal: (deviceId: string, tokenHash: string) => Promise<void>;
};

const enCurso = new AsyncLocalStorage<HubLocal>();

/** Ejecuta `fn` como una petición que corre dentro del TenantHub de `hub.identidad.tenantId`. */
export function dentroDelHub<T>(hub: HubLocal, fn: () => Promise<T>): Promise<T> {
	return enCurso.run(hub, fn);
}

/**
 * El TenantHub en el que se ejecuta la petición en curso, o `null` si corre en el Worker. Con
 * `tenantId`, sólo si es el de ese negocio: lo de otro negocio sigue yendo por RPC.
 */
export function hubLocal(tenantId?: string): HubLocal | null {
	const hub = enCurso.getStore();
	if (!hub) return null;
	return tenantId === undefined || hub.identidad.tenantId === tenantId ? hub : null;
}
