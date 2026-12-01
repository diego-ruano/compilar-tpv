// test/puertas.notificaciones.test.ts
//
// SEC-SESION (9.7) · Las puertas de `/v1/notificaciones`, por la `app` entera: la petición sale
// firmada por la Handy, pasa por `tenantAuth` en el Worker, `alHub` la lleva al TenantHub del negocio
// y allí la marca mira la sesión personal de verdad, abierta por `POST /v1/login/login`
// (`helpers/puertasDelDominio.ts`). Se fija:
//
//   · todas piden sesión: una Handy sin ella → 403 `sesion_caducada`;
//   · el centro es de la persona de la sesión: lo que se lee, se marca leído o va a la papelera es lo
//     dirigido a ella (a todos, a su usuario o a su rol), aunque la query o el cuerpo traigan el id de
//     otra (`?usuario=`, `id_usuario`);
//   · crear y resolver avisos (seguridad-8): una Handy sólo los de sus acciones, con el permiso de esa
//     acción, la clave con la que los emite la Main y lo que la Main pone fijo en cada uno (la
//     severidad, el título, a quién va, la acción…) (`notificaciones.permisos.ts`); lo demás,
//     `permiso_denegado`, sin escribir nada. La Main emite y resuelve lo suyo;
//   · la tabla de lo que emite una Handy dice lo mismo que los casos de uso de Rust que lo emiten, y el
//     permiso de cada aviso es el gate del comando Tauri que llama a ese caso de uso.
//
// Lo que hace la papelera cuando no se sabe el recuento, con sus dobles, en `notificacionesReintento`.

import { describe, expect, it } from "vitest";

import { OTRA_HANDY, type Negocio } from "./helpers/negocioFirmado";
import { como, conElNegocio, filas, laMain, respuestas, rolCon, sinNadie, todas, valor, type Pedir, type Ruta } from "./helpers/puertasDelDominio";
import {
	AVISOS_DE_LA_HANDY,
	ID_ROL_ADMINISTRADOR,
	RESUELVE_LA_HANDY,
	permisoParaCrear,
	permisoParaResolver,
} from "../src/domains/notificaciones/notificaciones.permisos";
import { normalizar } from "../src/domains/notificaciones/notificaciones.commands";
import { esPermisoConocido } from "../src/lib/permisos";
import reservasRs from "../../../crates/tpv-application/src/use_cases/reservas.rs?raw";
import pedidosRs from "../../../crates/tpv-application/src/use_cases/pedidos_proveedor.rs?raw";
import tareasRs from "../../../crates/tpv-application/src/use_cases/tareas.rs?raw";
import notificacionesDominioRs from "../../../crates/tpv-domain/src/notificaciones.rs?raw";
import comandosReservasRs from "../../tpv-main/src-tauri/src/commands/reservas.rs?raw";
import comandosPedidosRs from "../../tpv-main/src-tauri/src/commands/pedidos_proveedor.rs?raw";
import comandosTareasRs from "../../tpv-main/src-tauri/src/commands/tareas.rs?raw";

/** Camarera: lleva las reservas; no gestiona pedidos ni tareas. */
const ANA = "0192f7a4-3b1c-7d2e-8f00-0000003a0a01";
/** Camarero sin sesión: su id es el que se cuela en la query y el cuerpo. */
const PEDRO = "0192f7a4-3b1c-7d2e-8f00-0000003b0b02";
/** Encargada: reservas, pedidos y tareas. */
const ENCARGADA = "0192f7a4-3b1c-7d2e-8f00-0000003e0e03";

const ROL_ADMIN = "00000000-0000-7000-8000-000000000001";
const ROL_CAMARERO = "00000000-0000-7000-8000-000000000002";

/** Una notificación sembrada. */
function aviso(id: string, destinoTipo: string, destinoValor: string | null, estado = "activa", clave: string | null = null): string {
	const texto = (v: string | null) => (v === null ? "NULL" : `'${v}'`);
	return `INSERT INTO Notificaciones (ID_Notificacion, Tipo, Severidad, Titulo, Destino_Tipo, Destino_Valor, Estado, Clave_Dedupe, Creada_En)
		VALUES ('${id}', 'aviso', 'info', 'Aviso ${id}', '${destinoTipo}', ${texto(destinoValor)}, '${estado}', ${texto(clave)}, '2026-11-14 10:00:00')`;
}

