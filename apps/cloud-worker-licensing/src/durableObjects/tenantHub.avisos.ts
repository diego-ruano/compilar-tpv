// src/durableObjects/tenantHub.avisos.ts
//
// SEC-SESION · Lo que se le dice a una Handy de un cambio replicado.
//
// La Main recibe cada cambio con sus sentencias ya resueltas (`{type:"change", opId, seq,
// statements}`), que aplica a su SQLite. Una Handy no aplica nada: de las sentencias sólo sacaba qué
// pantallas refrescar (`presencia_handy.rs`). Pero las sentencias llevan los datos del negocio (los
// clientes, los pagos, los `Password_Hash` de los PIN…), y le llegaban a cualquier aparato con el
// socket abierto, con o sin sesión, con o sin permiso y con el enlace caducado. Ahora el TenantHub
// calcula aquí el aviso y a una Handy le manda sólo eso (`MotorTenantHub.broadcastChange`).
//
// El aviso es el JSON exacto de `CambioReplicado` (`tpv-contracts/src/sync.rs`), y esto es un port de
// `tpv_application::use_cases::avisos_nube::aviso`, que la Main sigue usando para lo suyo. Los dos lados
// se prueban contra la misma tabla, `crates/tpv-domain/src/avisos_casos.json` (`test/avisoDeCambio.test.ts`
// aquí): un criterio nuevo es un caso nuevo ahí.
//
// ⚠️ Las expresiones son las de Rust, y en Rust son Unicode: `\w` es `[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}
// \p{Join_Control}]`, `\s` es `\p{White_Space}`, `\d` es `\p{Nd}` y `(?i)` pliega con Unicode. En
// JavaScript, `\w`, `\s` y `\d` no son eso ni con la bandera `u`, así que se escriben con sus
// propiedades. El nombre de la tabla se pasa a minúsculas sólo en ASCII (`to_ascii_lowercase`), el
// número del argumento sólo vale en cifras ASCII (`parse::<usize>`), las columnas se recortan como
// `str::trim` (`recortar`) y las listas salen en el orden de un `BTreeSet<String>`: por bytes de UTF-8,
// que es el de los puntos de código, no el de `sort()` (unidades de UTF-16).

import { recortar } from "../lib/texto";

/** El aviso de un cambio, con los nombres y la forma de `CambioReplicado` en el cable. */
type AvisoDeCambio = {
	/** Las tablas que escribe el cambio, en minúsculas y en orden; `null` si alguna no se sabe: se relee todo. */
	tablas: string[] | null;
	comanda: {
		/** Las comandas que se saben (`ID_Comanda = ?N`, o la columna de un INSERT), en orden. */
		ids: string[];
		/** Toca comandas, líneas o cobros. */
		touchedComanda: boolean;
		/** Alguna de esas sentencias no dice su comanda: se releen todas. */
		uncertain: boolean;
		/** Toca el catálogo o el stock. */
		touchedCatalog: boolean;
	};
};

/** Una sentencia como la difunde el motor (`ResolvedStmt`). */
type Sentencia = { sql: string; args: readonly unknown[] };

const TABLAS_DE_COMANDAS: ReadonlySet<string> = new Set(["comandas", "detalle_comanda", "pagos", "pago_detalles"]);
const TABLAS_DEL_CATALOGO: ReadonlySet<string> = new Set([
	"categorias_producto",
	"productos",
	"lotes_producto",
	"lote_consumos",
	"alergenos",
	"producto_alergenos",
]);

