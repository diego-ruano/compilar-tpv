// test/todaRutaDeclaraSuPuerta.node.test.ts
//
// SEC-SESION · Toda ruta autenticada declara su puerta.
//
// La nube decide quién trabaja con una Handy y qué puede hacer (`middleware/sesionPersonal.ts`), y lo
// decide la marca de cada ruta: si una ruta nueva sale sin ella, la Handy entra sin persona —con el
// token del aparato basta— y nadie lo ve, porque la Main pasa por todas igual. La regla se lee del
// fuente de todo `src/` con el analizador de TypeScript (por eso corre en Node; lo común con AUD-27
// está en `helpers/fuenteDeLosRouters.ts`):
//
//   · cada registro de ruta (`get`, `post`, `put`, `patch`, `delete`, `all`) que pasa por `tenantAuth`
//     —en su cadena o en el `use("*")` de su router— lleva EXACTAMENTE UNA marca, en su cadena o en
//     ese `use("*")`: `conSesion()`, `conPermiso(codigo)`, `soloAdministrador()`, `sinSesion(motivo)`,
//     `conSesionFueraDelHub(exigencia)` o un veto de la Main (`soloLaMain(…)`, `soloLaMainVigente(…)`,
//     `soloLaMainCobra`, `soloLaMainEscribeCaja`, o un alias local como `soloLaMainRecupera`);
//   · la marca va detrás de `tenantAuth` (necesita el rol, el negocio y el aparato), y las que miran la
//     sesión dentro del TenantHub (`conSesion`, `conPermiso`, `soloAdministrador`) detrás de `alHub`:
//     fuera del objeto no hay sesión que mirar, y rechazarían a todo el mundo;
//   · `sinSesion(…, { sinEnlace: true })` —no exigir ni el enlace del aparato— sólo en cerrar sesión,
//     la telemetría y los interruptores (9.2).
//
// **Una y sólo una.** Las marcas no se suman: `conPermiso` ya es `conSesion` y algo más, `sinSesion`
// con cualquier otra se contradice, y un veto de la Main con una marca de persona es una ruta que la
// Handy no alcanza nunca. El código lo aguantaría (`identificar` no vuelve a mirar una persona ya
// identificada), pero con dos no se lee de un vistazo qué pide la ruta, que es lo que este test cuida:
// un router con un `use("*", …, conSesion())` en el que una ruta pide más reparte la marca ruta a ruta.
//
// **Falla cerrado.** Lo que el barrido no sabe leer —una cadena esparcida (`...middlewares`), una
// marca sin llamar o llamada de más, una marca o `tenantAuth` fuera de la cadena de una ruta (en un
// ayudante, dentro del handler), una puerta en un `use` con camino o en un `use("*")` escrito después
// de la ruta, un router autenticado que la `app` no monta, un `conPermiso` con un código que no es un
// literal— sale en `ilegibles` y el test falla. El último bloque se lo comprueba al propio barrido con
// código inventado.
//
// Que la marca HAGA lo que dice lo prueban `todaRutaConSesionLaPide.test.ts` (cada ruta que pide
// persona, pedida por una Handy sin sesión, contesta `sesion_caducada`) y los `puertas.<dominio>.test.ts`.

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { esReferencia, esTexto, leerFichero, sinEnvoltorio, sinPrefijo, type Fuentes } from "./helpers/fuenteDeLosRouters";

/** Todo el worker. */
const todoElWorker: Fuentes = Object.fromEntries(
	Object.entries(import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true })).map(
		([f, t]) => [sinPrefijo(f), t as string],
	),
);
delete todoElWorker["server/worker-configuration.d.ts"];

const SESION = "middleware/sesionPersonal.ts";
const TENANT = "middleware/tenant.ts";
const EN_EL_HUB = "lib/enElHub.ts";
const APP = "app.ts";

/**
 * Las marcas: de qué módulo salen, si se escriben llamándolas (`conSesion()`) o ya son un middleware
 * (`soloLaMainCobra`), y si sólo valen dentro del TenantHub. El bloque «la lista de marcas» comprueba
 * que esto es todo lo que exportan esos dos módulos como middleware, aparte de `tenantAuth`.
 */