const SEMILLA = [
	`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre)
	 SELECT '${PEDRO}', ID_Rol, 'pedro@bar.test', 'h', 'Pedro' FROM Roles WHERE Nombre_Rol = 'Camarero'`,
	aviso("n-ana", "usuario", ANA),
	aviso("n-pedro", "usuario", PEDRO),
	aviso("n-camareros", "rol", ROL_CAMARERO),
	aviso("n-admin", "rol", ROL_ADMIN),
	aviso("n-todos", "todos", null),
	aviso("n-ana-papelera", "usuario", ANA, "descartada"),
	aviso("n-pedro-papelera", "usuario", PEDRO, "descartada"),
	aviso("n-pedido", "rol", ROL_ADMIN, "activa", "pedido_pendiente:p9"),
	aviso("n-licencia", "rol", ROL_ADMIN, "activa", "licencia_warn"),
];

/** El negocio con sus avisos y una Main conectada y lista. */
const conAvisos = (nombre: string, prueba: (n: Negocio) => Promise<void>) =>
	conElNegocio(`puertas-notificaciones-${nombre}`, SEMILLA, prueba);

/** Ana entra en la Handy. */
const ana = (n: Negocio) => como(n, { idUsuario: ANA, rol: "Camarero" });
/** La encargada entra en la otra Handy. */
const encargada = (n: Negocio) => como(n, { idUsuario: ENCARGADA, rol: "Encargado", deviceId: OTRA_HANDY });

const ids = (r: { json: any }) => (r.json as { id_notificacion: string }[]).map((f) => f.id_notificacion).sort();
const estadoDe = (n: Negocio, id: string) => valor(n, "SELECT Estado FROM Notificaciones WHERE ID_Notificacion = ?;", id);
const leidasPor = async (n: Negocio, usuario: string) =>
	(await filas(n, "SELECT ID_Notificacion AS id FROM Notificacion_Lecturas WHERE ID_Usuario = ? ORDER BY 1;", usuario)).map((f) => f.id);

// ─── Todas piden sesión ───────────────────────────────────────────────────────────────────────────

const TODAS: Ruta[] = [
	["GET", "/v1/notificaciones"],
	["GET", "/v1/notificaciones/papelera"],
	["GET", "/v1/notificaciones/count"],
	["POST", "/v1/notificaciones", { tipo: "reserva_nueva", titulo: "Nueva reserva", destino_tipo: "rol", destino_valor: ROL_ADMIN }],
	["POST", "/v1/notificaciones/leer-todas", {}],
	["POST", "/v1/notificaciones/resolver", { clave_dedupe: "pedido_pendiente:p9" }],
	["POST", "/v1/notificaciones/n-ana/leer", {}],
	["POST", "/v1/notificaciones/n-ana/descartar", {}],
	["POST", "/v1/notificaciones/n-ana-papelera/restaurar", {}],
	["POST", "/v1/notificaciones/n-ana-papelera/eliminar", {}],
];

describe("SEC-SESION · /v1/notificaciones: todas piden sesión", () => {
	it("una Handy sin nadie dentro: sesion_caducada, y nada escrito", async () => {
		await conAvisos("sin-sesion", async (n) => {
			expect(await respuestas(sinNadie(n), TODAS)).toEqual(todas(TODAS, 403, "sesion_caducada"));
			expect(await valor(n, "SELECT COUNT(*) FROM Notificaciones;")).toBe(9);
			expect(await valor(n, "SELECT COUNT(*) FROM Notificacion_Lecturas;")).toBe(0);
			expect([await estadoDe(n, "n-ana"), await estadoDe(n, "n-pedido")]).toEqual(["activa", "activa"]);
		});
	});
});

// ─── El centro es de la persona de la sesión ──────────────────────────────────────────────────────

