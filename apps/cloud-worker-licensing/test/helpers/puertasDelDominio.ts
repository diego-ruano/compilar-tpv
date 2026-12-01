// test/helpers/puertasDelDominio.ts
//
// SEC-SESION · Lo que comparten los `puertas.<dominio>.test.ts` (uno por dominio del worker: mesas, venta
// rápida, inventario, proveedores, pedidos, correo, estadísticas, clientes, cuentas, imágenes, tareas,
// notificaciones, trabajadores, configuración, reservas y emparejamiento): pedir a la `app` entera como
// la Handy sin nadie dentro, como una persona con su sesión abierta por `POST /v1/login/login`
// (`pedirComoPersona`) o como la Main, y comparar lo que contesta un grupo de rutas con la misma marca de
// una vez.
//
// Sin `vi.mock`: la petición sale firmada, pasa por `tenantAuth` en el Worker, `alHub` la lleva al
// TenantHub del negocio y la marca mira la sesión de verdad (`helpers/negocioFirmado.ts`).

import { conNegocioFirmado, enLaBaseDe, HANDY, MAIN, pedirComo, pedirComoPersona, pedirConSesion, type Negocio, type Persona, type Respuesta } from "./negocioFirmado";
import { enElHub } from "./hub";
import { app } from "../../src/app";
import { firmarSesion } from "../../src/lib/sesion";
import { olvidarLicenciasCacheadas } from "../../src/lib/licenciaEnUso";

export const deps = { firmarSesion, olvidarLicenciasCacheadas };

/** Una ruta: el método, el camino y, si lo lleva, el cuerpo. */
export type Ruta = [metodo: string, ruta: string, cuerpo?: unknown];

/** Quien pide: la Handy sin nadie, una persona en su Handy o la Main. */
export type Pedir = (metodo: string, ruta: string, cuerpo?: unknown) => Promise<Respuesta>;

/** El estado y el código de cada ruta, por su nombre, pedidas en orden. */
export async function respuestas(pedir: Pedir, rutas: Ruta[]): Promise<Record<string, [number, unknown]>> {
	const out: Record<string, [number, unknown]> = {};
	for (const [metodo, ruta, cuerpo] of rutas) {
		const r = await pedir(metodo, ruta, cuerpo);
		out[`${metodo} ${ruta}`] = [r.status, r.json?.code ?? null];
	}
	return out;
}

/** Lo que se espera de todas: el mismo estado y el mismo código. */
export function todas(rutas: Ruta[], status: number, code: string | null): Record<string, [number, unknown]> {
	return Object.fromEntries(rutas.map(([metodo, ruta]) => [`${metodo} ${ruta}`, [status, code]]));
}

/** La Handy del negocio, firmada y con el enlace vigente, sin nadie dentro (ni la cabecera de la sesión). */
export const sinNadie =
	(n: Negocio): Pedir =>
	(metodo, ruta, cuerpo) =>
		pedirConSesion(deps, app, n, HANDY, null, metodo, ruta, cuerpo);

/** La Main del negocio, que no tiene sesión personal. */
export const laMain =
	(n: Negocio): Pedir =>
	(metodo, ruta, cuerpo) =>
		pedirComo(deps, app, n, MAIN, metodo, ruta, cuerpo);

/**
 * `persona` entra en su Handy (en `HANDY`, salvo que diga otra: la sesión que hubiera en ese aparato
 * se cierra) y se pide como ella. Se siembra con `Sin_PIN` y su entrada fichada.
 */
export async function como(n: Negocio, persona: Persona): Promise<Pedir> {
	const p = await pedirComoPersona(deps, app, n, persona);
	return (metodo, ruta, cuerpo) => p.pedir(metodo, ruta, cuerpo);
}

/**
 * El negocio `nombre` con `semilla` en su base y una Main conectada y lista (las escrituras de una
 * Handy sólo entran así). Lleva también la otra Handy (`OTRA_HANDY`); `enlaceDeLaHandy` cambia el
 * enlace de `HANDY` (por defecto, el de una recién vinculada).
 */
export function conElNegocio(
	nombre: string,
	semilla: string[],
	prueba: (n: Negocio, hub: any) => Promise<void>,
	opciones: { enlaceDeLaHandy?: number | null } = {},
): Promise<void> {
	return conNegocioFirmado(
		deps,
		nombre,
		async (n, hub) => {
			hub.isMainConnected = () => true;
			hub.isMainReady = () => true;
			await enLaBaseDe(n, (sql) => {
				for (const s of semilla) sql.exec(s);
			});
			await prueba(n, hub);
		},
		{ otraHandy: true, ...opciones },
	);
}

/** Las filas de una consulta a la base del negocio. */
export function filas(n: Negocio, consulta: string, ...args: unknown[]): Promise<Record<string, unknown>[]> {
	return enElHub(n.tenantId, (hub: any) => hub.state.storage.sql.exec(consulta, ...args).toArray());
}

/** El primer valor de la primera fila de una consulta (o `null`). */
export async function valor(n: Negocio, consulta: string, ...args: unknown[]): Promise<unknown> {
	const [fila] = await filas(n, consulta, ...args);
	return fila ? Object.values(fila)[0] : null;
}

/**
 * Lo que pasa «entre la marca y el lote» (seguridad-7): `antes` corre en el TenantHub justo antes de
 * aplicar cada escritura, después de que la ruta haya pasado su marca. Devuelve cómo dejar de hacerlo.
 * Se apoya en que `ctxRutas` lee `applyInternalCommandIdempotent` de la instancia al llamar.
 */
export function entreLaMarcaYElLote(hub: any, antes: (sql: any) => void): () => void {
	const original = hub.applyInternalCommandIdempotent;
	hub.applyInternalCommandIdempotent = (params: unknown) => {
		antes(hub.state.storage.sql);
		return original.call(hub, params);
	};
	return () => {
		hub.applyInternalCommandIdempotent = original;
	};
}

/** Un rol nuevo, `nombre`, con exactamente estas capacidades del catálogo. */
export function rolCon(nombre: string, permisos: string[]): string[] {
	const id = `rol-${nombre.toLowerCase().replace(/[^a-z]/g, "-")}`;
	return [
		`INSERT INTO Roles (ID_Rol, Nombre_Rol) VALUES ('${id}', '${nombre}')`,
		...permisos.map((p) => `INSERT INTO Roles_Permisos (ID_Rol_Permiso, ID_Rol, Permiso) VALUES ('${id}-${p}', '${id}', '${p}')`),
	];
}
