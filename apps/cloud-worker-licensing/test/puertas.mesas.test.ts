// test/puertas.mesas.test.ts
//
// SEC-SESION · Las puertas de `/v1/mesas` (el plano, las comandas, sus líneas y la cocina), por la
// `app` entera: la petición sale firmada por la Handy, pasa por `tenantAuth` en el Worker, `alHub` la
// lleva al TenantHub del negocio y allí la marca de la ruta mira la sesión personal de verdad, abierta
// por `POST /v1/login/login` (`helpers/puertasDelDominio.ts`). Para cada grupo de rutas con la misma
// marca:
//
//   · una Handy sin sesión → 403 `sesion_caducada`;
//   · una persona sin el permiso → 403 `permiso_denegado` (las de `conSesion` no piden ninguno: entra
//     también quien sólo limpia, y la cocina lee el plano);
//   · con el permiso → la ruta contesta lo suyo;
//   · quién abre la comanda, quién se queda con ella, quién sirve la línea y quién la cocina es la
//     persona de la sesión, aunque el cuerpo traiga los ids de otra;
//   · la Main, que escribe en su base y no pide estas rutas, lee como siempre, y en las que necesitan
//     persona no tiene ninguna: `permiso_denegado`, sin escribir nada.
//
// Cobrar sigue siendo de la Main (`cobroSoloMain.test.ts`). Lo que hace cada ruta, con sus dobles, en
// `abrirORetomarMesa`, `mesasEstadoReserva`, `guardasEnElLote` y `lecturasPorPost`.

import { describe, expect, it } from "vitest";

import { OTRA_HANDY, type Negocio } from "./helpers/negocioFirmado";
import { como, conElNegocio, filas, laMain, respuestas, sinNadie, todas, valor, type Ruta } from "./helpers/puertasDelDominio";

/** Camarera: vende, cocina y lleva las reservas; no toca el plano. */
const ANA = "0192f7a4-3b1c-7d2e-8f00-0000000a0a01";
/** Camarero sin sesión: sus ids son los que se cuelan en los cuerpos. */
const PEDRO = "0192f7a4-3b1c-7d2e-8f00-0000000b0b02";
/** Cocinero: cocina, pero no vende ni lleva reservas. */
const COCINERO = "0192f7a4-3b1c-7d2e-8f00-0000000c0c03";
/** Limpieza: ningún permiso de servicio. */
const LIMPIEZA = "0192f7a4-3b1c-7d2e-8f00-0000000d0d04";
/** Encargada: también el plano. */
const ENCARGADA = "0192f7a4-3b1c-7d2e-8f00-0000000e0e05";

const SEMILLA = [
	"INSERT INTO Zonas (ID_Zona, Nombre_Zona) VALUES ('zona-1', 'Sala')",
	...["mesa-1", "mesa-2", "mesa-3", "mesa-4", "mesa-5", "mesa-6"].map(
		(m, i) =>
			`INSERT INTO Mesas (ID_Mesa, ID_Zona, Numero_Mesa, Capacidad, Ubicacion_X, Ubicacion_Y, Shape, Width, Height) VALUES ('${m}', 'zona-1', '${i + 1}', 4, 0, 0, 'rect', 80, 80)`,
	),
	"INSERT INTO Categorias_Producto (ID_Categoria, Nombre, Pasa_Cocina) VALUES ('cat-1', 'Cocina', 1)",
	"INSERT INTO Productos (ID_Producto, ID_Categoria, Nombre, Precio_Venta) VALUES ('cafe', 'cat-1', 'Café', 130)",
	`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre)
	 SELECT '${PEDRO}', ID_Rol, 'pedro@bar.test', 'h', 'Pedro' FROM Roles WHERE Nombre_Rol = 'Camarero'`,
	`INSERT INTO Trabajadores (ID_Trabajador, ID_Usuario) VALUES ('t-pedro', '${PEDRO}')`,
	"INSERT INTO Reservas (ID_Reserva, ID_Mesa, Dia_YMD, Hora, Turno, Comensales, Estado, Origen) VALUES ('r1', 'mesa-1', '2030-05-10', '21:00', 'cena', 2, 'PROXIMA', 'TPV')",
	// Abiertas, sin trabajador ni líneas.
	"INSERT INTO Comandas (ID_Comanda, Canal, ID_Mesa, Fecha_Hora_Apertura, Estado) VALUES ('c-abierta', 'MESA', 'mesa-2', '2026-11-14 10:00:00', 'Abierta')",
	"INSERT INTO Comandas (ID_Comanda, Canal, ID_Mesa, Fecha_Hora_Apertura, Estado) VALUES ('c-sin-nadie', 'MESA', 'mesa-5', '2026-11-14 10:00:00', 'Abierta')",
];