describe("SEC-SESION · /v1/notificaciones: lo que se lee y se toca es de la persona de la sesión", () => {
	it("leer: lo dirigido a ella, a su rol o a todos; el usuario de la query no cuenta", async () => {
		await conAvisos("leer", async (n) => {
			const deAna = await ana(n);
			for (const q of ["", `?usuario=${PEDRO}`]) {
				expect(ids(await deAna("GET", `/v1/notificaciones${q}`)), q).toEqual(["n-ana", "n-camareros", "n-todos"]);
				expect(ids(await deAna("GET", `/v1/notificaciones/papelera${q}`)), q).toEqual(["n-ana-papelera"]);
				expect((await deAna("GET", `/v1/notificaciones/count${q}`)).json, q).toMatchObject({ count: 3, total: 4 });
			}
		});
	});

	it("marcar leída y la papelera: en nombre de la persona de la sesión, aunque el cuerpo diga otra", async () => {
		await conAvisos("tocar", async (n) => {
			const deAna = await ana(n);
			const comoPedro = { id_usuario: PEDRO };
			const noEsSuya = async (pedir: Pedir, ruta: string) => {
				const r = await pedir("POST", ruta, comoPedro);
				expect([r.status, r.json?.error], ruta).toEqual([404, "notificacion_no_encontrada"]);
			};

			// Las de Pedro no son suyas.
			await noEsSuya(deAna, "/v1/notificaciones/n-pedro/leer");
			await noEsSuya(deAna, "/v1/notificaciones/n-pedro/descartar");
			await noEsSuya(deAna, "/v1/notificaciones/n-pedro-papelera/restaurar");
			await noEsSuya(deAna, "/v1/notificaciones/n-pedro-papelera/eliminar");
			expect([await estadoDe(n, "n-pedro"), await estadoDe(n, "n-pedro-papelera")]).toEqual(["activa", "descartada"]);

			// Las suyas sí, y las lee ella, no Pedro.
			expect((await deAna("POST", "/v1/notificaciones/n-ana/leer", comoPedro)).status).toBe(200);
			expect((await deAna("POST", "/v1/notificaciones/leer-todas", comoPedro)).json).toEqual({ ok: true, marcadas: 2 });
			expect(await leidasPor(n, ANA)).toEqual(["n-ana", "n-camareros", "n-todos"]);
			expect(await leidasPor(n, PEDRO)).toEqual([]);

			expect((await deAna("POST", "/v1/notificaciones/n-ana/descartar", comoPedro)).status).toBe(200);
			expect((await deAna("POST", "/v1/notificaciones/n-ana-papelera/restaurar", comoPedro)).status).toBe(200);
			expect([await estadoDe(n, "n-ana"), await estadoDe(n, "n-ana-papelera")]).toEqual(["descartada", "activa"]);
			// Sin cuerpo, como la manda ahora la Handy.
			expect((await deAna("POST", "/v1/notificaciones/n-ana/eliminar")).status).toBe(200);
			expect(await estadoDe(n, "n-ana")).toBeNull();
		});
	});

	it("la Main no usa estas rutas: no tiene persona, permiso_denegado", async () => {
		await conAvisos("main", async (n) => {
			const r = await laMain(n)("GET", `/v1/notificaciones?usuario=${PEDRO}`);
			expect([r.status, r.json?.code]).toEqual([403, "permiso_denegado"]);
			const leer = await laMain(n)("POST", "/v1/notificaciones/n-pedro/leer", { id_usuario: PEDRO });
			expect([leer.status, leer.json?.code]).toEqual([403, "permiso_denegado"]);
			expect(await leidasPor(n, PEDRO)).toEqual([]);
		});
	});
});

// ─── Crear y resolver avisos: el permiso de la acción que los emite ──────────────────────────────

/**
 * Un aviso como lo emite la Main (y la Handy, que corre los mismos casos de uso), con `cambios`. Un tipo
 * que no es de una Handy (los de la Main), para los administradores.
 */