const MARCAS: Record<string, { modulo: string; llamada: boolean; delHub: boolean }> = {
	conSesion: { modulo: SESION, llamada: true, delHub: true },
	conPermiso: { modulo: SESION, llamada: true, delHub: true },
	soloAdministrador: { modulo: SESION, llamada: true, delHub: true },
	sinSesion: { modulo: SESION, llamada: true, delHub: false },
	conSesionFueraDelHub: { modulo: SESION, llamada: true, delHub: false },
	soloLaMain: { modulo: TENANT, llamada: true, delHub: false },
	soloLaMainVigente: { modulo: TENANT, llamada: true, delHub: false },
	soloLaMainCobra: { modulo: TENANT, llamada: false, delHub: false },
	soloLaMainEscribeCaja: { modulo: TENANT, llamada: false, delHub: false },
};

/** Las marcas que piden una persona con su sesión: lo que prueba `todaRutaConSesionLaPide.test.ts`. */
const PIDEN_PERSONA = new Set(["conSesion", "conPermiso", "soloAdministrador", "conSesionFueraDelHub"]);

/**
 * Rutas conocidas con la marca que tienen que llevar, escritas a mano: lo que no se puede perder. Si
 * a una le cambian la marca, o el barrido deja de ver su router, sale aquí. Una por cada clase de
 * marca y las que la especificación nombra.
 */
const CONOCIDAS: Record<string, string> = {
	// Antes del login: sin persona, con el enlace.
	"GET /v1/login/users": "sinSesion",
	"GET /v1/login/:id/punch-status": "sinSesion",
	"POST /v1/login/login": "sinSesion",
	"POST /v1/login/punch": "sinSesion",
	"GET /v1/configuracion/business": "sinSesion",
	"GET /v1/configuracion/ticket": "sinSesion",
	"GET /v1/configuracion/contact": "sinSesion",
	"PUT /v1/images/*": "sinSesion",
	"POST /v1/ws/ticket": "sinSesion",
	// Sin persona y sin el enlace.
	"POST /v1/login/logout": "sinSesion(sinEnlace)",
	"POST /v1/telemetry": "sinSesion(sinEnlace)",
	"POST /v1/interruptores": "sinSesion(sinEnlace)",
	// Una persona.
	"GET /v1/trabajadores/permisos": "conSesion()",
	"GET /v1/mesas/layout": "conSesion()",
	"POST /v1/notificaciones": "conSesion()",
	"DELETE /v1/images/*": "conSesionFueraDelHub()",
	// Con la capacidad del comando de la Main.
	"POST /v1/mesas/comandas": "conPermiso(servicio.vender)",
	"POST /v1/venta-rapida/lineas": "conPermiso(servicio.vender)",
	"PUT /v1/mesas/kitchen/line-state": "conPermiso(servicio.cocina)",
	"POST /v1/tareas/:id/finalizar": "conPermiso(tareas.propias)",
	"POST /v1/tareas/:id/finalizar-asignacion": "conPermiso(tareas.gestionar)",
	"GET /v1/stats/mesas": "conPermiso(estadisticas.ver)",
	"POST /v1/reservas-web/avisos": "conPermiso(reservas.gestionar)",
	"POST /v1/email/enviar-pedido": "conPermiso(pedidos.gestionar)",
	"PUT /v1/clientes/:id": "conPermiso(clientes.gestionar)",
	"POST /v1/cuentas/entradas": "conPermiso(cuentas.cobros)",
	// Del administrador.
	"PATCH /v1/configuracion/business": "soloAdministrador()",
	"DELETE /v1/trabajadores/:id": "soloAdministrador()",
	// Sólo la Main.
	"POST /v1/mesas/cobrar-detalles": "soloLaMainCobra",
	"POST /v1/venta-rapida/cobrar-fraccionado": "soloLaMainCobra",
	"POST /v1/cuentas/gastos": "soloLaMainEscribeCaja",
	"POST /v1/login/recuperar-pin/solicitar": "soloLaMain(recuperacion_solo_en_main)",
	"POST /v1/sync/changes": "soloLaMain(forbidden_not_tpv)",
	"POST /v1/pair/create": "soloLaMainVigente(forbidden_not_tpv)",
	"POST /v1/device/list": "soloLaMainVigente(forbidden_not_main)",
	"POST /v1/reservas-web/pendientes": "soloLaMainVigente(forbidden_not_tpv)",
};

