// test/todaRutaConSesionLaPide.test.ts
//
// SEC-SESION · Cada ruta que pide persona, pedida por una Handy SIN sesión personal, contesta
// 403 `sesion_caducada`. Por la `app` entera: la petición sale firmada como la del cliente Rust, pasa
// por `tenantAuth` en el Worker, `alHub` la lleva al TenantHub y la marca decide dentro con la sesión de
// verdad (`helpers/puertasDelDominio.ts`). La Handy tiene el enlace vigente: lo único que le falta es la
// persona.
//
// Las rutas salen del fuente: las que llevan `conSesion(…)`, `conPermiso(…)`, `soloAdministrador()` o
// `conSesionFueraDelHub(…)` en su cadena o en el `use("*")` de su router. Que TODA ruta autenticada lleve
// una marca, y una sola, lo vigila `todaRutaDeclaraSuPuerta.node.test.ts` con el analizador de
// TypeScript; aquí se comprueba que la marca hace lo que dice. Para que este barrido, que es de
// expresiones regulares (en workerd no hay analizador), no se deje ninguna ruta sin decirlo, cada
// router autenticado se compara con lo que la `app` tiene registrado de verdad (`app.routes`).
//
// Las rutas con cuerpo se piden con uno que no vale: la marca va delante del validador, y la Handy
// tiene que llevarse su 403, no un 400 que le describe el schema (`vetoAntesDelCuerpo.test.ts`).

import { describe, expect, it, vi } from "vitest";

import { conElNegocio, respuestas, sinNadie, todas, type Ruta } from "./helpers/puertasDelDominio";
import { app } from "../src/app";

// Unas ciento cincuenta peticiones a la `app` entera, cada una con su viaje al TenantHub.
vi.setConfig({ testTimeout: 180_000 });