function emitido(tipo: string, cambios: Record<string, unknown> = {}): Record<string, unknown> {
	const comoLaMain: Record<string, Record<string, unknown>> = {
		reserva_nueva: {
			severidad: "info",
			titulo: "Nueva reserva",
			cuerpo: "Lucía · 2030-05-13 21:00",
			destino_tipo: "rol",
			destino_valor: ROL_ADMIN,
			accion: "ver_reservas",
			payload: JSON.stringify({ dia_ymd: "2030-05-13", id_reserva: "r1" }),
			clave_dedupe: null,
		},
		pedido_pendiente: {
			severidad: "aviso",
			titulo: "Pedido pendiente de aprobar",
			cuerpo: "Hay un pedido de proveedor en borrador esperando revisión.",
			destino_tipo: "rol",
			destino_valor: ROL_ADMIN,
			accion: "ver_pedidos",
			payload: null,
			clave_dedupe: "pedido_pendiente:p1",
		},
		tarea_asignada: {
			severidad: "info",
			titulo: "Nueva tarea asignada",
			cuerpo: "Limpiar la cámara",
			destino_tipo: "usuario",
			destino_valor: PEDRO,
			accion: "ver_tareas",
			payload: null,
			clave_dedupe: null,
		},
		tarea_modificada: {
			severidad: "info",
			titulo: "Tu tarea fue modificada",
			cuerpo: "Limpiar la cámara",
			destino_tipo: "usuario",
			destino_valor: PEDRO,
			accion: "ver_tareas",
			payload: null,
			clave_dedupe: null,
		},
	};
	const deLaMain = { severidad: "aviso", titulo: `Aviso ${tipo}`, destino_tipo: "rol", destino_valor: ROL_ADMIN, clave_dedupe: null };
	return { tipo, expira_en: null, ...(Object.hasOwn(comoLaMain, tipo) ? comoLaMain[tipo] : deLaMain), ...cambios };
}

/** Lo que contesta crear `cuerpo`: el estado y el código. */
const crear = async (pedir: Pedir, cuerpo: unknown) => {
	const r = await pedir("POST", "/v1/notificaciones", cuerpo);
	return [r.status, r.json?.code ?? null];
};