/** Una línea que espera en cocina, en su propia comanda. */
const EN_COCINA = [
	"INSERT INTO Comandas (ID_Comanda, Canal, ID_Mesa, Fecha_Hora_Apertura, Estado) VALUES ('c-cocina', 'MESA', 'mesa-6', '2026-11-14 10:00:00', 'Abierta')",
	"INSERT INTO Detalle_Comanda (ID_Detalle, ID_Comanda, ID_Producto, Cantidad, Precio_Unitario, Estado_Cocina) VALUES ('det-cocina', 'c-cocina', 'cafe', 1, 130, 'PENDIENTE')",
];

/** El negocio con su carta, sus mesas, a Pedro y una reserva, y una Main conectada y lista. */
function conMesas(nombre: string, prueba: (n: Negocio) => Promise<void>, extra: string[] = []) {
	return conElNegocio(`puertas-mesas-${nombre}`, [...SEMILLA, ...extra], prueba);
}

/** Ana, con su ficha de trabajador, entra en la Handy. */
const ana = (n: Negocio) => como(n, { idUsuario: ANA, rol: "Camarero", idTrabajador: "t-ana" });

/** Otra persona entra en la otra Handy (la sesión que hubiera en ese aparato se cierra). */
const enLaOtraHandy = (n: Negocio, idUsuario: string, rol: string) => como(n, { idUsuario, rol, deviceId: OTRA_HANDY });

// ─── Lo que se lee para servir: `conSesion` ───────────────────────────────────────────────────────

const LECTURAS: Ruta[] = [
	["GET", "/v1/mesas/layout"],
	["GET", "/v1/mesas/meta"],
	["GET", "/v1/mesas/comandas/mesa/mesa-2/abierta"],
	["GET", "/v1/mesas/comandas/c-abierta/lineas"],
	["GET", "/v1/mesas/categorias"],
	["GET", "/v1/mesas/productos/cat-1"],
	["POST", "/v1/mesas/productos/search", { query: "caf" }],
];

describe("SEC-SESION · /v1/mesas: lo que se lee para servir pide sólo la sesión", () => {
	it("sin sesión, sesion_caducada; con cualquier persona, también sin permisos, contesta; la Main lee como siempre", async () => {
		await conMesas("lecturas", async (n) => {
			expect(await respuestas(sinNadie(n), LECTURAS)).toEqual(todas(LECTURAS, 403, "sesion_caducada"));

			const limpieza = await enLaOtraHandy(n, LIMPIEZA, "Limpieza");
			expect(await respuestas(limpieza, LECTURAS)).toEqual(todas(LECTURAS, 200, null));
			// Lo que contestan es lo de la base.
			expect((await limpieza("GET", "/v1/mesas/comandas/mesa/mesa-2/abierta")).json).toMatchObject({ id_comanda: "c-abierta" });
			expect((await limpieza("POST", "/v1/mesas/productos/search", { query: "caf" })).json).toMatchObject([{ ID_Producto: "cafe" }]);

			expect(await respuestas(laMain(n), LECTURAS)).toEqual(todas(LECTURAS, 200, null));
		});
	});
});

// ─── Lo que escribe en una comanda: `servicio.vender` ─────────────────────────────────────────────

const VENDER: Ruta[] = [
	["POST", "/v1/mesas/comandas", { id_mesa: "mesa-3" }],
	["POST", "/v1/mesas/comandas/abrir-o-retomar", { id_mesa: "mesa-3" }],
	["PUT", "/v1/mesas/comandas/trabajador-if-null", { id_comanda: "c-abierta" }],
	["PUT", "/v1/mesas/comandas/reserva-if-null", { id_comanda: "c-abierta", id_reserva: "r1" }],
	["POST", "/v1/mesas/lineas", { id_comanda: "c-abierta", id_producto: "cafe", cantidad: 1 }],
	["POST", "/v1/mesas/lineas/remove-one-pending", { id_comanda: "c-abierta", id_producto: "cafe" }],
	["DELETE", "/v1/mesas/lineas/det-que-no-esta"],
	["PUT", "/v1/mesas/lineas/det-que-no-esta/nota", { nota: "sin hielo" }],
	["PUT", "/v1/mesas/lineas/det-que-no-esta/ingredientes", { cambios: [] }],
];