/** Las únicas rutas que no exigen ni el enlace del aparato (9.2). */
const SIN_ENLACE = ["POST /v1/login/logout", "POST /v1/telemetry", "POST /v1/interruptores"];

// ── El barrido ────────────────────────────────────────────────────────────────────────────────

/** Los registros de una ruta en un router. `use` sin camino cuenta como `use("*")`. */
const VERBOS = new Set(["get", "post", "put", "patch", "delete", "all", "options", "use"]);
/** Los que son una ruta, no un middleware ni la respuesta a un preflight. */
const DE_RUTA = new Set(["get", "post", "put", "patch", "delete", "all"]);
/** Los que registran de una forma que el barrido no lee. */
const SIN_LEER = new Set(["on", "mount", "basePath"]);

/** Un eslabón de la cadena de una ruta: una marca (con cómo se escribe), `tenantAuth`, `alHub` u otro. */
type Eslabon = { tipo: "marca"; marca: string; descripcion: string; sinEnlace: boolean } | { tipo: "tenantAuth" } | { tipo: "alHub" } | { tipo: "otro" };

type Registro = {
	fichero: string;
	receptor: string;
	verbo: string;
	ruta: string;
	inicio: number;
	cadena: Eslabon[];
};

/** `.route("/v1/x", xRoutes)`: el router `destino` (`fichero#nombre`) cuelga de `fichero#receptor`. */
type Montaje = { fichero: string; receptor: string; ruta: string; destino: string };

/** La puerta de una ruta de la `app`. */
type Puerta = { ruta: string; fichero: string; marca: string; descripcion: string; sinEnlace: boolean };

type Analisis = {
	registros: Registro[];
	montajes: Montaje[];
	puertas: Puerta[];
	/** Lo que no cumple la regla. */
	fallos: string[];
	/** Lo que el barrido no sabe leer. */
	ilegibles: string[];
};

const nombreDeMarca = (e: Eslabon) => (e.tipo === "marca" ? e.marca : e.tipo);