// `(?i)^\s*(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+["`\[]?(\w+)`
const TABLA =
	/^\p{White_Space}*(?:INSERT\p{White_Space}+(?:OR\p{White_Space}+[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]+\p{White_Space}+)?INTO|REPLACE\p{White_Space}+INTO|UPDATE|DELETE\p{White_Space}+FROM)\p{White_Space}+["`\[]?([\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]+)/iu;

// `(?i)ID_Comanda\s*=\s*\?(\d+)`, todas las veces que salga.
const COMANDA = /ID_Comanda\p{White_Space}*=\p{White_Space}*\?(\p{Nd}+)/giu;

// `(?i)INSERT\s+(?:OR\s+\w+\s+)?INTO\s+\w+\s*\(([^)]*)\)`, la primera vez que salga.
const INSERT =
	/INSERT\p{White_Space}+(?:OR\p{White_Space}+[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]+\p{White_Space}+)?INTO\p{White_Space}+[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]+\p{White_Space}*\(([^)]*)\)/iu;

/** `str::to_ascii_lowercase`: sólo de la A a la Z. */
function minusculasAscii(texto: string): string {
	return texto.replace(/[A-Z]+/g, (letras) => letras.toLowerCase());
}

/** Un argumento que identifica una comanda: un texto con algo (`Value::as_str` y no vacío). */
function textoConAlgo(valor: unknown): string | null {
	return typeof valor === "string" && valor.length > 0 ? valor : null;
}

/**
 * El argumento `?N` (desde 1): `parse::<usize>` sólo lee cifras ASCII, y `?0` o uno más allá de los que
 * hay no es ninguno.
 */
function argumento(args: readonly unknown[], cifras: string): unknown {
	if (!/^[0-9]+$/.test(cifras)) return undefined;
	const n = Number(cifras);
	return n >= 1 && n <= args.length ? args[n - 1] : undefined;
}

/** El orden de un `BTreeSet<String>` de Rust: por bytes de UTF-8, que es el de los puntos de código. */
function porBytes(a: string, b: string): number {
	const fin = Math.min(a.length, b.length);
	for (let i = 0; i < fin; i++) {
		const pa = a.codePointAt(i)!;
		const pb = b.codePointAt(i)!;
		if (pa !== pb) return pa < pb ? -1 : 1;
		if (pa > 0xffff) i++;
	}
	return a.length - b.length;
}

/**
 * El aviso de un cambio a partir de sus sentencias: qué tablas toca y qué comandas, sin nada de lo que
 * escribe. Lo mismo que `avisos_nube::aviso` (ver arriba).
 */
export function avisoDeCambio(sentencias: readonly Sentencia[]): AvisoDeCambio {
	const tablas = new Set<string>();
	const ids = new Set<string>();
	let conocida = true;
	let tocada = false;
	let catalogo = false;
	let incierta = false;

	for (const s of sentencias) {
		const sql = typeof s?.sql === "string" ? s.sql : "";
		const args = Array.isArray(s?.args) ? s.args : [];
		const tabla = TABLA.exec(sql);
		// Una sentencia que no se sabe clasificar cuenta como todo a la vez.
		if (!tabla) {
			conocida = false;
			tocada = true;
			catalogo = true;
			incierta = true;
			continue;
		}
		const t = minusculasAscii(tabla[1]);
		if (TABLAS_DEL_CATALOGO.has(t)) catalogo = true;
		if (TABLAS_DE_COMANDAS.has(t)) {
			tocada = true;
			let encontrado = false;
			for (const c of sql.matchAll(COMANDA)) {
				const id = textoConAlgo(argumento(args, c[1]));
				if (id !== null) {
					ids.add(id);
					encontrado = true;
				}
			}
			const insert = INSERT.exec(sql);
			if (insert) {
				const posicion = insert[1].split(",").findIndex((col) => minusculasAscii(recortar(col)) === "id_comanda");
				const id = posicion >= 0 ? textoConAlgo(args[posicion]) : null;
				if (id !== null) {
					ids.add(id);
					encontrado = true;
				}
			}
			if (!encontrado) incierta = true;
		}
		tablas.add(t);
	}

	return {
		tablas: conocida ? [...tablas].sort(porBytes) : null,
		comanda: { ids: [...ids].sort(porBytes), touchedComanda: tocada, uncertain: incierta, touchedCatalog: catalogo },
	};
}
