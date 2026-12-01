// test/negocioDelHub.test.ts
//
// DO-NEGOCIO · Un TenantHub sabe de qué negocio es, y sólo atiende al suyo.
//
// El Worker llega al objeto por el nombre del negocio, y el negocio viaja otra vez en cada llamada.
// El objeto lo apunta al darse de alta en el sello de su base (`_Negocio`, `tenantHub.negocio.ts`)
// y contrasta con él toda llamada que trae uno. Con el objeto de verdad y por las puertas de verdad (RPC, `ejecutarRuta` y
// el upgrade del WebSocket), aquí se fija que:
//
//   · el alta apunta el negocio, y no cambia aunque después se le pida otra alta con otro;
//   · una llamada con el negocio de otro se rechaza con `negocio_ajeno` antes de tocar la base, por
//     todas las puertas, y no deja nada escrito;
//   · un objeto que ya tenía base cuando esto no existía se queda con el negocio de la primera
//     llamada que le llega, y a partir de ahí rechaza los demás;
//   · un objeto sin base no apunta nada ni crea tablas por preguntarle;
//   · retirado el negocio, el objeto se olvida de quién era y puede volver a darse de alta;
//   · los eventos de salud llevan el negocio apuntado aunque la instancia no haya recibido ninguna
//     llamada que se lo diga (la que despierta un mensaje de un socket).
//
// El objeto que pregunta a la base central (quién es la Main al releerla; si el negocio ha nacido,
// una ruta que se encuentra sin base: `lib/basePerdida.ts`) tiene puesta una de verdad y sin
// licencias (`helpers/central.ts`): ningún negocio ha nacido ni tiene Main. Se le pone con
// `ponerLaCentral` y se le queda puesta, porque se le llama por RPC, desde fuera de `enElHub`.

import { env as entorno } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { centralDePrueba, centralQueApunta } from "./helpers/central";
import { enElHub, ponerLaCentral } from "./helpers/hub";
import { negocioApuntado } from "../src/durableObjects/tenantHub.negocio";
import type { ApplyParams, IdentidadDelWorker } from "../src/durableObjects/tenantHub.rpc";

const env = entorno as any;
const stub = (nombre: string) => env.TenantHub.get(env.TenantHub.idFromName(nombre));

/** Las tablas del objeto, sin las de SQLite ni las del runtime. */
const tablas = (sql: any): string[] =>
	sql
		.exec(
			`SELECT name FROM sqlite_master
			  WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'
			  ORDER BY name;`,
		)
		.toArray()
		.map((f: any) => String(f.name));

/**
 * Con qué rechaza una llamada RPC. El `await` va aquí dentro: si el rechazo se entrega a `expect`
 * sin esperar, se queda un microtask sin manejador y workerd lo cuenta como no manejado.
 */
async function rechazo(llamada: () => Promise<unknown>): Promise<string> {
	try {
		await llamada();
		return "__aceptada__";
	} catch (e: any) {
		return String(e?.message ?? e);
	}
}

const zonas = (nombre: string): Promise<number> =>
	enElHub(nombre, (hub: any) => Number(hub.state.storage.sql.exec("SELECT COUNT(*) AS n FROM Zonas;").one().n));

const identidad = (tenantId: string): IdentidadDelWorker => ({
	tenantId,
	deviceId: "una-handy",
	token: "t",
	licHash: "h",
	rol: "handy",
	// SEC-SESION: una Handy con su enlace vigente, para que la ruta llegue a leer la base.
	enlaceHastaMs: Date.now() + 8 * 60 * 60 * 1000,
});

/**
 * Una ruta de lectura cualquiera, que dentro del DO lee la base del negocio. SEC-SESION: una que no pide
 * sesión personal (la lista de quién puede entrar).
 */
const peticionDeLectura = () => new Request("https://tpv-api.test/v1/login/users");

const escritura = (tenantId: string): ApplyParams => ({
	tenantId,
	deviceId: "una-handy",
	opId: "op-negocio-ajeno",
	commandName: "prueba",
	command: {
		type: "tenantDb.exec",
		payload: { sql: "INSERT INTO Zonas (ID_Zona, Nombre_Zona) VALUES ('z-ajena', 'Ajena');", args: [] },
	},
});