/** Lee las cadenas de todos los routers y decide la puerta de cada ruta autenticada. */
function analizar(proyecto: Fuentes): Analisis {
	const a: Analisis = { registros: [], montajes: [], puertas: [], fallos: [], ilegibles: [] };

	for (const [fichero, texto] of Object.entries(proyecto)) {
		const { sf, importados, refiereA, routerDe, trozo } = leerFichero(fichero, texto);
		const raro = (motivo: string, n: ts.Node) => a.ilegibles.push(`${fichero}: ${motivo} → ${trozo(n)}`);

		/** La marca que nombra `e` (importada, con alias o por su espacio), si nombra una. */
		const marcaImportada = (e: ts.Expression): string | undefined =>
			Object.entries(MARCAS).find(([nombre, m]) => refiereA(e, m.modulo, nombre))?.[0];

		// Los alias locales de una marca, como `const soloLaMainRecupera = soloLaMain("…", 403)`: cuentan
		// como la marca que llaman, escrita sin llamar. Sólo al nivel del fichero.
		const alias = new Map<string, Eslabon>();
		/** Los nodos que nombran una marca o `tenantAuth` donde debe: en una cadena o en un alias. */
		const enSuSitio = new Set<ts.Node>();

		/** La marca que se escribe llamándola: `conPermiso("x")`, con lo que la distingue en su descripción. */
		const marcaLlamada = (llamada: ts.CallExpression, marca: string): Eslabon | undefined => {
			const [primero, segundo] = llamada.arguments.map(sinEnvoltorio);
			let descripcion = marca;
			let sinEnlace = false;
			if (marca === "conPermiso" || marca === "soloLaMain" || marca === "soloLaMainVigente") {
				if (!esTexto(primero)) {
					raro(`\`${marca}\` con algo que no es un texto literal: el barrido no sabe qué pide`, llamada);
					return undefined;
				}
				descripcion = `${marca}(${primero.text})`;
			} else if (marca === "sinSesion") {
				if (segundo !== undefined) {
					const vale =
						ts.isObjectLiteralExpression(segundo) &&
						segundo.properties.length === 1 &&
						ts.isPropertyAssignment(segundo.properties[0]) &&
						ts.isIdentifier(segundo.properties[0].name) &&
						segundo.properties[0].name.text === "sinEnlace" &&
						segundo.properties[0].initializer.kind === ts.SyntaxKind.TrueKeyword;
					if (!vale) {
						raro("`sinSesion` con opciones que no son `{ sinEnlace: true }`", llamada);
						return undefined;
					}
					sinEnlace = true;
					descripcion = "sinSesion(sinEnlace)";
				}
			} else {
				descripcion = `${marca}()`;
			}
			return { tipo: "marca", marca, descripcion, sinEnlace };
		};

		/** Lo que es un argumento de la cadena de una ruta. Apunta en `enSuSitio` lo que se lee de él. */
		const eslabon = (arg: ts.Expression): Eslabon => {
			if (ts.isSpreadElement(arg)) {
				raro("esparce la cadena: escribe cada middleware en la ruta", arg);
				return { tipo: "otro" };
			}
			const s = sinEnvoltorio(arg);
			if (ts.isCallExpression(s)) {
				const callee = sinEnvoltorio(s.expression);
				const marca = marcaImportada(callee);
				if (marca && MARCAS[marca].llamada) {
					enSuSitio.add(callee);
					return marcaLlamada(s, marca) ?? { tipo: "otro" };
				}
				if (marca || (ts.isIdentifier(callee) && alias.has(callee.text))) {
					enSuSitio.add(callee);
					raro("llama a una marca que ya es un middleware", s);
				}
				return { tipo: "otro" };
			}
			if (ts.isIdentifier(s) || ts.isPropertyAccessExpression(s)) {
				if (refiereA(s, TENANT, "tenantAuth")) {
					enSuSitio.add(s);
					return { tipo: "tenantAuth" };
				}
				if (refiereA(s, EN_EL_HUB, "alHub")) return { tipo: "alHub" };
				const marca = marcaImportada(s);
				if (marca) {
					enSuSitio.add(s);
					if (MARCAS[marca].llamada) {
						raro(`\`${marca}\` sin llamar: es \`${marca}(…)\``, s);
						return { tipo: "otro" };
					}
					return { tipo: "marca", marca, descripcion: marca, sinEnlace: false };
				}
				if (ts.isIdentifier(s) && alias.has(s.text) && esReferencia(s)) {
					enSuSitio.add(s);
					return alias.get(s.text)!;
				}
			}
			return { tipo: "otro" };
		};

		for (const st of sf.statements) {
			if (!ts.isVariableStatement(st)) continue;
			for (const d of st.declarationList.declarations) {
				if (!ts.isIdentifier(d.name) || !d.initializer) continue;
				const ini = sinEnvoltorio(d.initializer);
				const callee = ts.isCallExpression(ini) ? sinEnvoltorio(ini.expression) : undefined;
				const marca = callee ? marcaImportada(callee) : undefined;
				if (callee && marca && MARCAS[marca].llamada && ts.isCallExpression(ini)) {
					enSuSitio.add(callee);
					const e = marcaLlamada(ini, marca);
					if (e) alias.set(d.name.text, e);
				}
			}
		}

		function registrar(n: ts.CallExpression, receptor: string, verbo: string) {
			const primero = n.arguments[0] ? sinEnvoltorio(n.arguments[0]) : undefined;
			let ruta: string;
			let resto: readonly ts.Expression[];
			if (esTexto(primero)) {
				ruta = primero.text;
				resto = n.arguments.slice(1);
			} else if (verbo === "use" && primero && !ts.isTemplateExpression(primero) && !ts.isBinaryExpression(primero)) {
				// `use(middleware)`, sin camino: para todas, como `use("*", …)`.
				ruta = "*";
				resto = n.arguments;
			} else {
				raro("registra un camino que no es un texto literal", n);
				return;
			}
			a.registros.push({ fichero, receptor, verbo, ruta, inicio: n.getStart(sf), cadena: resto.map(eslabon) });
		}

		function montar(n: ts.CallExpression, receptor: string) {
			const [camino, destino] = n.arguments.map(sinEnvoltorio);
			if (!esTexto(camino) || !destino || !ts.isIdentifier(destino) || n.arguments.length !== 2) {
				raro("monta un router de una forma que el barrido no sigue", n);
				return;
			}
			const importado = importados.get(destino.text);
			const clave = importado ? `${importado.modulo}#${importado.importado}` : `${fichero}#${destino.text}`;
			a.montajes.push({ fichero, receptor, ruta: camino.text, destino: clave });
		}

		const ver = (n: ts.Node): void => {
			if (ts.isTypeNode(n) || ts.isImportDeclaration(n)) return;

			if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
				const receptor = routerDe(n.expression.expression);
				const verbo = n.expression.name.text;
				if (receptor !== undefined && SIN_LEER.has(verbo)) raro(`registra con \`.${verbo}\`: el barrido no lo sigue`, n);
				if (receptor !== undefined && VERBOS.has(verbo)) registrar(n, receptor, verbo);
				if (receptor !== undefined && verbo === "route") montar(n, receptor);
			}

			// Una marca o `tenantAuth` nombrados fuera de la cadena de una ruta (o de un alias de marca): en
			// un ayudante, dentro de un handler, en una lista que luego se esparce. El barrido no lo sigue.
			if ((ts.isIdentifier(n) && esReferencia(n)) || ts.isPropertyAccessExpression(n)) {
				const e = n as ts.Expression;
				const nombra = refiereA(e, TENANT, "tenantAuth") || marcaImportada(e) !== undefined || (ts.isIdentifier(n) && alias.has(n.text));
				if (nombra && !enSuSitio.has(n)) raro("nombra una marca o `tenantAuth` fuera de la cadena de una ruta", n);
			}

			ts.forEachChild(n, ver);
		};
		ver(sf);
	}

	decidir(a);
	return a;
}

