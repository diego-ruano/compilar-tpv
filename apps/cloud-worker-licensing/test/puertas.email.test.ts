// test/puertas.email.test.ts
//
// SEC-SESION · La puerta de `POST /v1/email/enviar-pedido`, por la `app` entera y con la sesión personal
// de verdad (`helpers/puertasDelDominio.ts`): desde una Handy, la persona de la sesión con
// `pedidos.gestionar`, como el comando `email_enviar_pedido` de la Main. Sin sesión, `sesion_caducada`,
// y sin la capacidad, `permiso_denegado`: en los dos, antes de leer el cuerpo, sin gastar cupo ni
// mandar nada. La Main sigue enviando sus pedidos por aquí, sin persona. Lo que hace la ruta, en
// `correoEnElHub`, `correoTopeDiario` y `correoTopeDiarioConcurrente`.

import { describe, expect, it } from "vitest";

import { como, conElNegocio, laMain, sinNadie } from "./helpers/puertasDelDominio";

const ANA = "0192f7a4-3b1c-7d2e-8f00-00000003a1a1";
const LUIS = "0192f7a4-3b1c-7d2e-8f00-00000003b2b2";

const SEMILLA = [
	"UPDATE Business_Settings SET Business_Name = 'Bar Pepe', Telefono = '950 000 000' WHERE ID = 1",
	"UPDATE Contact_Settings SET Contact_Email = 'bar@pepe.test' WHERE ID = 1",
	"INSERT INTO Proveedores (ID_Proveedor, Nombre_Empresa, Email) VALUES ('pv1', 'Bebidas del Sur', 'pedidos@bebidas.test')",
];

const RUTA = "/v1/email/enviar-pedido";

/** Un pedido con su propia clave de envío (la misma clave sería el reintento del anterior). */
const pedido = (i: number) => ({
	email_destino: "pedidos@bebidas.test",
	nombre_proveedor: "Bebidas del Sur",
	notas: "Lo de siempre",
	lineas: [{ nombre_producto: "Cerveza", cantidad: 3, precio_unitario: 1250, unidad: "caja" }],
	id_envio: `0199aa00-0000-7000-8000-0000000e000${i}`,
});

describe("SEC-SESION · /v1/email/enviar-pedido", () => {
	it("sin sesión o sin pedidos.gestionar no se manda nada; con él, sí; y la Main, como siempre", async () => {
		await conElNegocio("puertas-email", SEMILLA, async (n, hub) => {
			const enviados: unknown[] = [];
			hub.env = {
				...hub.env,
				EMAIL: { send: async (m: unknown) => void enviados.push(m) },
				EMAIL_FROM_ADDRESS: "pedidos@altaria.test",
			};
			const traza = () => n.enCentral("SELECT ok FROM email_sends WHERE tenant_id = ?", n.tenantId);

			const sinSesion = await sinNadie(n)("POST", RUTA, pedido(1));
			expect([sinSesion.status, sinSesion.json?.code]).toEqual([403, "sesion_caducada"]);
			const luis = await como(n, { idUsuario: LUIS, rol: "Camarero" });
			const sinPermiso = await luis("POST", RUTA, pedido(2));
			expect([sinPermiso.status, sinPermiso.json?.code]).toEqual([403, "permiso_denegado"]);
			expect(enviados).toEqual([]);
			expect(await traza()).toEqual([]);

			const ana = await como(n, { idUsuario: ANA, rol: "Encargado" });
			expect(await ana("POST", RUTA, pedido(3))).toMatchObject({ status: 200, json: { ok: true } });
			expect(await laMain(n)("POST", RUTA, pedido(4))).toMatchObject({ status: 200, json: { ok: true } });
			expect(enviados).toHaveLength(2);
			expect(await traza()).toEqual([{ ok: 1 }, { ok: 1 }]);
		});
	});
});
