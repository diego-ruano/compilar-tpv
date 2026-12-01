// test/puertas.images.test.ts
//
// SEC-SESION (9.2) · Las puertas de `/v1/images`, que se quedan en el Worker (son de R2 y de la caché
// del edge), por la `app` entera, con la sesión personal de verdad y el bucket del entorno de pruebas:
//
//   · subir (`PUT`) no pide persona: la cola de imágenes de la Handy sube también después del logout;
//     sí el enlace del aparato;
//   · borrar (`DELETE`) pide la persona de la sesión, que el Worker le pregunta al TenantHub por RPC
//     (`autorizarPersona`), con el permiso de la carpeta, como `images_delete` en la Main: el logo, ser
//     Administrador; los productos y las categorías, `catalogo.editar`; los proveedores,
//     `proveedores.gestionar`; los alérgenos, sólo la sesión. Lo que no se deja borrar sigue en el
//     bucket. La Main borra sin persona;
//   · bajar (`POST /download`) es de la Main y no pide persona; a una Handy, el enlace;
//   · con el enlace del aparato vencido, `enlace_caducado` en las tres, antes que nada.

import { env as entorno } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { HANDY, MAIN, peticionFirmada, type Negocio } from "./helpers/negocioFirmado";
import { como, conElNegocio, deps, laMain, sinNadie, type Pedir } from "./helpers/puertasDelDominio";
import { app } from "../src/app";

const env = entorno as any;

const JEFA = "0192f7a4-3b1c-7d2e-8f00-00000007a1a1";
const ANA = "0192f7a4-3b1c-7d2e-8f00-00000007b2b2";
const LOLA = "0192f7a4-3b1c-7d2e-8f00-00000007c3c3";

const CARPETAS = ["logo", "productos", "categorias", "proveedores", "alergenos"] as const;
type Carpeta = (typeof CARPETAS)[number];

/** La cabecera de un PNG de 10×10: lo que mira la subida (la firma y el IHDR). */
const u32 = (x: number) => [(x >>> 24) & 255, (x >>> 16) & 255, (x >>> 8) & 255, x & 255];
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, ...u32(10), ...u32(10), 8, 6, 0, 0, 0, 0, 0, 0, 0]);

/** Una imagen de la carpeta, con su nombre (un UUID cada vez). */
const imagen = (carpeta: Carpeta) => `images/${carpeta}/${crypto.randomUUID()}.png`;

/** Lo que hay en el bucket con esa ruta, para el negocio. */
async function enElBucket(n: Negocio, ruta: string): Promise<boolean> {
	return (await env.IMAGES.get(`${n.tenantId}/${ruta}`)) !== null;
}

/** Una imagen de cada carpeta, ya en el bucket. */
async function unaDeCada(n: Negocio): Promise<Record<Carpeta, string>> {
	const rutas = Object.fromEntries(CARPETAS.map((c) => [c, imagen(c)])) as Record<Carpeta, string>;
	for (const ruta of Object.values(rutas)) await env.IMAGES.put(`${n.tenantId}/${ruta}`, PNG);
	return rutas;
}

/** Lo que contesta borrar cada una, por carpeta: el estado y el código. */
async function borrar(pedir: Pedir, rutas: Record<Carpeta, string>): Promise<Record<Carpeta, [number, unknown]>> {
	const out = {} as Record<Carpeta, [number, unknown]>;
	for (const carpeta of CARPETAS) {
		const r = await pedir("DELETE", `/v1/images/${rutas[carpeta]}`);
		out[carpeta] = [r.status, r.json?.code ?? null];
	}
	return out;
}

/** Sube `bytes` (`PNG`) a `ruta` firmado por `deviceId`, sin sesión personal (como la cola de imágenes). */
async function subir(n: Negocio, deviceId: string, ruta: string, bytes: Uint8Array = PNG) {
	const res = await app.request(
		await peticionFirmada(deps, n, deviceId, "PUT", `/v1/images/${ruta}`, { bytes, cabeceras: { "content-type": "image/png" } }),
		undefined,
		{ ...env, ...n.entorno },
	);
	const json: any = await res.json();
	// El identificador (`error`): el `code` de un 409 es el genérico, `conflict`.
	return [res.status, json?.error ?? json?.code ?? null] as const;
}

/** Otro PNG de 10×10: la misma cabecera con otros bytes detrás. */
const OTRO_PNG = new Uint8Array([...PNG, 1, 2, 3, 4]);