/** Con los registros leídos: el camino completo de cada router, y la puerta de cada ruta. */
function decidir(a: Analisis): void {
	/** El camino en el que la `app` monta cada router (`fichero#nombre`). */
	const prefijos = new Map<string, string>([[`${APP}#app`, ""]]);
	for (let vuelta = 0; vuelta < 5; vuelta++) {
		for (const m of a.montajes) {
			const padre = prefijos.get(`${m.fichero}#${m.receptor}`);
			if (padre !== undefined && !prefijos.has(m.destino)) prefijos.set(m.destino, padre + m.ruta);
		}
	}

	const routers = new Map<string, Registro[]>();
	for (const r of a.registros) {
		const clave = `${r.fichero}#${r.receptor}`;
		routers.set(clave, [...(routers.get(clave) ?? []), r]);
	}

	for (const [clave, registros] of routers) {
		const usos = registros.filter((r) => r.verbo === "use");
		const rutas = registros.filter((r) => DE_RUTA.has(r.verbo));
		const conPuerta = (r: Registro) => r.cadena.some((e) => e.tipo === "marca" || e.tipo === "tenantAuth");

		for (const u of usos) {
			if (u.ruta !== "*" && conPuerta(u)) {
				a.ilegibles.push(`${u.fichero}: una puerta en un \`use("${u.ruta}")\`: va en \`use("*")\` o en la cadena de la ruta`);
			}
			if (u.ruta === "*" && conPuerta(u) && rutas.some((r) => r.inicio < u.inicio)) {
				a.ilegibles.push(`${u.fichero}: un \`use("*")\` con una puerta escrito después de alguna ruta, que no la cubre`);
			}
		}

		for (const r of rutas) {
			// Lo que corre delante del handler, en orden: los `use` que la cubren y su cadena.
			const delante = [
				...usos.filter((u) => u.inicio < r.inicio && (u.ruta === "*" || u.ruta === r.ruta)).flatMap((u) => u.cadena),
				...r.cadena,
			];
			const auth = delante.findIndex((e) => e.tipo === "tenantAuth");
			const marcas = delante.flatMap((e, i) => (e.tipo === "marca" ? [{ e, i }] : []));
			const prefijo = prefijos.get(clave);
			const nombre = `${r.verbo.toUpperCase()} ${prefijo === undefined ? `${r.fichero}:` : prefijo}${r.ruta === "/" && prefijo ? "" : r.ruta}`;

			if (auth === -1) {
				if (marcas.length > 0) a.fallos.push(`${nombre}: lleva una marca sin \`tenantAuth\` delante`);
				continue;
			}
			if (prefijo === undefined) {
				a.ilegibles.push(`${r.fichero}: el router \`${r.receptor}\` pasa por \`tenantAuth\` y la \`app\` no lo monta`);
				continue;
			}
			if (marcas.length !== 1) {
				const cuales = marcas.map(({ e }) => nombreDeMarca(e)).join(", ");
				a.fallos.push(`${nombre}: ${marcas.length === 0 ? "sin marca" : `${marcas.length} marcas (${cuales})`}`);
				continue;
			}
			const [{ e, i }] = marcas;
			if (e.tipo !== "marca") continue;
			if (i < auth) a.fallos.push(`${nombre}: \`${e.marca}\` va delante de \`tenantAuth\``);
			if (MARCAS[e.marca].delHub && !delante.slice(0, i).some((x) => x.tipo === "alHub")) {
				a.fallos.push(`${nombre}: \`${e.marca}\` mira la sesión en el TenantHub y no lleva \`alHub\` delante`);
			}
			a.puertas.push({ ruta: nombre, fichero: r.fichero, marca: e.marca, descripcion: e.descripcion, sinEnlace: e.sinEnlace });
		}
	}
}