describe("SEC-SESION · /v1/mesas: lo que escribe en una comanda pide servicio.vender", () => {
	it("sin sesión, sesion_caducada; sin el permiso, permiso_denegado y nada escrito; con él, entra", async () => {
		await conMesas("vender", async (n) => {
			const comandas = () => valor(n, "SELECT COUNT(*) FROM Comandas;");
			const antes = await comandas();

			expect(await respuestas(sinNadie(n), VENDER)).toEqual(todas(VENDER, 403, "sesion_caducada"));
			const cocinero = await enLaOtraHandy(n, COCINERO, "Cocinero");
			expect(await respuestas(cocinero, VENDER)).toEqual(todas(VENDER, 403, "permiso_denegado"));
			expect(await comandas()).toBe(antes);
			expect(await valor(n, "SELECT ID_Trabajador FROM Comandas WHERE ID_Comanda = 'c-abierta';")).toBeNull();

			expect(await respuestas(await ana(n), VENDER)).toEqual(todas(VENDER, 200, null));
			expect(await valor(n, "SELECT ID_Trabajador FROM Comandas WHERE ID_Mesa = 'mesa-3';")).toBe("t-ana");
			expect(await valor(n, "SELECT ID_Reserva FROM Comandas WHERE ID_Comanda = 'c-abierta';")).toBe("r1");
		});
	});

	it("quien abre, se queda con la comanda o sirve la línea es la persona de la sesión, no el id del cuerpo", async () => {
		await conMesas("vender-actor", async (n) => {
			const deAna = await ana(n);
			const dePedro = { id_usuario: PEDRO, id_trabajador: "t-pedro" };
			const trabajadorDe = (donde: string) => valor(n, `SELECT ID_Trabajador FROM Comandas WHERE ${donde};`);

			expect((await deAna("POST", "/v1/mesas/comandas", { id_mesa: "mesa-3", ...dePedro })).status).toBe(200);
			expect(await trabajadorDe("ID_Mesa = 'mesa-3'")).toBe("t-ana");

			const retomada = await deAna("POST", "/v1/mesas/comandas/abrir-o-retomar", { id_mesa: "mesa-4", ...dePedro });
			expect([retomada.status, retomada.json?.comanda?.id_trabajador]).toEqual([200, "t-ana"]);

			const puesta = await deAna("PUT", "/v1/mesas/comandas/trabajador-if-null", { id_comanda: "c-abierta", ...dePedro });
			expect([puesta.status, puesta.json]).toEqual([200, true]);
			expect(await trabajadorDe("ID_Comanda = 'c-abierta'")).toBe("t-ana");

			const linea = await deAna("POST", "/v1/mesas/lineas", { id_comanda: "c-sin-nadie", id_producto: "cafe", cantidad: 1, ...dePedro });
			expect(linea.status).toBe(200);
			expect(await trabajadorDe("ID_Comanda = 'c-sin-nadie'")).toBe("t-ana");
			expect(await valor(n, "SELECT COUNT(*) FROM Comandas WHERE ID_Trabajador = 't-pedro';")).toBe(0);
		});
	});

	it("la Main no tiene persona: abrir una comanda por aquí es permiso_denegado, sin escribir nada", async () => {
		await conMesas("vender-main", async (n) => {
			const POR_LA_MAIN: Ruta[] = [
				["POST", "/v1/mesas/comandas", { id_mesa: "mesa-3", id_usuario: PEDRO }],
				["POST", "/v1/mesas/comandas/abrir-o-retomar", { id_mesa: "mesa-3", id_usuario: PEDRO }],
				["PUT", "/v1/mesas/comandas/trabajador-if-null", { id_comanda: "c-abierta", id_usuario: PEDRO }],
				["POST", "/v1/mesas/lineas", { id_comanda: "c-abierta", id_producto: "cafe", cantidad: 1, id_usuario: PEDRO }],
			];
			expect(await respuestas(laMain(n), POR_LA_MAIN)).toEqual(todas(POR_LA_MAIN, 403, "permiso_denegado"));
			expect(await valor(n, "SELECT COUNT(*) FROM Comandas WHERE ID_Mesa = 'mesa-3';")).toBe(0);
			expect(await valor(n, "SELECT COUNT(*) FROM Detalle_Comanda;")).toBe(0);
		});
	});
});