describe("el alta apunta el negocio del objeto", () => {
	it("queda apuntado al aprovisionar y otra alta con otro negocio se rechaza", async () => {
		const negocio = "negocio-hub-alta";
		expect(await enElHub(negocio, (hub: any) => negocioApuntado(hub.state.storage))).toBeNull();

		expect(await stub(negocio).aprovisionar(negocio)).toEqual({ reused: false });
		expect(await enElHub(negocio, (hub: any) => negocioApuntado(hub.state.storage))).toBe(negocio);

		// Repetir el alta del mismo es lo de siempre.
		expect(await stub(negocio).aprovisionar(negocio)).toEqual({ reused: true });
		// La de otro negocio, no: ni se migra ni se siembra nada, y el apuntado no cambia.
		expect(await rechazo(() => stub(negocio).aprovisionar("otro-negocio"))).toMatch(/negocio_ajeno/);
		expect(await rechazo(() => stub(negocio).aprovisionar(""))).toMatch(/missing_tenant_id/);
		expect(await enElHub(negocio, (hub: any) => negocioApuntado(hub.state.storage))).toBe(negocio);
	});
});

describe("una llamada con el negocio de otro no llega a la base", () => {
	it("leerParaLaWeb, aplicar y releerMain la rechazan con negocio_ajeno", async () => {
		const negocio = "negocio-hub-rpc";
		await stub(negocio).aprovisionar(negocio);
		const eventos: any[] = [];
		const central = centralQueApunta(await centralDePrueba());
		await enElHub(negocio, (hub: any) => {
			hub.emitSyncEvent = (name: string, campos: Record<string, unknown>) => void eventos.push({ name, ...campos });
			ponerLaCentral(hub, central);
		});

		const ajeno = { ok: false, code: "negocio_ajeno", status: 500 };
		expect(await stub(negocio).leerParaLaWeb("otro-negocio", { que: "negocioDelCorreo" })).toMatchObject(ajeno);
		expect(await stub(negocio).leerParaLaWeb("", { que: "negocioDelCorreo" })).toMatchObject(ajeno);
		expect(await stub(negocio).aplicar(escritura("otro-negocio"))).toEqual({ ok: false, error: "negocio_ajeno", status: 500 });
		expect(await rechazo(() => stub(negocio).releerMain("otro-negocio"))).toMatch(/negocio_ajeno/);

		// Nada de eso ha escrito: ni la zona, ni la tabla de quién es la Main. Ni ha preguntado a la
		// base central.
		await enElHub(negocio, (hub: any) => {
			const sql = hub.state.storage.sql;
			expect(Number(sql.exec("SELECT COUNT(*) AS n FROM Zonas;").one().n)).toBe(0);
			expect(tablas(sql)).not.toContain("_Main_Vigente");
		});
		expect(central.pedido).toEqual([]);
		expect(eventos.filter((e) => e.name === "negocio_ajeno").map((e) => [e.operacion, e.recibido])).toEqual([
			["leerParaLaWeb", "otro-negocio"],
			["leerParaLaWeb", ""],
			["aplicar", "otro-negocio"],
			["releerMain", "otro-negocio"],
		]);

		// Con el suyo, todo sigue como siempre: releer la Main pregunta a la base central, que no
		// tiene ninguna.
		expect(await stub(negocio).leerParaLaWeb(negocio, { que: "negocioDelCorreo" })).toMatchObject({ ok: true });
		await expect(stub(negocio).releerMain(negocio)).resolves.toBeUndefined();
		expect(central.pedido.filter((q) => q.includes("SELECT main_device_id FROM licenses"))).toHaveLength(1);
		// Sin Main conectada no entra, pero ha pasado la comprobación del negocio.
		expect(await stub(negocio).aplicar(escritura(negocio))).toEqual({ ok: false, error: "main_offline", status: 400 });
	});

	it("ejecutarRuta contesta un 500 sin ejecutar la ruta", async () => {
		const negocio = "negocio-hub-ruta";
		await stub(negocio).aprovisionar(negocio);

		const ajena: Response = await stub(negocio).ejecutarRuta(peticionDeLectura(), identidad("otro-negocio"));
		expect(ajena.status).toBe(500);
		expect(await ajena.json()).toEqual({ ok: false, code: "internal", error: "negocio_ajeno" });

		// La misma ruta con la identidad del negocio se ejecuta (el administrador del alta).
		const propia: Response = await stub(negocio).ejecutarRuta(peticionDeLectura(), identidad(negocio));
		expect(propia.status).toBe(200);
		expect(await propia.json()).toMatchObject([{ nombre_rol: "Administrador" }]);
	});

	it("el WebSocket de otro negocio no se acepta", async () => {
		const negocio = "negocio-hub-ws";
		await stub(negocio).aprovisionar(negocio);
		await enElHub(negocio, async (hub: any) => {
			const abrir = (tenantId: string): Promise<Response> =>
				hub.fetch(
					new Request("https://hub/ws", {
						headers: {
							Upgrade: "websocket",
							"x-tenant-id": tenantId,
							"x-device-id": "una-handy",
							"x-role": "handy",
							// SEC-SESION: la Handy entra con su enlace vigente.
							"x-enlace-hasta-ms": String(Date.now() + 8 * 60 * 60 * 1000),
						},
					}),
				);

			const ajeno = await abrir("otro-negocio");
			expect(ajeno.status).toBe(500);
			expect(ajeno.webSocket).toBeNull();
			expect(hub.state.getWebSockets().length).toBe(0);

			const propio = await abrir(negocio);
			expect(propio.status).toBe(101);
			expect(hub.state.getWebSockets().length).toBe(1);
			propio.webSocket!.accept();
			propio.webSocket!.close(1000, "fin");
		});
	});
});

