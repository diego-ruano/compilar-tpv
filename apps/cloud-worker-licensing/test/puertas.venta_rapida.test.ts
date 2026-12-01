// test/puertas.venta_rapida.test.ts
//
// SEC-SESION · Las puertas de `/v1/venta-rapida` (la barra), por la `app` entera: la petición sale
// firmada por la Handy, pasa por `tenantAuth` en el Worker, `alHub` la lleva al TenantHub del negocio y
// allí la marca de la ruta mira la sesión personal de verdad, abierta por `POST /v1/login/login`
// (`helpers/puertasDelDominio.ts`). En la Main todos los `vr_*` piden `servicio.vender`, también las
// lecturas, y aquí igual:
//
//   · una Handy sin sesión → 403 `sesion_caducada`;
//   · una persona sin `servicio.vender` (quien sólo cocina) → 403 `permiso_denegado`, sin escribir nada;
//   · con él → la ruta contesta lo suyo;
//   · quien abre un ticket es la persona de la sesión, aunque el cuerpo traiga el id de otra; y la
//     Main, que no pide estas rutas, no tiene persona: `permiso_denegado`;
//   · cobrar sigue siendo de la Main, también con sesión.
//
// Lo que hace cada ruta, con sus dobles, en `borrarTicketConCobro`, `guardasEnElLote` y
// `lecturasPorPost`.

import { describe, expect, it } from "vitest";

import { OTRA_HANDY, type Negocio } from "./helpers/negocioFirmado";
import { como, conElNegocio, laMain, respuestas, sinNadie, todas, valor, type Ruta } from "./helpers/puertasDelDominio";

/** Camarera: vende. */
const ANA = "0192f7a4-3b1c-7d2e-8f00-0000001a0a01";
/** Camarero sin sesión: sus ids son los que se cuelan en los cuerpos. */
const PEDRO = "0192f7a4-3b1c-7d2e-8f00-0000001b0b02";
/** Cocinero: no vende. */
const COCINERO = "0192f7a4-3b1c-7d2e-8f00-0000001c0c03";
/** Encargada sin ficha de trabajador: vende, pero no tiene a quién poner de responsable. */
const ENCARGADA = "0192f7a4-3b1c-7d2e-8f00-0000001e0e04";

const SEMILLA = [
	"INSERT INTO Categorias_Producto (ID_Categoria, Nombre) VALUES ('cat-1', 'Bar')",
	"INSERT INTO Productos (ID_Producto, ID_Categoria, Nombre, Precio_Venta) VALUES ('cafe', 'cat-1', 'Café', 130)",
	`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre)
	 SELECT '${PEDRO}', ID_Rol, 'pedro@bar.test', 'h', 'Pedro' FROM Roles WHERE Nombre_Rol = 'Camarero'`,
	`INSERT INTO Trabajadores (ID_Trabajador, ID_Usuario) VALUES ('t-pedro', '${PEDRO}')`,
	"INSERT INTO Comandas (ID_Comanda, Canal, Fecha_Hora_Apertura, Estado) VALUES ('ticket-1', 'BARRA', '2026-11-14 10:00:00', 'Abierta')",
	"INSERT INTO Detalle_Comanda (ID_Detalle, ID_Comanda, ID_Producto, Cantidad, Precio_Unitario) VALUES ('det-1', 'ticket-1', 'cafe', 1, 130)",
	"INSERT INTO Comandas (ID_Comanda, Canal, Fecha_Hora_Apertura, Estado) VALUES ('ticket-vacio', 'BARRA', '2026-11-14 09:00:00', 'Abierta')",
];

/** El negocio con su carta, a Pedro y dos tickets abiertos, y una Main conectada y lista. */
const conBarra = (nombre: string, prueba: (n: Negocio) => Promise<void>) => conElNegocio(`puertas-barra-${nombre}`, SEMILLA, prueba);

/** Ana, con su ficha de trabajador, entra en la Handy. */
const ana = (n: Negocio) => como(n, { idUsuario: ANA, rol: "Camarero", idTrabajador: "t-ana" });