/** Leer el fuente con `?raw` (Vite): dentro del pool de workers no hay `node:fs`. */
const fuentes = import.meta.glob("../src/domains/**/*.routes.ts", {
	query: "?raw",
	import: "default",
	eager: true,
}) as Record<string, string>;
const appFuente = Object.values(
	import.meta.glob("../src/app.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0];

/** Dónde monta la `app` cada router (`app.route("/v1/cuentas", cuentasRoutes)`). */
const MONTAJES = new Map([...appFuente.matchAll(/app\.route\(\s*"([^"]+)",\s*(\w+)\s*\)/g)].map((m) => [m[2], m[1]] as const));

/** Las marcas que piden una persona con su sesión. */
const PIDE_PERSONA = /\b(?:conSesion|conPermiso|soloAdministrador|conSesionFueraDelHub)\s*\(/;
const AUTENTICA = /\btenantAuth\b/;

/**
 * Rutas que piden persona, escritas a mano: lo que no se puede perder. Si a una le quitan la marca, o
 * el barrido deja de ver su router, sale aquí. Una por marca y por router con rutas de la Handy.
 */
const CONOCIDAS = [
	"GET /v1/clientes/overview",
	"POST /v1/cuentas/entradas",
	"GET /v1/cuentas/cierres",
	"POST /v1/email/enviar-pedido",
	"DELETE /v1/images/*",
	"GET /v1/inventario/productos",
	"POST /v1/inventario/productos",
	"GET /v1/mesas/layout",
	"POST /v1/mesas/comandas",
	"POST /v1/mesas/lineas",
	"GET /v1/notificaciones",
	"POST /v1/notificaciones",
	"POST /v1/pedidos-proveedor",
	"GET /v1/proveedores",
	"GET /v1/reservas/meta",
	"POST /v1/reservas-web/avisos",
	"GET /v1/stats/mesas",
	"POST /v1/tareas/:id/finalizar",
	"POST /v1/tareas/:id/finalizar-asignacion",
	"GET /v1/tareas/mias",
	"GET /v1/trabajadores/permisos",
	"DELETE /v1/trabajadores/:id",
	"POST /v1/venta-rapida/lineas",
	"PATCH /v1/configuracion/business",
];

/** La cadena de middlewares de un registro, sin el handler ni los comentarios. */
function cadenaDe(fuente: string, desde: number): string {
	const resto = fuente.slice(desde);
	const fin = resto.search(/\n\}?\);/);
	const bloque = fin === -1 ? resto : resto.slice(0, fin);
	const handler = bloque.search(/\basync\s*\(\s*c\s*\)/);
	return (handler === -1 ? bloque : bloque.slice(0, handler)).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

type RutaDelFuente = { ruta: string; router: string; pidePersona: boolean };

/** Cada ruta de cada router montado, con si pide persona; y qué routers pasan por `tenantAuth`. */
function delFuente(): { rutas: RutaDelFuente[]; autenticados: Set<string> } {
	const rutas: RutaDelFuente[] = [];
	const autenticados = new Set<string>();
	for (const fuente of Object.values(fuentes)) {
		const usos = [...fuente.matchAll(/^(\w+)\.use\(\s*"\*",([\s\S]*?)\);/gm)].map((m) => ({
			router: m[1],
			cadena: m[2].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, ""),
		}));
		for (const m of fuente.matchAll(/^(\w+)\.(post|get|put|patch|delete)\(\s*\n?\s*"([^"]+)"/gm)) {
			const [, router, verbo, camino] = m;
			const prefijo = MONTAJES.get(router);
			if (prefijo === undefined) continue;
			const cadena = cadenaDe(fuente, m.index!);
			const delRouter = usos.filter((u) => u.router === router).map((u) => u.cadena);
			if ([cadena, ...delRouter].some((c) => AUTENTICA.test(c))) autenticados.add(router);
			rutas.push({
				ruta: `${verbo.toUpperCase()} ${camino === "/" ? prefijo : prefijo + camino}`,
				router,
				pidePersona: [cadena, ...delRouter].some((c) => PIDE_PERSONA.test(c)),
			});
		}
	}
	return { rutas, autenticados };
}

/** Lo que la `app` tiene registrado como ruta (sin los `use` ni los preflight), bajo `prefijo`. */
function registradasBajo(prefijo: string): string[] {
	const vistas = app.routes
		.filter((r) => r.method !== "ALL" && r.method !== "OPTIONS")
		.filter((r) => r.path === prefijo || r.path.startsWith(`${prefijo}/`))
		.map((r) => `${r.method} ${r.path}`);
	return [...new Set(vistas)].sort();
}

/** El camino que se pide: cada parámetro, `x`; el resto del camino de una imagen, una que vale. */
const caminoDe = (plantilla: string) =>
	plantilla.replace(/:\w+/g, "x").replace("*", "images/productos/0190f3a1-7b2c-4d4e-8f00-123456789abc.jpg");

const { rutas, autenticados } = delFuente();
const conPersona = rutas.filter((r) => r.pidePersona).map((r) => r.ruta);

describe("SEC-SESION: cada ruta que pide persona rechaza a la Handy sin sesión", () => {
	it("el barrido del fuente ve todas las rutas de cada router autenticado, y las conocidas", () => {
		expect(autenticados.size).toBeGreaterThan(20);
		for (const router of autenticados) {
			const prefijo = MONTAJES.get(router)!;
			const delBarrido = [...new Set(rutas.filter((r) => r.router === router).map((r) => r.ruta))].sort();
			expect(delBarrido, `${router} (${prefijo}): lo que lee el barrido no es lo que la app registra`).toEqual(
				registradasBajo(prefijo),
			);
		}
		expect(conPersona).toEqual(expect.arrayContaining(CONOCIDAS));
		expect(conPersona.length).toBeGreaterThan(120);
	});

	it("pedidas por una Handy sin sesión personal, todas contestan 403 sesion_caducada", async () => {
		const pedidas: Ruta[] = conPersona.map((r) => {
			const [metodo, plantilla] = r.split(" ");
			const conCuerpo = metodo !== "GET" && metodo !== "DELETE";
			return [metodo, caminoDe(plantilla), conCuerpo ? { esto: "no vale" } : undefined];
		});
		await conElNegocio("toda-ruta-con-sesion", [], async (n) => {
			expect(await respuestas(sinNadie(n), pedidas)).toEqual(todas(pedidas, 403, "sesion_caducada"));
		});
	});
});