describe("un objeto que ya tenía base sin negocio apuntado", () => {
	it("se queda con el de la primera llamada y rechaza los demás", async () => {
		const negocio = "negocio-hub-anterior";
		await stub(negocio).aprovisionar(negocio);
		// Como lo dejó un alta anterior a que se apuntara el negocio: con su base y sin sellar.
		await enElHub(negocio, (hub: any) => {
			hub.state.storage.sql.exec("DELETE FROM _Negocio;");
			expect(negocioApuntado(hub.state.storage)).toBeNull();
		});

		expect(await stub(negocio).leerParaLaWeb(negocio, { que: "negocioDelCorreo" })).toMatchObject({ ok: true });
		expect(await enElHub(negocio, (hub: any) => negocioApuntado(hub.state.storage))).toBe(negocio);
		expect(await stub(negocio).leerParaLaWeb("otro-negocio", { que: "negocioDelCorreo" })).toMatchObject({
			ok: false,
			code: "negocio_ajeno",
		});
	});
});

describe("un objeto sin base", () => {
	it("no apunta nada ni crea tablas por preguntarle", async () => {
		const negocio = "negocio-hub-sin-base";
		const central = centralQueApunta(await centralDePrueba());
		await enElHub(negocio, (hub: any) => void ponerLaCentral(hub, central));
		expect(await stub(negocio).leerParaLaWeb(negocio, { que: "negocioDelCorreo" })).toMatchObject({
			ok: false,
			code: "tenant_db_not_provisioned",
		});
		const res: Response = await stub(negocio).ejecutarRuta(peticionDeLectura(), identidad(negocio));
		expect(res.status).toBe(404);
		// Tampoco la de un `tpv`, que antes mira si es la Main (`vetoDeMain`): sin tabla, no se ha leído.
		const deLaMain: Response = await stub(negocio).ejecutarRuta(peticionDeLectura(), {
			...identidad(negocio),
			deviceId: "la-main",
			rol: "tpv",
		});
		expect(deLaMain.status).toBe(404);
		// Cada una ha preguntado a la base central si el negocio ha nacido (no), y nada más: tampoco
		// quién es la Main.
		expect(central.pedido.map((q) => /FROM licenses WHERE tenant_id = \? AND activated_at_ms IS NOT NULL/.test(q))).toEqual([
			true,
			true,
		]);

		await enElHub(negocio, (hub: any) => {
			expect(negocioApuntado(hub.state.storage)).toBeNull();
			expect(tablas(hub.state.storage.sql)).toEqual([]);
		});
	});

	it("retirado el negocio, el objeto se olvida de quién era y puede volver a darse de alta", async () => {
		const negocio = "negocio-hub-retirado";
		await stub(negocio).aprovisionar(negocio);
		await stub(negocio).borrarTodo();
		await enElHub(negocio, (hub: any) => {
			expect(negocioApuntado(hub.state.storage)).toBeNull();
			expect(tablas(hub.state.storage.sql)).toEqual([]);
		});

		expect(await stub(negocio).aprovisionar(negocio)).toEqual({ reused: false });
		expect(await enElHub(negocio, (hub: any) => negocioApuntado(hub.state.storage))).toBe(negocio);
		expect(await zonas(negocio)).toBe(0);
	});
});

describe("los eventos de salud", () => {
	it("llevan el negocio apuntado sin que ninguna llamada se lo haya dicho a la instancia", async () => {
		const negocio = "negocio-hub-trazas";
		await stub(negocio).aprovisionar(negocio);
		await enElHub(negocio, (hub: any) => {
			// Como la instancia que despierta un mensaje de un socket: no ha visto ninguna petición.
			hub.tenantIdVisto = null;
			expect(hub.negocioParaTrazas()).toBe(negocio);
		});
		// Sin base no hay negocio apuntado: vale el de la última llamada, y si no la hay, ninguno.
		await enElHub("negocio-hub-trazas-sin-base", (hub: any) => {
			expect(hub.negocioParaTrazas()).toBeUndefined();
			hub.tenantIdVisto = "visto";
			expect(hub.negocioParaTrazas()).toBe("visto");
		});
	});
});
