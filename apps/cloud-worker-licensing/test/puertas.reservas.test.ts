// test/puertas.reservas.test.ts
//
// SEC-SESION · Las puertas de `/v1/reservas` y del aviso al cliente de una reserva web
// (`POST /v1/reservas-web/avisos`), por la `app` entera: la petición sale firmada por la Handy, pasa por
// `tenantAuth` en el Worker, `alHub` la lleva al TenantHub del negocio y allí la marca de la ruta mira la
// sesión personal de verdad, abierta por `POST /v1/login/login` (`helpers/puertasDelDominio.ts`). Todo
// es `reservas.gestionar`, como los comandos de la Main (`reservas_*`), y el aviso, el permiso de las
// acciones que lo mandan (guardar y cancelar una reserva):
//
//   · una Handy sin sesión → 403 `sesion_caducada`;
//   · una persona sin el permiso (quien sólo cocina) → 403 `permiso_denegado`, sin escribir nada;
//   · con él → la ruta contesta lo suyo;
//   · la Main lee como siempre y manda sus avisos desde su cola, sin persona.
//
// Lo demás de la reserva web es de la Main y sigue vetado a una Handy (`rolEnLaIdentidad.test.ts`).
// Lo que hace cada ruta, con sus dobles, en `reservasBorrar`, `reservasWebAvisos`, `guardasEnElLote` y
// `lecturasPorPost`.

import { describe, expect, it } from "vitest";

import { OTRA_HANDY, type Negocio } from "./helpers/negocioFirmado";
import { como, conElNegocio, laMain, respuestas, sinNadie, todas, valor, type Ruta } from "./helpers/puertasDelDominio";

/** Camarera: lleva las reservas. */
const ANA = "0192f7a4-3b1c-7d2e-8f00-0000006a0a01";
/** Cocinero: no lleva reservas. */
const COCINERO = "0192f7a4-3b1c-7d2e-8f00-0000006c0c02";

const SEMILLA = [
	"INSERT INTO Reservas (ID_Reserva, Dia_YMD, Hora, Turno, Comensales, Estado, Origen) VALUES ('r1', '2030-05-10', '21:00', 'cena', 2, 'PROXIMA', 'TPV')",
	"INSERT INTO Reservas (ID_Reserva, Dia_YMD, Hora, Turno, Comensales, Estado, Origen) VALUES ('r2', '2030-05-11', '14:00', 'comida', 4, 'PROXIMA', 'TPV')",
];

/** El negocio con dos reservas y una Main conectada y lista. */
const conReservas = (nombre: string, prueba: (n: Negocio) => Promise<void>) =>
	conElNegocio(`puertas-reservas-${nombre}`, SEMILLA, prueba);

const LEER: Ruta[] = [
	["GET", "/v1/reservas/meta"],
	["GET", "/v1/reservas/mes?desde=2030-05-01&hasta=2030-05-31"],
	["POST", "/v1/reservas/buscar-cliente", { telefono: "600000000" }],
	["GET", "/v1/reservas/r1"],
];

const ESCRIBIR: Ruta[] = [
	["POST", "/v1/reservas", { dia_ymd: "2030-05-12", hora: "21:30", comensales: 2 }],
	["POST", "/v1/reservas/r1/cancelar"],
	["DELETE", "/v1/reservas/r2"],
];

/** El aviso al cliente de una reserva cancelada por el restaurante (`AvisoReservaWebInput`). */
const AVISO: Ruta = [
	"POST",
	"/v1/reservas-web/avisos",
	{
		id_aviso: "aviso-de-prueba-0001",
		id_reserva: "r1",
		tipo: "cancelada",
		dia_ymd: "2030-05-10",
		hora: "21:00",
		personas: 2,
		mesa: null,
		id_cliente: null,
		huella_correo: null,
	},
];

describe("SEC-SESION · /v1/reservas: todo pide reservas.gestionar", () => {
	it("sin sesión, sesion_caducada; sin el permiso, permiso_denegado y nada escrito; con él, entra", async () => {
		await conReservas("todo", async (n) => {
			const reservas = () => valor(n, "SELECT COUNT(*) FROM Reservas;");
			const estadoDeR1 = () => valor(n, "SELECT Estado FROM Reservas WHERE ID_Reserva = 'r1';");
			const RUTAS = [...LEER, ...ESCRIBIR];

			expect(await respuestas(sinNadie(n), RUTAS)).toEqual(todas(RUTAS, 403, "sesion_caducada"));
			const cocinero = await como(n, { idUsuario: COCINERO, rol: "Cocinero" });
			expect(await respuestas(cocinero, RUTAS)).toEqual(todas(RUTAS, 403, "permiso_denegado"));
			expect([await reservas(), await estadoDeR1()]).toEqual([2, "PROXIMA"]);

			const ana = await como(n, { idUsuario: ANA, rol: "Camarero", deviceId: OTRA_HANDY });
			expect(await respuestas(ana, RUTAS)).toEqual(todas(RUTAS, 200, null));
			expect((await ana("GET", "/v1/reservas/r1")).json).toMatchObject({ id_reserva: "r1" });
			// Una nueva, r1 cancelada y r2 borrada.
			expect([await reservas(), await estadoDeR1()]).toEqual([2, "CANCELADA"]);
		});
	});

	it("la Main lee como siempre", async () => {
		await conReservas("main", async (n) => {
			expect(await respuestas(laMain(n), LEER)).toEqual(todas(LEER, 200, null));
		});
	});
});

describe("SEC-SESION · /v1/reservas-web/avisos: el permiso de guardar y cancelar una reserva", () => {
	it("sin sesión, sesion_caducada; sin el permiso, permiso_denegado; con él, y la Main, la ruta decide", async () => {
		await conReservas("aviso", async (n) => {
			expect(await respuestas(sinNadie(n), [AVISO])).toEqual(todas([AVISO], 403, "sesion_caducada"));
			const cocinero = await como(n, { idUsuario: COCINERO, rol: "Cocinero" });
			expect(await respuestas(cocinero, [AVISO])).toEqual(todas([AVISO], 403, "permiso_denegado"));

			// Pasa la puerta y contesta la ruta: r1 es del TPV, y a nadie que no reservara por la web se le escribe.
			const ana = await como(n, { idUsuario: ANA, rol: "Camarero", deviceId: OTRA_HANDY });
			const deAna = await ana(...AVISO);
			expect([deAna.status, deAna.json?.error]).toEqual([409, "reserva_no_web"]);
			const deLaMain = await laMain(n)(...AVISO);
			expect([deLaMain.status, deLaMain.json?.error]).toEqual([409, "reserva_no_web"]);
		});
	});
});