describe("SEC-SESION · /v1/images", () => {
	it("subir no pide persona; bajar tampoco; borrar, la sesión con el permiso de la carpeta", async () => {
		await conElNegocio("puertas-imagenes", [], async (n) => {
			// La cola sube sin nadie dentro (también tras el logout), y la Main igual.
			const subida = imagen("productos");
			expect(await subir(n, HANDY, subida)).toEqual([200, null]);
			expect(await subir(n, MAIN, imagen("logo"))).toEqual([200, null]);
			expect(await enElBucket(n, subida)).toBe(true);

			// Bajar: de la Main, y lo que da ya es público por el GET.
			const bajada = await laMain(n)("POST", "/v1/images/download", { rel_path: subida });
			expect(bajada.status).toBe(200);

			// Borrar sin nadie dentro: no se toca nada.
			const rutas = await unaDeCada(n);
			expect(await borrar(sinNadie(n), rutas)).toEqual(
				Object.fromEntries(CARPETAS.map((c) => [c, [403, "sesion_caducada"]])),
			);

			// Quien limpia sólo borra lo que no pide nada más que la sesión (un alérgeno).
			const lola = await como(n, { idUsuario: LOLA, rol: "Limpieza" });
			expect(await borrar(lola, rutas)).toEqual({
				logo: [403, "permiso_denegado"],
				productos: [403, "permiso_denegado"],
				categorias: [403, "permiso_denegado"],
				proveedores: [403, "permiso_denegado"],
				alergenos: [200, null],
			});
			expect(await enElBucket(n, rutas.productos)).toBe(true);
			expect(await enElBucket(n, rutas.alergenos)).toBe(false);

			// La encargada, la carta y los proveedores; el logo, no.
			const ana = await como(n, { idUsuario: ANA, rol: "Encargado" });
			const deAna = await unaDeCada(n);
			expect(await borrar(ana, deAna)).toEqual({
				logo: [403, "permiso_denegado"],
				productos: [200, null],
				categorias: [200, null],
				proveedores: [200, null],
				alergenos: [200, null],
			});
			expect(await enElBucket(n, deAna.logo)).toBe(true);
			expect(await enElBucket(n, deAna.productos)).toBe(false);

			// El logo, el Administrador; y la Main, sin persona, cualquiera.
			const jefa = await como(n, { idUsuario: JEFA, rol: "Administrador" });
			expect((await jefa("DELETE", `/v1/images/${deAna.logo}`)).status).toBe(200);
			expect(await enElBucket(n, deAna.logo)).toBe(false);
			const deLaMain = await unaDeCada(n);
			expect(await borrar(laMain(n), deLaMain)).toEqual(Object.fromEntries(CARPETAS.map((c) => [c, [200, null]])));
		});
	});

	// SEC-SESION (9.2) · Subir no pide persona, así que no puede servir para cambiar una imagen que ya
	// está: sería borrarla y poner otra, sin la puerta del DELETE. `save_image` estrena un UUID cada vez,
	// y lo único que vuelve a subir una clave es el reintento de la cola, con los mismos bytes.
	it("subir a una clave que ya está: con los mismos bytes, ok sin reescribirla; con otros, 409 y la imagen intacta", async () => {
		await conElNegocio("puertas-imagenes-sin-pisar", [], async (n) => {
			const ruta = imagen("logo");
			const clave = `${n.tenantId}/${ruta}`;
			expect(await subir(n, MAIN, ruta)).toEqual([200, null]);
			const antes = await env.IMAGES.head(clave);

			// El reintento de la cola (aquí, desde la Handy): ok, y el objeto es el mismo de antes.
			expect(await subir(n, HANDY, ruta)).toEqual([200, null]);
			expect((await env.IMAGES.head(clave))?.version).toBe(antes.version);

			// Otros bytes, sin nadie dentro (o desde la propia Main): no se pisa.
			expect(await subir(n, HANDY, ruta, OTRO_PNG)).toEqual([409, "imagen_ya_subida"]);
			expect(await subir(n, MAIN, ruta, OTRO_PNG)).toEqual([409, "imagen_ya_subida"]);
			const despues = await env.IMAGES.get(clave);
			expect(despues.version).toBe(antes.version);
			expect(new Uint8Array(await despues.arrayBuffer())).toEqual(PNG);
			// Y la escritura de la ruta, la condicional, tampoco pisa una que ya está (dos subidas a la vez).
			expect(await env.IMAGES.put(clave, OTRO_PNG, { onlyIf: new Headers({ "If-None-Match": "*" }) })).toBeNull();
			expect((await env.IMAGES.head(clave))?.version).toBe(antes.version);
		});
	});

	it("con el enlace del aparato vencido, enlace_caducado al subir, bajar y borrar", async () => {
		await conElNegocio(
			"puertas-imagenes-enlace",
			[],
			async (n) => {
				const ruta = imagen("productos");
				await env.IMAGES.put(`${n.tenantId}/${ruta}`, PNG);
				expect(await subir(n, HANDY, imagen("productos"))).toEqual([403, "enlace_caducado"]);
				const bajar = await sinNadie(n)("POST", "/v1/images/download", { rel_path: ruta });
				expect([bajar.status, bajar.json?.code]).toEqual([403, "enlace_caducado"]);
				const borrado = await sinNadie(n)("DELETE", `/v1/images/${ruta}`);
				expect([borrado.status, borrado.json?.code]).toEqual([403, "enlace_caducado"]);
				expect(await enElBucket(n, ruta)).toBe(true);
			},
			{ enlaceDeLaHandy: Date.now() - 60_000 },
		);
	});
});