const RUTAS: Ruta[] = [
	["GET", "/v1/venta-rapida/categorias"],
	["GET", "/v1/venta-rapida/productos/cat-1"],
	["POST", "/v1/venta-rapida/productos/search", { query: "caf" }],
	["GET", "/v1/venta-rapida/comandas"],
	["GET", "/v1/venta-rapida/comandas/ticket-1/lineas"],
	["GET", "/v1/venta-rapida/comandas/ticket-1/ticket-detalles"],
	["POST", "/v1/venta-rapida/index-rows", { ids: ["ticket-1"] }],
	["POST", "/v1/venta-rapida/comandas/barra", { id_comanda: "ticket-nuevo" }],
	["POST", "/v1/venta-rapida/lineas", { id_detalle: "det-nueva", id_comanda: "ticket-1", id_producto: "cafe", cantidad: 1 }],
	["PUT", "/v1/venta-rapida/lineas/nota", { id_detalle: "det-nueva", nota: "con leche" }],
	["POST", "/v1/venta-rapida/lineas/delete-if-unpaid", { id_comanda: "ticket-1", id_detalle: "det-nueva" }],
	["POST", "/v1/venta-rapida/lineas/remove-last-unpaid", { id_comanda: "ticket-1", id_producto: "cafe" }],
	["POST", "/v1/venta-rapida/comandas/delete-if-safe", { id_comanda: "ticket-vacio" }],
];

describe("SEC-SESION · /v1/venta-rapida: todo pide servicio.vender", () => {
	it("sin sesión, sesion_caducada; sin el permiso, permiso_denegado y nada escrito; con él, cada ruta contesta", async () => {
		await conBarra("vender", async (n) => {
			expect(await respuestas(sinNadie(n), RUTAS)).toEqual(todas(RUTAS, 403, "sesion_caducada"));

			const cocinero = await como(n, { idUsuario: COCINERO, rol: "Cocinero", deviceId: OTRA_HANDY });
			expect(await respuestas(cocinero, RUTAS)).toEqual(todas(RUTAS, 403, "permiso_denegado"));
			expect(await valor(n, "SELECT COUNT(*) FROM Comandas;")).toBe(2);
			expect(await valor(n, "SELECT COUNT(*) FROM Detalle_Comanda;")).toBe(1);

			expect(await respuestas(await ana(n), RUTAS)).toEqual(todas(RUTAS, 200, null));
			// Lo que han hecho: el ticket nuevo abierto, la línea añadida y quitada, y la del principio
			// quitada por «la última»; el ticket vacío, borrado.
			expect(await valor(n, "SELECT ID_Trabajador FROM Comandas WHERE ID_Comanda = 'ticket-nuevo';")).toBe("t-ana");
			expect(await valor(n, "SELECT COUNT(*) FROM Detalle_Comanda;")).toBe(0);
			expect(await valor(n, "SELECT COUNT(*) FROM Comandas WHERE ID_Comanda = 'ticket-vacio';")).toBe(0);
		});
	});

	it("quien abre el ticket es la persona de la sesión, no el id del cuerpo; la Main no tiene persona", async () => {
		await conBarra("actor", async (n) => {
			const r = await (await ana(n))("POST", "/v1/venta-rapida/comandas/barra", {
				id_comanda: "ticket-de-ana",
				id_trabajador: "t-pedro",
				id_usuario: PEDRO,
			});
			expect([r.status, r.json]).toEqual([200, { ok: true, id_comanda: "ticket-de-ana" }]);
			expect(await valor(n, "SELECT ID_Trabajador FROM Comandas WHERE ID_Comanda = 'ticket-de-ana';")).toBe("t-ana");

			// Una persona sin ficha de trabajador abre el ticket sin responsable, como en la Main.
			const sinFicha = await como(n, { idUsuario: ENCARGADA, rol: "Encargado", deviceId: OTRA_HANDY });
			const suyo = await sinFicha("POST", "/v1/venta-rapida/comandas/barra", { id_comanda: "ticket-sin-ficha", id_trabajador: "t-pedro" });
			expect(suyo.status).toBe(200);
			expect(await valor(n, "SELECT ID_Trabajador FROM Comandas WHERE ID_Comanda = 'ticket-sin-ficha';")).toBeNull();

			const porLaMain: Ruta[] = [["POST", "/v1/venta-rapida/comandas/barra", { id_comanda: "ticket-de-la-main", id_trabajador: "t-pedro" }]];
			expect(await respuestas(laMain(n), porLaMain)).toEqual(todas(porLaMain, 403, "permiso_denegado"));
			expect(await valor(n, "SELECT COUNT(*) FROM Comandas WHERE ID_Comanda = 'ticket-de-la-main';")).toBe(0);
		});
	});

	it("cobrar sigue siendo de la Main, también con sesión", async () => {
		await conBarra("cobro", async (n) => {
			const r = await (await ana(n))("POST", "/v1/venta-rapida/cobrar-fraccionado", {
				id_comanda: "ticket-1",
				metodo: "Efectivo",
				importe_total: 130,
				detalles: ["det-1"],
			});
			expect([r.status, r.json?.error]).toEqual([403, "cobro_solo_en_main"]);
			expect(await valor(n, "SELECT COUNT(*) FROM Pagos;")).toBe(0);
		});
	});
});