describe("SEC-SESION · crear y resolver avisos desde una Handy (seguridad-8)", () => {
	it("crear: sólo los de sus acciones, con su permiso y su clave; lo demás, permiso_denegado y nada escrito", async () => {
		await conAvisos("crear", async (n) => {
			const cuantos = () => valor(n, "SELECT COUNT(*) FROM Notificaciones;");
			const deAna = await ana(n);
			// Ana lleva las reservas: el aviso de una reserva nueva, sí.
			expect(await crear(deAna, emitido("reserva_nueva"))).toEqual([200, null]);
			expect(await cuantos()).toBe(10);
			// Lo de los pedidos y las tareas no es suyo, y lo de la Main (la licencia) no es de nadie.
			for (const cuerpo of [
				emitido("pedido_pendiente"),
				emitido("tarea_asignada"),
				emitido("tarea_modificada"),
				emitido("licencia_caducada", { clave_dedupe: "licencia_gracia" }),
				emitido("stock_negativo", { clave_dedupe: "stock_negativo:cafe" }),
				// Con la clave de otro aviso activo lo reescribiría (RI-12).
				emitido("reserva_nueva", { clave_dedupe: "licencia_warn" }),
			]) {
				expect(await crear(deAna, cuerpo), JSON.stringify(cuerpo)).toEqual([403, "permiso_denegado"]);
			}
			expect(await cuantos()).toBe(10);
			expect(await valor(n, "SELECT Titulo FROM Notificaciones WHERE ID_Notificacion = 'n-licencia';")).toBe("Aviso n-licencia");

			const laEncargada = await encargada(n);
			expect(await crear(laEncargada, emitido("pedido_pendiente"))).toEqual([200, null]);
			expect(await crear(laEncargada, emitido("tarea_asignada"))).toEqual([200, null]);
			expect(await crear(laEncargada, emitido("tarea_modificada"))).toEqual([200, null]);
			expect(await cuantos()).toBe(13);
			// Un pedido sin su clave, o con la de otro aviso, tampoco.
			for (const clave of [null, "pedido_pendiente:", "licencia_warn"]) {
				expect(await crear(laEncargada, emitido("pedido_pendiente", { clave_dedupe: clave })), String(clave)).toEqual([
					403,
					"permiso_denegado",
				]);
			}
			expect(await cuantos()).toBe(13);

			// La Main emite lo suyo, sin persona.
			expect(await crear(laMain(n), emitido("licencia_caducada", { clave_dedupe: "licencia_gracia" }))).toEqual([200, null]);
			expect(await cuantos()).toBe(14);
		});
	});

	// Lo que la Main pone fijo en cada aviso no lo elige la Handy: si no, con el permiso de las reservas
	// se mandaba un aviso rojo, para todos, con la pinta de uno de la licencia.
	it("crear: lo que la Main pone fijo (severidad, título, destino, acción…) no lo cambia una Handy", async () => {
		await conAvisos("fijo", async (n) => {
			const cuantos = () => valor(n, "SELECT COUNT(*) FROM Notificaciones;");
			const deAna = await ana(n);
			for (const cambios of [
				{ severidad: "error" },
				{ titulo: "Licencia caducada: llama al 600 000 000" },
				{ destino_tipo: "todos", destino_valor: null },
				{ destino_tipo: "rol", destino_valor: ROL_CAMARERO },
				{ destino_tipo: "usuario", destino_valor: PEDRO },
				{ accion: "ver_licencia" },
				{ accion: null },
				{ payload: null },
				{ payload: JSON.stringify({ id_reserva: "r1", dia_ymd: "2030-05-13", url: "https://ejemplo.test" }) },
				{ payload: "no es JSON" },
				{ expira_en: "2030-05-14 00:00:00" },
			]) {
				expect(await crear(deAna, emitido("reserva_nueva", cambios)), JSON.stringify(cambios)).toEqual([403, "permiso_denegado"]);
			}
			// El cuerpo de una reserva es su dato (quién y cuándo): ése sí es libre.
			expect(await crear(deAna, emitido("reserva_nueva", { cuerpo: "2030-05-13 21:00" }))).toEqual([200, null]);
			expect(await cuantos()).toBe(10);

			const laEncargada = await encargada(n);
			for (const [tipo, cambios] of [
				["pedido_pendiente", { cuerpo: "Llama al proveedor al 600 000 000" }],
				["pedido_pendiente", { severidad: "error" }],
				["tarea_asignada", { destino_tipo: "rol", destino_valor: ROL_CAMARERO }],
				["tarea_asignada", { destino_tipo: "todos", destino_valor: null }],
				["tarea_modificada", { titulo: "Tu nómina está lista" }],
				["tarea_modificada", { payload: "{}" }],
			] as const) {
				expect(await crear(laEncargada, emitido(tipo, cambios)), `${tipo} ${JSON.stringify(cambios)}`).toEqual([
					403,
					"permiso_denegado",
				]);
			}
			// RI-12: el `pedido_pendiente` activo tampoco se reescribe con otro destino o la severidad de otro.
			expect(
				await crear(laEncargada, emitido("pedido_pendiente", { clave_dedupe: "pedido_pendiente:p9", destino_tipo: "todos", destino_valor: null })),
			).toEqual([403, "permiso_denegado"]);
			expect(await cuantos()).toBe(10);
			expect(
				await filas(n, "SELECT Titulo AS titulo, Destino_Tipo AS destino FROM Notificaciones WHERE ID_Notificacion = 'n-pedido';"),
			).toEqual([{ titulo: "Aviso n-pedido", destino: "rol" }]);
		});
	});

	// Cada aviso con su permiso, y no con el de otro aviso de la tabla: una persona con todos los demás
	// permisos y sin el suyo no lo crea; con sólo el suyo, sí.
	it("crear: cada tipo pide su permiso, no el de otro", async () => {
		const permisos = [...new Set(Object.values(AVISOS_DE_LA_HANDY).map((a) => a.permiso))];
		/** El nombre de un rol (sólo letras y espacios: `rolCon` saca de él su id). */
		const rol = (prefijo: string, p: string) => `${prefijo} ${p.replace(/[^a-z]/g, " ")}`;
		const semilla = permisos.flatMap((p) => [
			...rolCon(rol("Solo", p), [p]),
			...rolCon(rol("Sin", p), permisos.filter((q) => q !== p)),
		]);
		await conElNegocio("puertas-notificaciones-cada-tipo", [...SEMILLA, ...semilla], async (n) => {
			for (const [i, p] of permisos.entries()) {
				const sinEl = await como(n, { idUsuario: `0192f7a4-3b1c-7d2e-8f00-00000051${i}a00`, rol: rol("Sin", p) });
				const soloEl = await como(n, { idUsuario: `0192f7a4-3b1c-7d2e-8f00-00000052${i}a00`, rol: rol("Solo", p), deviceId: OTRA_HANDY });
				for (const [tipo, aviso] of Object.entries(AVISOS_DE_LA_HANDY)) {
					const esperado = aviso.permiso === p ? [403, "permiso_denegado"] : [200, null];
					expect(await crear(sinEl, emitido(tipo)), `${tipo} sin ${p}`).toEqual(esperado);
					expect(await crear(soloEl, emitido(tipo)), `${tipo} sólo con ${p}`).toEqual(
						aviso.permiso === p ? [200, null] : [403, "permiso_denegado"],
					);
				}
			}
		});
	});

	it("resolver: sólo los pedidos, con pedidos.gestionar; la licencia, sólo la Main", async () => {
		await conAvisos("resolver", async (n) => {
			const resolver = async (pedir: Pedir, clave: string) => {
				const r = await pedir("POST", "/v1/notificaciones/resolver", { clave_dedupe: clave });
				return [r.status, r.json?.code ?? null];
			};
			const deAna = await ana(n);
			expect(await resolver(deAna, "pedido_pendiente:p9")).toEqual([403, "permiso_denegado"]);
			expect(await resolver(deAna, "licencia_warn")).toEqual([403, "permiso_denegado"]);

			const laEncargada = await encargada(n);
			expect(await resolver(laEncargada, "licencia_warn")).toEqual([403, "permiso_denegado"]);
			expect([await estadoDe(n, "n-pedido"), await estadoDe(n, "n-licencia")]).toEqual(["activa", "activa"]);
			expect(await resolver(laEncargada, "pedido_pendiente:p9")).toEqual([200, null]);
			expect(await estadoDe(n, "n-pedido")).toBe("resuelta");

			expect(await resolver(laMain(n), "licencia_warn")).toEqual([200, null]);
			expect(await estadoDe(n, "n-licencia")).toBe("resuelta");
		});
	});
});

