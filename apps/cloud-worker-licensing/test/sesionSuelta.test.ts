// test/sesionSuelta.test.ts
//
// SEC-SESION · El doble de las marcas de la sesión personal (`helpers/sesionSuelta.ts`), con un router
// de verdad montado suelto: la ruta ve a la persona que fija el test, y el test puede quitarle la
// sesión o el enlace para ver el rechazo, sin TenantHub ni base central. Las marcas de verdad se
// prueban por la `app` entera en `sesionPersonal.test.ts`.

import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cuerpoDeErrorConStatus } from "../src/lib/errorHttp";

vi.mock("../src/lib/enElHub", () => import("./helpers/rutaSuelta"));
vi.mock("../src/middleware/sesionPersonal", () => import("./helpers/sesionSuelta"));
vi.mock("../src/middleware/tenant", async (original) => ({
	...(await (original as any)()),
	tenantAuth: async (c: any, next: any) => {
		c.set("tenantId", "t-sesion-suelta");
		c.set("deviceId", "handy-suelta");
		const rol = c.req.header("x-rol-de-prueba");
		if (rol) c.set("rol", rol);
		await next();
	},
}));
/** Lo que ha preguntado la ruta a la base: el usuario de quien lee los permisos. */
const preguntados: unknown[] = [];
vi.mock("../src/lib/tenantClient", async (original) => ({
	...(await (original as any)()),
	tenantQuery: (_c: unknown, fn: (db: unknown) => unknown) =>
		fn({
			execute: async (s: { args: unknown[] }) => {
				preguntados.push(s.args[0]);
				return { columns: ["Nombre_Rol", "Permiso", "Estado"], rows: [["Camarero", "servicio.vender", "Activo"]] };
			},
		}),
}));

const { trabajadoresRoutes } = await import("../src/domains/trabajadores/trabajadores.routes");
const { fijarEnlace, fijarPersona, restablecerSesionSuelta } = await import("./helpers/sesionSuelta");

const app = new Hono();
app.route("/v1/trabajadores", trabajadoresRoutes);
app.onError((e: any, c) => c.json(cuerpoDeErrorConStatus(e), e.status ?? 500));

const pedir = (cabeceras: Record<string, string> = {}) => app.request("/v1/trabajadores/permisos", { headers: cabeceras });

afterEach(() => {
	restablecerSesionSuelta();
	preguntados.length = 0;
});

describe("el doble de la sesión personal en un router suelto", () => {
	it("por defecto pasa con un Administrador, y la ruta lee los permisos de quien fija el test", async () => {
		expect((await pedir()).status).toBe(200);
		expect(preguntados).toEqual(["usuario-de-prueba"]);

		fijarPersona({ idUsuario: "u-ana", idTrabajador: null, rol: "Camarero", permisos: ["servicio.vender"] });
		expect(await (await pedir()).json()).toEqual({ rol: "Camarero", permisos: ["servicio.vender"] });
		expect(preguntados).toEqual(["usuario-de-prueba", "u-ana"]);
	});

	it("sin sesión o sin enlace rechaza como las de verdad; la Main, sin persona, no tiene permisos", async () => {
		fijarPersona(null);
		const sinSesion = await pedir();
		expect([sinSesion.status, ((await sinSesion.json()) as any).error]).toEqual([403, "sesion_caducada"]);
		restablecerSesionSuelta();
		fijarEnlace(false);
		const sinEnlace = await pedir();
		expect([sinEnlace.status, ((await sinEnlace.json()) as any).error]).toEqual([403, "enlace_caducado"]);
		restablecerSesionSuelta();
		const deLaMain = await pedir({ "x-rol-de-prueba": "tpv" });
		expect([deLaMain.status, ((await deLaMain.json()) as any).error]).toEqual([403, "permiso_denegado"]);
		expect(preguntados).toEqual([]);
	});
});
