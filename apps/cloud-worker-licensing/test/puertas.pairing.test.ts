// test/puertas.pairing.test.ts
//
// SEC-SESION (9.2) · Las rutas de la Main del emparejamiento (`/v1/pair/{create,pending,approve,
// reject}`) escriben su veto en cada ruta (`tenantAuth, soloLaMainVigente(…)`), sin esparcirlo desde una
// lista, y siguen vetando lo mismo: una Handy no emite ni aprueba códigos, tampoco con la sesión
// personal de una administradora (van fuera del TenantHub y no miran la sesión), y la Main sí. Por la
// `app` entera, con la central del negocio (`helpers/puertasDelDominio.ts`). Lo anónimo de la Handy
// (`claim`, `fetch-token`, `cancel`) sigue anónimo: `emparejamiento.test.ts`.

import { describe, expect, it } from "vitest";

import { HANDY, pedirComo, type Negocio } from "./helpers/negocioFirmado";
import { como, conElNegocio, deps, laMain, type Pedir, type Ruta } from "./helpers/puertasDelDominio";
import { app } from "../src/app";

/** La administradora, que entra en la Handy. */
const ADMIN = "0192f7a4-3b1c-7d2e-8f00-000000700001";

const DE_LA_MAIN: Ruta[] = [
	["POST", "/v1/pair/create", {}],
	["POST", "/v1/pair/pending", {}],
	["POST", "/v1/pair/approve", { pairCode: "ABC123" }],
	["POST", "/v1/pair/reject", { pairCode: "ABC123" }],
];

/** El estado y el error de cada ruta, por su nombre. */
async function errores(pedir: Pedir): Promise<Record<string, [number, unknown]>> {
	const out: Record<string, [number, unknown]> = {};
	for (const [metodo, ruta, cuerpo] of DE_LA_MAIN) {
		const r = await pedir(metodo, ruta, cuerpo);
		out[ruta] = [r.status, r.json?.error ?? null];
	}
	return out;
}

const vetadas = Object.fromEntries(DE_LA_MAIN.map(([, ruta]) => [ruta, [401, "forbidden_not_tpv"]]));

/** Los códigos que ha emitido el negocio, en la base central. */
const codigos = async (n: Negocio) => (await n.enCentral("SELECT COUNT(*) AS n FROM pair_requests WHERE tenant_id = ?;", n.tenantId))[0]?.n;

describe("SEC-SESION · /v1/pair: lo de la Main, sólo la Main", () => {
	it("una Handy, sin nadie o con una administradora dentro, forbidden_not_tpv y ningún código", async () => {
		await conElNegocio("puertas-pairing-handy", [], async (n) => {
			const sinNadie: Pedir = (metodo, ruta, cuerpo) => pedirComo(deps, app, n, HANDY, metodo, ruta, cuerpo);
			expect(await errores(sinNadie)).toEqual(vetadas);
			expect(await errores(await como(n, { idUsuario: ADMIN, rol: "Administrador" }))).toEqual(vetadas);
			expect(await codigos(n)).toBe(0);
		});
	});

	it("la Main emite el código y ve los pendientes", async () => {
		await conElNegocio("puertas-pairing-main", [], async (n) => {
			const main = laMain(n);
			const creado = await main("POST", "/v1/pair/create", {});
			expect(creado.status).toBe(200);
			expect(creado.json).toMatchObject({ ok: true });
			expect(await codigos(n)).toBe(1);
			expect((await main("POST", "/v1/pair/pending", {})).status).toBe(200);
		});
	});
});
