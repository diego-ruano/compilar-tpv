// test/imagenesSinPisar.test.ts
//
// SEC-SESION (9.2) · Subir una imagen (`PUT /v1/images/*`) no pide persona, así que no puede cambiar una
// que ya está: sería borrarla y poner otra sin la puerta del DELETE. Por la `app` entera, con el bucket
// de verdad, en `puertas.images.test.ts`; aquí, con un bucket doble, la carrera que allí no se puede
// provocar: la clave no estaba al mirarla, y otra subida la escribe antes que ésta (la escritura
// condicional, `If-None-Match: *`, no entra). Entonces se contesta por lo que ha quedado: los mismos
// bytes, ok; otros, 409.

import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/middleware/tenant", () => ({
	tenantAuth: async (c: any, next: () => Promise<void>) => {
		c.set("tenantId", "negocio-sin-pisar");
		// Una Handy con el enlace vigente, que es lo que pide la subida (`sinSesion`).
		c.set("rol", "handy");
		c.set("enlaceHastaMs", Date.now() + 60 * 60_000);
		await next();
	},
}));

import type { Env } from "../src/env";
import { imagesRoutes } from "../src/domains/images/images.routes";

const u32 = (x: number) => [(x >>> 24) & 255, (x >>> 16) & 255, (x >>> 8) & 255, x & 255];
/** Un PNG de 10×10 (la firma y el IHDR), con `cola` detrás para que sus bytes sean otros. */
const png = (...cola: number[]) =>
	new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, ...u32(10), ...u32(10), 8, 6, 0, 0, 0, 0, 0, 0, 0, ...cola]);

const RUTA = "images/productos/0190f3a1-7b2c-4d4e-8f00-123456789abc.png";

/**
 * Sube `bytes` a un bucket en el que la clave no está al mirarla, pero otra subida ha escrito `ganadora`
 * antes que ésta: la escritura condicional devuelve `null`.
 */
async function subirPerdiendoLaCarrera(bytes: Uint8Array, ganadora: Uint8Array) {
	const md5 = await crypto.subtle.digest("MD5", ganadora);
	let miradas = 0;
	const head = vi.fn(async () => (miradas++ === 0 ? null : { checksums: { md5 } }));
	const put = vi.fn(async () => null);
	const app = new Hono<{ Bindings: Env }>().route("/v1/images", imagesRoutes);
	const env = { IMAGES: { head, put } } as unknown as Env;
	const res = await app.request(`https://api.test/v1/images/${RUTA}`, { method: "PUT", body: bytes }, env);
	return { status: res.status, json: (await res.json()) as any, head, put };
}

describe("SEC-SESION · subir no pisa una imagen que ya está", () => {
	it("la escritura es condicional: sólo si la clave sigue sin estar", async () => {
		const { status, put } = await subirPerdiendoLaCarrera(png(), png());
		expect(status).toBe(200);
		expect(put).toHaveBeenCalledTimes(1);
		const opciones = (put.mock.calls[0] as unknown[])[2] as { onlyIf: Headers };
		expect(opciones.onlyIf.get("If-None-Match")).toBe("*");
	});

	it("la otra subida dejó los mismos bytes (el reintento de la cola): ok", async () => {
		const { status, json, head } = await subirPerdiendoLaCarrera(png(1), png(1));
		expect([status, json]).toEqual([200, { ok: true, key: `negocio-sin-pisar/${RUTA}` }]);
		expect(head).toHaveBeenCalledTimes(2);
	});

	it("la otra subida dejó otros bytes: 409 imagen_ya_subida", async () => {
		const { status, json } = await subirPerdiendoLaCarrera(png(1), png(2));
		expect([status, json?.error]).toEqual([409, "imagen_ya_subida"]);
	});
});
