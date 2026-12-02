// test/helpers/fuenteDeLosRouters.ts
//
// Lo que comparten los barridos que leen los routers del worker con el analizador de TypeScript:
// `sinDatosPersonalesEnLaQuery.node.test.ts` (AUD-27: qué viaja en la URL) y
// `todaRutaDeclaraSuPuerta.node.test.ts` (SEC-SESION: la puerta de cada ruta). Sólo lo de leer un
// fichero —qué importa y con qué nombre, qué routers crea, en qué router acaba una cadena—; lo que
// cada barrido decide con eso, y lo que da por ilegible, es suyo.
//
// Importa `typescript`, que workerd no puede cargar: sólo lo usan los `*.node.test.ts`.

import ts from "typescript";

export type Fuentes = Record<string, string>;

/** De dónde viene un nombre importado y cómo se llama en su módulo (`*` si es un espacio de nombres). */
export type Importado = { modulo: string; importado: string };

/** `../src/domains/x/y.ts` → `domains/x/y.ts`. */
export const sinPrefijo = (fichero: string) => fichero.replace("../src/", "");

/** `./x.schemas` visto desde `domains/y/y.routes.ts` → `domains/y/x.schemas.ts`. */
export function moduloDe(desde: string, especificador: string): string {
	if (!especificador.startsWith(".")) return especificador;
	const partes = desde.split("/").slice(0, -1);
	for (const p of especificador.split("/")) {
		if (p === "..") partes.pop();
		else if (p !== ".") partes.push(p);
	}
	return `${partes.join("/")}.ts`;
}

export function sinEnvoltorio(e: ts.Expression): ts.Expression {
	while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) {
		e = e.expression;
	}
	return e;
}

export const esTexto = (e: ts.Node | undefined): e is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral =>
	e !== undefined && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e));

/** Un identificador que nombra algo, no el nombre de una propiedad ni el de lo que se declara. */
export function esReferencia(id: ts.Identifier): boolean {
	const p = id.parent;
	if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isExportSpecifier(p)) return false;
	if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
	if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)) && p.name === id) return false;
	if (ts.isBindingElement(p) && p.propertyName === id) return false;
	if ((ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.name === id) {
		return false;
	}
	return true;
}

/** `new Hono(…)`. */
export const esHono = (e: ts.Node) => ts.isNewExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "Hono";

/** Un fichero del worker, leído: lo que hace falta para seguir sus nombres y sus routers. */
export type FicheroLeido = {
	fichero: string;
	sf: ts.SourceFile;
	/** Lo que importa el fichero (sin los tipos), por el nombre con el que lo usa. */
	importados: Map<string, Importado>;
	/** Los routers del fichero: lo que se crea con `new Hono(…)`. */
	routers: Set<string>;
	/** `e` es `nombre` de `modulo`: importado con su nombre, con un alias o por su espacio. */
	refiereA: (e: ts.Expression, modulo: string, nombre: string) => boolean;
	/** El nombre con el que se exporta lo que se nombra: `validar` importado como `consulta` es `consulta`. */
	nombreImportado: (e: ts.Expression) => string | undefined;
	/** El router en el que acaba una cadena `xRoutes.get(…).post(…)`, si acaba en uno. */
	routerDe: (e: ts.Expression) => string | undefined;
	/** El texto de un nodo en una línea, recortado: para los mensajes. */
	trozo: (n: ts.Node) => string;
};

export function leerFichero(fichero: string, texto: string): FicheroLeido {
	const sf = ts.createSourceFile(fichero, texto, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const trozo = (n: ts.Node) => n.getText(sf).replace(/\s+/g, " ").slice(0, 80);

	const importados = new Map<string, Importado>();
	for (const s of sf.statements) {
		if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier) || !s.importClause) continue;
		if (s.importClause.isTypeOnly) continue;
		const modulo = moduloDe(fichero, s.moduleSpecifier.text);
		const { name, namedBindings } = s.importClause;
		if (name) importados.set(name.text, { modulo, importado: "default" });
		if (namedBindings && ts.isNamespaceImport(namedBindings)) {
			importados.set(namedBindings.name.text, { modulo, importado: "*" });
		} else if (namedBindings) {
			for (const e of namedBindings.elements) {
				if (!e.isTypeOnly) importados.set(e.name.text, { modulo, importado: (e.propertyName ?? e.name).text });
			}
		}
	}

	const refiereA = (e: ts.Expression, modulo: string, nombre: string): boolean => {
		if (ts.isIdentifier(e)) {
			const o = importados.get(e.text);
			return o !== undefined && o.modulo === modulo && o.importado === nombre && esReferencia(e);
		}
		if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
			const o = importados.get(e.expression.text);
			return o !== undefined && o.modulo === modulo && o.importado === "*" && e.name.text === nombre;
		}
		return false;
	};

	const nombreImportado = (e: ts.Expression): string | undefined => {
		if (ts.isIdentifier(e)) return importados.get(e.text)?.importado ?? e.text;
		if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
			return importados.get(e.expression.text)?.importado === "*" ? e.name.text : undefined;
		}
		return undefined;
	};

	const routers = new Set<string>();
	const recogerRouters = (n: ts.Node) => {
		if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && esHono(sinEnvoltorio(n.initializer))) {
			routers.add(n.name.text);
		}
		ts.forEachChild(n, recogerRouters);
	};
	recogerRouters(sf);

	const routerDe = (e: ts.Expression): string | undefined => {
		let r: ts.Expression = sinEnvoltorio(e);
		while (ts.isCallExpression(r) || ts.isPropertyAccessExpression(r)) r = sinEnvoltorio(r.expression);
		if (ts.isIdentifier(r) && routers.has(r.text)) return r.text;
		return esHono(r) ? "new Hono()" : undefined;
	};

	return { fichero, sf, importados, routers, refiereA, nombreImportado, routerDe, trozo };
}