/** Lo que exportan como middleware los módulos de las marcas, según su propio fuente. */
function middlewaresExportados(proyecto: Fuentes): string[] {
	const salida: string[] = [];
	for (const modulo of [SESION, TENANT]) {
		const sf = ts.createSourceFile(modulo, proyecto[modulo], ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
		const exportado = (n: ts.Node) =>
			ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
		const fabricas = new Set<string>();
		for (const st of sf.statements) {
			if (ts.isFunctionDeclaration(st) && st.name && st.type?.getText(sf).startsWith("MiddlewareHandler")) {
				fabricas.add(st.name.text);
				if (exportado(st)) salida.push(st.name.text);
			}
		}
		for (const st of sf.statements) {
			if (!ts.isVariableStatement(st) || !exportado(st)) continue;
			for (const d of st.declarationList.declarations) {
				if (!ts.isIdentifier(d.name)) continue;
				const tipado = d.type?.getText(sf).startsWith("MiddlewareHandler") ?? false;
				const ini = d.initializer ? sinEnvoltorio(d.initializer) : undefined;
				const deFabrica = ini !== undefined && ts.isCallExpression(ini) && ts.isIdentifier(ini.expression) && fabricas.has(ini.expression.text);
				if (tipado || deFabrica) salida.push(d.name.text);
			}
		}
	}
	return salida.filter((n) => n !== "tenantAuth").sort();
}

const delWorker = analizar(todoElWorker);
const porRuta = new Map(delWorker.puertas.map((p) => [p.ruta, p]));
describe("SEC-SESION: toda ruta autenticada declara su puerta", () => {
	it("todo lo que nombra una puerta lo nombra de una forma que el barrido entiende", () => {
		expect(delWorker.ilegibles).toEqual([]);
	});

	it("cada ruta que pasa por tenantAuth lleva una y sólo una marca, detrás de tenantAuth (y de alHub si mira la sesión)", () => {
		expect(
			delWorker.fallos,
			"ponle su marca: la de su comando en la Main (`conPermiso`, `soloAdministrador`, `conSesion`) o `sinSesion(motivo)`",
		).toEqual([]);
	});

	it("las rutas conocidas llevan la marca que les toca", () => {
		const vistas = Object.fromEntries(Object.keys(CONOCIDAS).map((r) => [r, porRuta.get(r)?.descripcion ?? "(no la veo)"]));
		expect(vistas).toEqual(CONOCIDAS);
	});

	it("sólo cerrar sesión, la telemetría y los interruptores se saltan el enlace", () => {
		expect(delWorker.puertas.filter((p) => p.sinEnlace).map((p) => p.ruta).sort()).toEqual([...SIN_ENLACE].sort());
	});

	it("la lista de marcas es lo que exportan como middleware sus módulos", () => {
		// Una marca nueva en `sesionPersonal.ts` o un veto nuevo en `tenant.ts` entra en `MARCAS`, o
		// el barrido no la vería y las rutas que la llevan saldrían «sin marca».
		expect(middlewaresExportados(todoElWorker)).toEqual(Object.keys(MARCAS).sort());
	});

	it("el barrido mira de verdad, no una lista vacía", () => {
		// Sin esto, un glob o una regla que dejara de casar convertiría lo de arriba en verde
		// permanente — que es exactamente el fallo mudo que viene a evitar.
		expect(Object.keys(todoElWorker).length).toBeGreaterThan(50);
		expect(delWorker.puertas.length).toBeGreaterThan(150);
		expect(new Set(delWorker.puertas.map((p) => p.fichero)).size).toBeGreaterThan(20);
		expect(new Set(delWorker.puertas.map((p) => p.marca))).toEqual(new Set(Object.keys(MARCAS)));
		expect(delWorker.puertas.filter((p) => PIDEN_PERSONA.has(p.marca)).length).toBeGreaterThan(100);
		expect(delWorker.montajes.length).toBeGreaterThan(20);
	});
});

// ── El propio barrido ─────────────────────────────────────────────────────────────────────────
//
// Es un programa y también se equivoca. Estos casos son las formas de saltárselo que se le ven y el
// código de siempre que tiene que dejar pasar.

describe("SEC-SESION: el barrido de las puertas falla cerrado", () => {
	const RUTA = "domains/inventado/inventado.routes.ts";
	const CABECERA = [
		'import { Hono } from "hono";',
		'import { soloLaMain, soloLaMainCobra, tenantAuth } from "../../middleware/tenant";',
		'import { conPermiso, conSesion, sinSesion, soloAdministrador } from "../../middleware/sesionPersonal";',
		'import * as Sesion from "../../middleware/sesionPersonal";',
		'import { alHub } from "../../lib/enElHub";',
		'import { cuerpo } from "../../lib/validacion";',
		"export const xRoutes = new Hono();",
	].join("\n");
	const LA_APP = 'import { Hono } from "hono";\nimport { xRoutes } from "./domains/inventado/inventado.routes";\nconst app = new Hono();\napp.route("/v1/x", xRoutes);\n';

	/** El barrido sobre un router inventado con ese cuerpo, montado en `/v1/x`. */
	const router = (cuerpo: string, otros: Fuentes = {}) => analizar({ [APP]: LA_APP, [RUTA]: `${CABECERA}\n${cuerpo}\n`, ...otros });

	it("entiende las formas de siempre", () => {
		const a = router(`
			const soloLaMainRecupera = soloLaMain("recuperacion_solo_en_main", 403);
			xRoutes.use("/lectura", lecturaPorPost());
			xRoutes.use("*", tenantAuth, alHub);
			xRoutes.get("/a", conSesion(), h);
			xRoutes.post("/b", conPermiso("servicio.vender"), cuerpo(S.x), h);
			xRoutes.patch("/c", soloAdministrador(), cuerpo(S.x), h);
			xRoutes.get("/d", sinSesion("antes del login"), h);
			xRoutes.post("/e", sinSesion("cerrar", { sinEnlace: true }), h);
			xRoutes.post("/f", soloLaMainCobra, cuerpo(S.x), h);
			xRoutes.post("/g", soloLaMainRecupera, h);
			xRoutes.get("/h", Sesion.conPermiso("stock.ajustar"), h);
			xRoutes.post("/", conSesion(), h);
		`);
		expect(a.ilegibles).toEqual([]);
		expect(a.fallos).toEqual([]);
		expect(a.puertas.map((p) => `${p.ruta} ${p.descripcion}`)).toEqual([
			"GET /v1/x/a conSesion()",
			"POST /v1/x/b conPermiso(servicio.vender)",
			"PATCH /v1/x/c soloAdministrador()",
			"GET /v1/x/d sinSesion",
			"POST /v1/x/e sinSesion(sinEnlace)",
			"POST /v1/x/f soloLaMainCobra",
			"POST /v1/x/g soloLaMain(recuperacion_solo_en_main)",
			"GET /v1/x/h conPermiso(stock.ajustar)",
			"POST /v1/x conSesion()",
		]);
	});

	it("la marca del `use(\"*\")` cubre las rutas del router, y `tenantAuth` en la cadena también vale", () => {
		const a = router(`
			xRoutes.use("*", tenantAuth, alHub, conPermiso("clientes.gestionar"));
			xRoutes.get("/a", h);
			export const yRoutes = new Hono();
			yRoutes.put("/b", bodyLimit({ maxSize: 1 }), tenantAuth, sinSesion("la cola"), h);
			yRoutes.get("/publica", h);
		`, { [APP]: `${LA_APP}import { yRoutes } from "./domains/inventado/inventado.routes";\napp.route("/v1/y", yRoutes);\n` });
		expect(a.ilegibles).toEqual([]);
		expect(a.fallos).toEqual([]);
		expect(a.puertas.map((p) => `${p.ruta} ${p.descripcion}`)).toEqual([
			"GET /v1/x/a conPermiso(clientes.gestionar)",
			"PUT /v1/y/b sinSesion",
		]);
	});

	it.each([
		["una ruta sin marca", 'xRoutes.use("*", tenantAuth, alHub);\nxRoutes.get("/a", h);', "sin marca"],
		["una ruta sin marca con tenantAuth en su cadena", 'xRoutes.get("/a", tenantAuth, h);', "sin marca"],
		["dos marcas en la cadena", 'xRoutes.use("*", tenantAuth, alHub);\nxRoutes.get("/a", conSesion(), conPermiso("servicio.vender"), h);', "2 marcas"],
		["una marca en el router y otra en la ruta", 'xRoutes.use("*", tenantAuth, alHub, conSesion());\nxRoutes.get("/a", conPermiso("servicio.vender"), h);', "2 marcas"],
		["sinSesion con un veto de la Main", 'xRoutes.use("*", tenantAuth);\nxRoutes.post("/a", sinSesion("x"), soloLaMainCobra, h);', "2 marcas"],
		["la marca delante de tenantAuth", 'xRoutes.post("/a", sinSesion("x"), tenantAuth, h);', "delante de `tenantAuth`"],
		["una marca de sesión sin alHub", 'xRoutes.use("*", tenantAuth);\nxRoutes.get("/a", conSesion(), h);', "no lleva `alHub`"],
		["una marca de sesión con alHub detrás", 'xRoutes.get("/a", tenantAuth, conSesion(), alHub, h);', "no lleva `alHub`"],
		["una marca sin tenantAuth", 'xRoutes.get("/a", sinSesion("x"), h);', "sin `tenantAuth`"],
	])("no deja pasar %s", (_que, cuerpo, motivo) => {
		const a = router(cuerpo);
		expect(a.ilegibles, cuerpo).toEqual([]);
		expect(a.fallos.join("\n"), cuerpo).toContain(motivo);
	});

	it.each([
		["una cadena esparcida", 'const laMain = [tenantAuth, soloLaMainCobra];\nxRoutes.post("/a", ...laMain, h);'],
		["una marca sin llamar", 'xRoutes.use("*", tenantAuth, alHub);\nxRoutes.get("/a", conSesion, h);'],
		["un veto llamado de más", 'xRoutes.use("*", tenantAuth);\nxRoutes.post("/a", soloLaMainCobra(), h);'],
		["una marca dentro del handler", 'xRoutes.use("*", tenantAuth, alHub);\nxRoutes.get("/a", async (c, next) => conSesion()(c, next));'],
		["una marca en un ayudante", "export const puerta = () => conSesion();"],
		["tenantAuth en un ayudante", "export const auth = [tenantAuth];"],
		["una puerta en un `use` con camino", 'xRoutes.use("/a", tenantAuth, conSesion());\nxRoutes.get("/a", h);'],
		["un `use(\"*\")` con la puerta escrito después", 'xRoutes.get("/a", h);\nxRoutes.use("*", tenantAuth, alHub, conSesion());'],
		["un conPermiso con un código calculado", 'xRoutes.use("*", tenantAuth, alHub);\nxRoutes.get("/a", conPermiso(CODIGO), h);'],
		["sinSesion con otras opciones", 'xRoutes.use("*", tenantAuth);\nxRoutes.get("/a", sinSesion("x", opciones), h);'],
		["un camino que no es un literal", 'xRoutes.use("*", tenantAuth, alHub);\nxRoutes.get(RUTA, conSesion(), h);'],
		["un registro con `.on`", 'xRoutes.use("*", tenantAuth, alHub);\nxRoutes.on("GET", "/a", conSesion(), h);'],
		["un router autenticado que la app no monta", 'export const zRoutes = new Hono();\nzRoutes.get("/a", tenantAuth, sinSesion("x"), h);'],
	])("en la cadena no deja pasar %s", (_que, cuerpo) => {
		expect(router(cuerpo).ilegibles, cuerpo).not.toEqual([]);
	});

	it("los comentarios y los textos no cuentan", () => {
		const a = router(`
			// xRoutes.get("/a", tenantAuth, h);   conSesion()
			const AYUDA = "usa conSesion() o sinSesion(motivo) detrás de tenantAuth";
			xRoutes.get("/publica", h);
		`);
		expect(a.ilegibles).toEqual([]);
		expect(a.fallos).toEqual([]);
		expect(a.puertas).toEqual([]);
	});
});