// ─── La tabla ─────────────────────────────────────────────────────────────────────────────────────

/** El código de un fichero de Rust, sin sus tests (`#[cfg(test)]` va al final de cada uno). */
const sinTests = (fuente: string) => fuente.split("#[cfg(test)]")[0];

/** El cuerpo de `fn nombre` en `fuente`: de su firma a la primera llave que cierra en la columna 0. */
function cuerpoDe(fuente: string, nombre: string): string {
	const inicio = fuente.search(new RegExp(`\\bfn ${nombre}\\b`));
	expect(inicio, `fn ${nombre}`).toBeGreaterThanOrEqual(0);
	const fin = fuente.slice(inicio).search(/\r?\n\}\r?\n/);
	expect(fin, `el final de fn ${nombre}`).toBeGreaterThan(0);
	return fuente.slice(inicio, inicio + fin);
}

/** Las funciones de `fuente` (sin sus tests) en las que aparece `literal`. */
function funcionesCon(fuente: string, literal: string): string[] {
	const codigo = sinTests(fuente);
	const nombres = new Set<string>();
	for (let i = codigo.indexOf(literal); i >= 0; i = codigo.indexOf(literal, i + 1)) {
		const firma = [...codigo.slice(0, i).matchAll(/\bfn (\w+)/g)].pop();
		nombres.add(firma?.[1] ?? "(fuera de una función)");
	}
	return [...nombres].sort();
}

/** Las funciones de `fuente` que llaman a `llamada`. */
function quienLlama(fuente: string, llamada: string): string[] {
	return funcionesCon(fuente, llamada);
}

/**
 * Quién emite cada aviso de una Handy: el módulo de casos de uso (`use_cases::<modulo> as uc` en sus
 * comandos), los casos de uso en los que aparece y los comandos Tauri que los llaman. Como Rust gatea en
 * el comando, el permiso de la tabla tiene que ser el `exigir_permiso` de cada uno de esos comandos.
 */
