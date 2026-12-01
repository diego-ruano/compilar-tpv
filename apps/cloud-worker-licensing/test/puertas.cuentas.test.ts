// test/puertas.cuentas.test.ts
//
// SEC-SESION · Las puertas de `/v1/cuentas`, por la `app` entera y con la sesión personal de verdad
// (`helpers/puertasDelDominio.ts`). Las lecturas piden la capacidad de su comando en la Main: los
// cobros, `cuentas.cobros` (un camarero la tiene); los gastos y el resumen, `cuentas.gastos`; los
// cierres, `caja.cerrar` (las dos, sólo el Administrador). Sin sesión, `sesion_caducada`; sin la
// capacidad, `permiso_denegado`. Las escrituras siguen siendo de la Main (`soloLaMainEscribeCaja`, con
// o sin sesión), y anular ya no firma con el `id_usuario` del cuerpo: la Main no tiene persona en la
// nube, y la ruta falla cerrada sin tocar el cobro. Los vetos, en `anularSoloMain` y `cobroSoloMain`.

import { describe, expect, it } from "vitest";

import { como, conElNegocio, filas, laMain, respuestas, sinNadie, todas, type Ruta } from "./helpers/puertasDelDominio";

const JEFA = "0192f7a4-3b1c-7d2e-8f00-00000006a1a1";
const LUIS = "0192f7a4-3b1c-7d2e-8f00-00000006b2b2";
const LOLA = "0192f7a4-3b1c-7d2e-8f00-00000006c3c3";

const SEMILLA = [
	"INSERT INTO Comandas (ID_Comanda, Canal, Fecha_Hora_Apertura, Fecha_Hora_Cierre, Estado) VALUES ('c-1', 'BARRA', '2026-11-30 10:00:00', '2026-11-30 10:05:00', 'Pagada')",
	"INSERT INTO Pagos (ID_Pago, ID_Comanda, Fecha_Hora, Metodo_Pago, Importe_Total, Tipo) VALUES ('p-1', 'c-1', '2026-11-30 10:05:00', 'Efectivo', 300, 'TOTAL')",
];

const MES = { del: "2026-11-01", al: "2026-11-30" };
const COBROS: Ruta[] = [["POST", "/v1/cuentas/entradas", MES]];
const GASTOS: Ruta[] = [
	["POST", "/v1/cuentas/salidas", MES],
	["POST", "/v1/cuentas/resumen", MES],
];
const CIERRES: Ruta[] = [
	["GET", "/v1/cuentas/cierres/ultimo"],
	["GET", "/v1/cuentas/cierres"],
	["GET", "/v1/cuentas/cierres/cierre-1"],
];
const LECTURAS = [...COBROS, ...GASTOS, ...CIERRES];

/** Pedro, un camarero, sería quien firmaba la anulación si la ruta se fiara del cuerpo. */
const PEDRO = "0192f7a4-3b1c-7d2e-8f00-00000006d4d4";
const ESCRITURAS: Ruta[] = [
	["POST", "/v1/cuentas/gastos", { concepto: "Luz", importe: 1000, fecha: "2026-11-30" }],
	["PUT", "/v1/cuentas/pagos/p-1", { fecha_hora: "2026-11-30 10:06:00", metodo: "Tarjeta", importe: 300 }],
	["POST", "/v1/cuentas/pagos/p-1/anular", { id_usuario: PEDRO, motivo: "Mesa equivocada" }],
];

describe("SEC-SESION · /v1/cuentas", () => {
	it("cada lectura con su capacidad; sin sesión, sesion_caducada", async () => {
		await conElNegocio("puertas-cuentas-lecturas", SEMILLA, async (n) => {
			expect(await respuestas(sinNadie(n), LECTURAS)).toEqual(todas(LECTURAS, 403, "sesion_caducada"));

			const lola = await como(n, { idUsuario: LOLA, rol: "Limpieza" });
			expect(await respuestas(lola, LECTURAS)).toEqual(todas(LECTURAS, 403, "permiso_denegado"));

			// Un camarero ve los cobros, y no los gastos ni los cierres.
			const luis = await como(n, { idUsuario: LUIS, rol: "Camarero" });
			expect(await respuestas(luis, LECTURAS)).toEqual({
				...todas(COBROS, 200, null),
				...todas([...GASTOS, ...CIERRES], 403, "permiso_denegado"),
			});

			const jefa = await como(n, { idUsuario: JEFA, rol: "Administrador" });
			expect(await respuestas(jefa, LECTURAS)).toEqual(todas(LECTURAS, 200, null));
			expect(await respuestas(laMain(n), LECTURAS)).toEqual(todas(LECTURAS, 200, null));
		});
	});

	it("las escrituras siguen siendo de la Main, y anular no firma con el id del cuerpo", async () => {
		await conElNegocio("puertas-cuentas-escrituras", SEMILLA, async (n) => {
			const jefa = await como(n, { idUsuario: JEFA, rol: "Administrador" });
			for (const [metodo, ruta, cuerpo] of ESCRITURAS) {
				const r = await jefa(metodo, ruta, cuerpo);
				expect([r.status, r.json?.error], ruta).toEqual([403, "caja_solo_en_main"]);
			}

			// La Main pasa el veto, pero no tiene persona en la nube que firme la anulación.
			const anular = await laMain(n)("POST", "/v1/cuentas/pagos/p-1/anular", { id_usuario: PEDRO, motivo: "Mesa equivocada" });
			expect([anular.status, anular.json?.code]).toEqual([403, "permiso_denegado"]);
			expect(await filas(n, "SELECT Estado, Anulado_Por FROM Pagos WHERE ID_Pago = 'p-1'")).toEqual([{ Estado: "ACTIVO", Anulado_Por: null }]);
		});
	});
});