// ─── El plano y la reserva desde la mesa ──────────────────────────────────────────────────────────

describe("SEC-SESION · /v1/mesas: el plano pide plano.gestionar y la reserva desde la mesa, reservas.gestionar", () => {
	it("guardar el plano", async () => {
		await conMesas("plano", async (n) => {
			const plano: Ruta[] = [["POST", "/v1/mesas/layout", { salons: [] }]];
			expect(await respuestas(sinNadie(n), plano)).toEqual(todas(plano, 403, "sesion_caducada"));
			// Una camarera no toca el plano.
			expect(await respuestas(await ana(n), plano)).toEqual(todas(plano, 403, "permiso_denegado"));
			expect(await valor(n, "SELECT COUNT(*) FROM Mesas;")).toBe(6);
			expect(await respuestas(await enLaOtraHandy(n, ENCARGADA, "Encargado"), plano)).toEqual(todas(plano, 200, null));
		});
	});

	it("marcar desde la mesa que el cliente ha llegado", async () => {
		await conMesas("reserva", async (n) => {
			const llega: Ruta[] = [["PUT", "/v1/mesas/reservas/r1/estado", { estado: "ACTIVA" }]];
			const estado = () => valor(n, "SELECT Estado FROM Reservas WHERE ID_Reserva = 'r1';");
			expect(await respuestas(sinNadie(n), llega)).toEqual(todas(llega, 403, "sesion_caducada"));
			expect(await respuestas(await enLaOtraHandy(n, COCINERO, "Cocinero"), llega)).toEqual(todas(llega, 403, "permiso_denegado"));
			expect(await estado()).toBe("PROXIMA");
			expect(await respuestas(await ana(n), llega)).toEqual(todas(llega, 200, null));
			expect(await estado()).toBe("ACTIVA");
		});
	});
});

// ─── La cocina: `servicio.cocina` ─────────────────────────────────────────────────────────────────

const COCINA: Ruta[] = [
	["GET", "/v1/mesas/kitchen/today-pending"],
	["PUT", "/v1/mesas/kitchen/line-state", { id_detalle: "det-cocina", estado: "PREPARADO", id_usuario_cocinero: PEDRO }],
];

describe("SEC-SESION · /v1/mesas: la cocina pide servicio.cocina", () => {
	it("sin sesión, sesion_caducada; sin el permiso, permiso_denegado; quien la cocina es la persona de la sesión", async () => {
		await conMesas(
			"cocina",
			async (n) => {
				const linea = async () =>
					(await filas(n, "SELECT Estado_Cocina AS estado, ID_Usuario_Cocinero AS cocinero FROM Detalle_Comanda WHERE ID_Detalle = 'det-cocina';"))[0];
				expect(await respuestas(sinNadie(n), COCINA)).toEqual(todas(COCINA, 403, "sesion_caducada"));
				expect(await respuestas(await enLaOtraHandy(n, LIMPIEZA, "Limpieza"), COCINA)).toEqual(todas(COCINA, 403, "permiso_denegado"));
				expect(await linea()).toEqual({ estado: "PENDIENTE", cocinero: null });

				expect(await respuestas(await enLaOtraHandy(n, COCINERO, "Cocinero"), COCINA)).toEqual(todas(COCINA, 200, null));
				// El id de Pedro en el cuerpo no cuenta.
				expect(await linea()).toEqual({ estado: "PREPARADO", cocinero: COCINERO });

				// La Main no tiene persona que poner como cocinero.
				const deLaMain: Ruta[] = [["PUT", "/v1/mesas/kitchen/line-state", { id_detalle: "det-cocina", estado: "PENDIENTE" }]];
				expect(await respuestas(laMain(n), deLaMain)).toEqual(todas(deLaMain, 403, "permiso_denegado"));
				expect(await linea()).toEqual({ estado: "PREPARADO", cocinero: COCINERO });
			},
			EN_COCINA,
		);
	});
});