const EMISORES: Record<string, { modulo: string; casosDeUso: string; comandos: string; emiten: Record<string, string[]> }> = {
	reserva_nueva: { modulo: "reservas", casosDeUso: reservasRs, comandos: comandosReservasRs, emiten: { guardar: ["reservas_save"] } },
	pedido_pendiente: {
		modulo: "pedidos_proveedor",
		casosDeUso: pedidosRs,
		comandos: comandosPedidosRs,
		emiten: { crear: ["pedidos_proveedor_crear"] },
	},
	tarea_asignada: {
		modulo: "tareas",
		casosDeUso: tareasRs,
		comandos: comandosTareasRs,
		emiten: { create_tarea: ["tareas_create_tarea"], set_asignaciones: ["tareas_set_asignaciones_tarea"] },
	},
	tarea_modificada: {
		modulo: "tareas",
		casosDeUso: tareasRs,
		comandos: comandosTareasRs,
		emiten: { update_tarea: ["tareas_update_tarea"] },
	},
};

describe("SEC-SESION · lo que emite una Handy (notificaciones.permisos.ts)", () => {
	it("cada permiso es del catálogo y es el gate del comando Tauri que llama al caso de uso que emite el aviso", () => {
		expect(Object.keys(AVISOS_DE_LA_HANDY).sort()).toEqual(Object.keys(EMISORES).sort());
		for (const [tipo, { permiso, clave }] of Object.entries(AVISOS_DE_LA_HANDY)) {
			expect(esPermisoConocido(permiso), permiso).toBe(true);
			const { modulo, casosDeUso, comandos, emiten } = EMISORES[tipo];
			// Los casos de uso en los que aparece el tipo son exactamente los de la lista: uno nuevo que lo
			// emita tiene que entrar aquí con sus comandos, y su gate se comprueba.
			expect(funcionesCon(casosDeUso, `"${tipo}"`), tipo).toEqual(Object.keys(emiten).sort());
			if (clave) expect(sinTests(casosDeUso), tipo).toContain(`format!("${clave}{`);
			expect(comandos, modulo).toContain(`use_cases::${modulo} as uc;`);
			for (const [casoDeUso, susComandos] of Object.entries(emiten)) {
				// Todos los comandos que lo llaman, y cada uno con el gate de la tabla.
				expect(quienLlama(sinTests(comandos), `uc::${casoDeUso}(`), `${tipo}: quién llama a uc::${casoDeUso}`).toEqual(
					[...susComandos].sort(),
				);
				for (const comando of susComandos) {
					expect(cuerpoDe(comandos, comando), `${tipo}: ${comando}`).toContain(`exigir_permiso("${permiso}")`);
				}
			}
		}
		// Resolver: `cambiar_estado`, que llama `pedidos_proveedor_cambiar_estado`, con su gate.
		for (const { prefijo, permiso } of RESUELVE_LA_HANDY) {
			expect(esPermisoConocido(permiso), permiso).toBe(true);
			expect(funcionesCon(pedidosRs, `.resolver_por_clave(&format!("${prefijo}{`)).toEqual(["cambiar_estado"]);
			expect(quienLlama(sinTests(comandosPedidosRs), "uc::cambiar_estado(")).toEqual(["pedidos_proveedor_cambiar_estado"]);
			expect(cuerpoDe(comandosPedidosRs, "pedidos_proveedor_cambiar_estado")).toContain(`exigir_permiso("${permiso}")`);
		}
	});

	it("lo que la tabla pone fijo es lo que emite la Main", () => {
		expect(notificacionesDominioRs).toContain(`pub const ADMIN_ROL_ID: &str = "${ID_ROL_ADMINISTRADOR}";`);
		const severidad = (s: string) => `Severidad::${s[0].toUpperCase()}${s.slice(1)}`;
		for (const [tipo, aviso] of Object.entries(AVISOS_DE_LA_HANDY)) {
			const { casosDeUso } = EMISORES[tipo];
			// El aviso, tal como lo construye cada caso de uso que lo emite (de su tipo a la acción).
			for (const casoDeUso of Object.keys(EMISORES[tipo].emiten)) {
				const cuerpo = cuerpoDe(casosDeUso, casoDeUso);
				const desde = cuerpo.indexOf(`"${tipo}"`);
				const aviso_ = cuerpo.slice(desde, cuerpo.indexOf(`Some("${aviso.accion}`, desde) + 1);
				expect(aviso_, `${tipo} en ${casoDeUso}`).toContain(`"${aviso.titulo}"`);
				expect(aviso_, `${tipo} en ${casoDeUso}`).not.toBe("");
				if (aviso.cuerpo) expect(aviso_, tipo).toContain(`"${aviso.cuerpo}"`);
			}
			if (aviso.destino.tipo === "rol") {
				// Con su `NuevaNotificacion` en el propio caso de uso.
				const literal = sinTests(casosDeUso).slice(sinTests(casosDeUso).indexOf(`tipo: "${tipo}"`));
				const hasta = literal.slice(0, literal.indexOf("})"));
				expect(hasta, tipo).toContain(`severidad: ${severidad(aviso.severidad)},`);
				expect(hasta, tipo).toContain("destino: Destino::Rol(ADMIN_ROL_ID.to_string()),");
				expect(hasta, tipo).toContain(`accion: Some("${aviso.accion}".to_string()),`);
				expect(hasta, tipo).toContain(aviso.payload === "reserva" ? "payload: Some(payload_del_aviso(" : "payload: None,");
				expect(hasta, tipo).toContain("expira_en: None,");
			} else {
				// Las de las tareas, con `emitir_a_trabajadores`: a la persona y sin payload ni caducidad.
				const emitir = cuerpoDe(casosDeUso, "emitir_a_trabajadores");
				expect(emitir).toContain(`severidad: ${severidad(aviso.severidad)},`);
				expect(emitir).toContain("destino: Destino::Usuario(");
				expect(emitir).toContain("payload: None,");
				expect(emitir).toContain("clave_dedupe: None,");
				expect(emitir).toContain("expira_en: None,");
			}
		}
		expect(reservasRs).toContain(`serde_json::json!({ "id_reserva": id_reserva, "dia_ymd": dia_ymd })`);
	});

	it("crear: el tipo y su clave, y lo que la Main pone fijo; resolver: el prefijo de la clave, con algo detrás", () => {
		const permisoDe = (tipo: string, cambios: Record<string, unknown> = {}) => permisoParaCrear(normalizar(emitido(tipo, cambios) as any));
		expect(permisoDe("reserva_nueva")).toBe("reservas.gestionar");
		expect(permisoDe("reserva_nueva", { clave_dedupe: "reserva_nueva:r1" })).toBeNull();
		expect(permisoDe("pedido_pendiente")).toBe("pedidos.gestionar");
		expect(permisoDe("pedido_pendiente", { clave_dedupe: null })).toBeNull();
		expect(permisoDe("pedido_pendiente", { clave_dedupe: "pedido_pendiente:" })).toBeNull();
		expect(permisoDe("tarea_asignada")).toBe("tareas.gestionar");
		expect(permisoDe("tarea_asignada", { cuerpo: null })).toBe("tareas.gestionar");
		expect(permisoDe("tarea_modificada")).toBe("tareas.gestionar");
		// Una severidad que no existe se guarda como `info` (`normalizar`): lo de la reserva sigue valiendo.
		expect(permisoDe("reserva_nueva", { severidad: "otra" })).toBe("reservas.gestionar");
		expect(permisoDe("reserva_nueva", { severidad: "aviso" })).toBeNull();
		expect(permisoDe("reserva_nueva", { payload: JSON.stringify({ id_reserva: 1, dia_ymd: "2030-05-13" }) })).toBeNull();
		expect(permisoDe("reserva_nueva", { payload: JSON.stringify(["r1", "2030-05-13"]) })).toBeNull();
		for (const tipo of ["licencia_caducada", "reloj_desfasado", "caja_sin_cerrar", "stock_negativo", "login_fallidos", "toString", "__proto__"]) {
			expect(permisoDe(tipo), tipo).toBeNull();
		}
		expect(permisoParaResolver("pedido_pendiente:p9")).toBe("pedidos.gestionar");
		for (const clave of ["pedido_pendiente:", "licencia_warn", "caja_abierta", "stock_negativo:cafe", "pedido_pendiente"]) {
			expect(permisoParaResolver(clave), clave).toBeNull();
		}
	});
});
