// src/domains/images/images.routes.ts
//
// Subrouter Hono de IMÁGENES (bucket R2 `IMAGES`). Se monta en /v1/images (index.ts).
//
// Modelo de claves: replican EXACTAMENTE la ruta local de la Main, con el tenant como
// carpeta raíz → `{tenantId}/images/{subcarpeta}/{uuid}.jpg`. Así la `Ruta_Imagen` que ya
// guarda la app (`images/{subcarpeta}/{uuid}.jpg`) sirve verbatim en los tres lados:
//   - Main:  appDataDir + Ruta_Imagen
//   - R2:    {tenant}/ + Ruta_Imagen
//   - Handy: {worker}/v1/images/{tenant}/ + Ruta_Imagen (`handy_url_imagenes` en la app)
//
// Rutas:
//   - GET    /:tenant/*   → PÚBLICO. Sirve el objeto desde R2 con Cache-Control inmutable. Es la
//                           URL que carga el <img> de la Handy (INFRA-03: ya no lee del `r2.dev`
//                           del bucket). El nombre de archivo es un UUID no adivinable (no
//                           enumerable). La Cache API se intenta, pero en `workers.dev` no se
//                           cuenta con ella: la caché que vale es la de la webview (ver abajo).
//   - PUT    /*           → FIRMADO (JWT + device-proof). Sube bytes; el tenant sale del
//                           token (no del path). Sólo la app (Main/Handy emparejados) escribe.
//   - DELETE /*           → FIRMADO. Borra el objeto (reemplazo/limpieza) y purga su copia
//                           cacheada en el edge (REV-20; ver la nota del handler sobre el alcance).
//
// SEC-SESION · Ninguna se ejecuta en el TenantHub (son de R2 y de la caché del edge), y cada una lleva
// su marca:
//   - PUT sin persona (`sinSesion`): la cola de imágenes de la Handy sube también después del logout
//     (el permiso se pidió al guardarla, en `save_image`). Sí el enlace del aparato.
//   - DELETE con persona (`conSesionFueraDelHub`, que le pregunta al TenantHub por RPC): la de la
//     sesión, con el permiso de la carpeta, como `images_delete` en la Main.
//   - POST /download sin persona (`sinSesion`): sólo la usa la Main, y lo que da ya es público por
//     el GET.
//
// El bucket guarda también el PDF de las facturas, en `{tenant}/facturas/` (`domains/facturas/`).
// Ninguna de estas rutas lo entrega, lo acepta ni lo borra: todas exigen una ruta con la forma de
// `RUTA_DE_IMAGEN`, que empieza por `images/` y acaba en una extensión de imagen, y el GET público
// además un negocio sin barras (`NEGOCIO_DEL_CAMINO`). Lo vigila `test/facturasEnElBucket.test.ts`.

import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import * as z from "zod";

import type { Env } from "../../env";
import type { Exigencia } from "../../lib/permisos";
import { tenantAuth, type TenantVars } from "../../middleware/tenant";
import { conSesionFueraDelHub, sinSesion } from "../../middleware/sesionPersonal";
import { cuerpoConIdentificador } from "../../lib/validacion";
import { DEMASIADAS_PETICIONES, pasaElLimitador } from "../../lib/limitador";
import { ipDeLaPeticion } from "../pairing/pairing.avisos";
// Lo que viaja en el camino: una carpeta de la lista y un UUID con su extensión (OBS-06).
import { RUTA_DE_IMAGEN } from "./rutaDeImagen";

type Ctx = { Bindings: Env; Variables: TenantVars };

/**
 * La carpeta de un negocio en el bucket: todas sus claves empiezan por aquí. Acaba en `/`, así que
 * la de un negocio no es el principio de la de otro (`abc/` no casa con `abcd/…`). Es también lo
 * que se borra al retirar un negocio de pruebas (`domains/admin/pruebas.ts`).
 */
export function prefijoDelNegocio(tenantId: string): string {
	return `${tenantId}/`;
}

export const imagesRoutes = new Hono<Ctx>();

/**
 * El negocio en el camino del GET público: un id de negocio (un UUID; letras, cifras y guiones).
 * Ni una barra, ni un punto, ni un `%`: lo que se le pega detrás es una carpeta del bucket.
 */
const NEGOCIO_DEL_CAMINO = /^[A-Za-z0-9_-]{1,128}$/;

const MAX_BYTES = 5 * 1024 * 1024; // 5 MB (la Main ya comprime antes de subir)
const CACHE_CONTROL = "public, max-age=31536000, immutable";

/**
 * INFRA-03 · Lo que contesta el GET cuando no da una imagen (ruta mala, aún no subida, frenado): no
 * se guarda en ningún caché, ni en el de la webview ni en uno intermedio. Una imagen que no estaba
 * puede llegar en segundos, y el mismo URL tiene que dar entonces el 200.
 */
const SIN_CACHE = { "Cache-Control": "no-store" } as const;

/** RI-67: la query no transforma la imagen; todas sus variantes comparten entrada de caché. */
export function claveCacheImagen(request: Request): Request {
	const url = new URL(request.url);
	url.search = "";
	return new Request(url, { method: "GET", headers: request.headers });
}

function contentTypeFor(relPath: string): string {
    const ext = relPath.split(".").pop()?.toLowerCase();
    return ext === "png" ? "image/png" : "image/jpeg";
}

// RI-07: no confiar en el MIME enviado; el procesamiento completo ocurre en Rust. Sólo JPEG y PNG: un
// WebP no lo decodifica la Main (AUD-30), y uno elegido en la pantalla lo convierte antes la webview
// (`guardarImagen.ts`), así que lo guardado nunca lo es (M-081).
export function tipoImagen(bytes: Uint8Array): string | null {
    if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
    if (bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((b, i) => bytes[i] === b)) return "image/png";
    return null;
}

// AUD-31: las cotas de RI-07 en la Main (`imagenes::decodificar`): 8192 px de lado y 24 Mpx. Lo que se
// sube a R2 lo pinta la Handy tal cual (por el GET de abajo) y lo baja la Main; la app sube siempre lo que ya ha
// reconstruido `imagenes::procesar` (1024 px como mucho), así que esto sólo para a quien sube otra cosa
// con las credenciales de un dispositivo.
const MAX_LADO = 8192;
const MAX_PIXELES = 24_000_000;

/**
 * AUD-31 · Las dimensiones que declara la cabecera de un PNG (`IHDR`) o de un JPEG (su `SOF`), sin
 * decodificar nada. `null` si no se encuentran: una imagen así no se sube.
 */
export function dimensionesDeImagen(bytes: Uint8Array): { ancho: number; alto: number } | null {
    const u16 = (i: number) => (bytes[i] << 8) | bytes[i + 1];
    const u32 = (i: number) => ((bytes[i] << 24) >>> 0) + (bytes[i + 1] << 16) + (bytes[i + 2] << 8) + bytes[i + 3];
    if (tipoImagen(bytes) === "image/png") {
        // La firma (8), la longitud del primer trozo (4) y su tipo, que tiene que ser IHDR.
        if (bytes.length < 24 || String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR") return null;
        return { ancho: u32(16), alto: u32(20) };
    }
    if (tipoImagen(bytes) === "image/jpeg") {
        let i = 2;
        while (i + 3 < bytes.length) {
            if (bytes[i] !== 0xff) return null;
            const marca = bytes[i + 1];
            // Relleno (0xFF repetido) y marcas sin longitud.
            if (marca === 0xff) { i++; continue; }
            if (marca === 0x01 || (marca >= 0xd0 && marca <= 0xd8)) { i += 2; continue; }
            // Fin de la imagen o principio de los datos sin haber dicho su tamaño.
            if (marca === 0xd9 || marca === 0xda) return null;
            // SOF0–SOF15, salvo DHT (C4), JPG (C8) y DAC (CC): longitud, precisión, alto y ancho.
            if (marca >= 0xc0 && marca <= 0xcf && marca !== 0xc4 && marca !== 0xc8 && marca !== 0xcc) {
                if (i + 8 >= bytes.length) return null;
                return { alto: u16(i + 5), ancho: u16(i + 7) };
            }
            i += 2 + u16(i + 2);
        }
        return null;
    }
    return null;
}

/** AUD-31 · ¿Cabe en las cotas de RI-07? Un JPEG o un PNG que dice cuánto mide y no se pasa. */
export function dentroDeLasCotas(bytes: Uint8Array): boolean {
    const d = dimensionesDeImagen(bytes);
    return !!d && d.ancho > 0 && d.alto > 0 && d.ancho <= MAX_LADO && d.alto <= MAX_LADO && d.ancho * d.alto <= MAX_PIXELES;
}

// ───────────────── LECTURA (pública) ─────────────────
//
// INFRA-03 · Es lo que pinta la Handy: `handy_url_imagenes` (Rust) le da `{CLOUD_API_BASE}/v1/images/
// {tenant}` y `imageUrl.ts` le pega la `Ruta_Imagen`. Antes la leía del `r2.dev` del bucket, que
// Cloudflare reserva para desarrollo (límite de peticiones, sin caché).
//
// ⚠️ **Cada imagen que llega aquí puede ser una lectura de R2.** El worker se sirve por `workers.dev`
// (INFRA-04), y la documentación de Cloudflare sólo promete la Cache API en un dominio propio: el
// `caches.default` de abajo se queda por si funciona, pero no se cuenta con él. Lo que ahorra
// peticiones es la caché de la webview: el 200 sale con `immutable` y un año de vida, y el URL no
// cambia mientras la imagen sea la misma (el nombre es su UUID). Lo que cuesta cada fallo de esa
// caché: una petición del worker y una operación de clase B de R2.
//
// Por eso lleva un filtro por IP (`LIMITADOR_IMAGENES`, `wrangler.json`), holgado a propósito: una
// Handy que estrena la carta pide cientos de golpe, y las de un bar salen por la misma IP. Sólo cuenta
// lo que llega a R2 (un acierto de caché no). Como los demás, si falta o falla, deja pasar.

imagesRoutes.get("/:tenant/*", async (c) => {
	const tenant = (c.req.param("tenant") || "").trim();
	// Hono no registra `*` como parámetro con nombre. Derivar la ruta del pathname montado.
	const relPath = relPathFromUrl(c.req.url).split("/").slice(1).join("/");
	// El negocio nombra una carpeta del bucket: sin barras (Hono descodifica `%2F` en el parámetro)
	// ni nada que no tenga un id de negocio. Con la ruta, que empieza siempre por `images/`, es lo que
	// hace que este GET no llegue a otra carpeta del negocio, como la de sus facturas.
	if (!NEGOCIO_DEL_CAMINO.test(tenant) || !RUTA_DE_IMAGEN.test(relPath)) {
		return c.json({ error: "bad_image_path" }, 400, SIN_CACHE);
	}

	const cache = caches.default;
	const cacheKey = claveCacheImagen(c.req.raw);
	const cached = await cache.match(cacheKey);
	if (cached) return cached;

	if (!(await pasaElLimitador(c.env.LIMITADOR_IMAGENES, ipDeLaPeticion(c.req.raw), "images"))) {
		return c.json(
			{ error: "too_many_attempts", message: DEMASIADAS_PETICIONES },
			429,
			{ ...SIN_CACHE, "Retry-After": "60" },
		);
	}

	const key = prefijoDelNegocio(tenant) + relPath;
	const obj = await c.env.IMAGES.get(key);
	if (!obj) {
		// 404 SIN cachear (INFRA-03: `no-store`): la imagen puede llegar en segundos (la subida va por
		// otro canal); el frontend reintenta el mismo URL y, cuando exista, el GET ya responde 200.
		return c.json({ error: "not_found" }, 404, SIN_CACHE);
	}

	const headers = new Headers();
	headers.set("Content-Type", contentTypeFor(relPath));
	headers.set("Cache-Control", CACHE_CONTROL);
	headers.set("X-Content-Type-Options", "nosniff");
	if (obj.httpEtag) headers.set("ETag", obj.httpEtag);

	const res = new Response(obj.body, { headers });
	// Sólo cacheamos las respuestas 200 (nunca los 404).
	c.executionCtx.waitUntil(cache.put(cacheKey, res.clone()));
	return res;
});

// ───────────────── ESCRITURA (firmada) ─────────────────

/** Extrae `relPath` del pathname completo de la petición, eliminando el prefijo `/v1/images/`.
 *  Más robusto que `c.req.param("*")` en subrouters de Hono, que puede incluir o excluir
 *  la barra inicial dependiendo de la versión y del modo de montaje. */
function relPathFromUrl(url: string): string {
	try {
		const pathname = new URL(url).pathname; // /v1/images/images/productos/uuid.jpg
		return pathname.replace(/^\/v1\/images\//, "").trim();
	} catch {
		return "";
	}
}

/** Los dos resúmenes MD5 son el mismo (el de R2 viene en `checksums.md5`). Sin el suyo, no se da por igual. */
function mismoMd5(a: ArrayBuffer | undefined, b: ArrayBuffer): boolean {
	if (!a || a.byteLength !== b.byteLength) return false;
	const x = new Uint8Array(a);
	const y = new Uint8Array(b);
	return x.every((v, i) => v === y[i]);
}

/**
 * SEC-SESION (9.2) · Lo que contesta subir a una clave que ya está en el bucket (`hay`): ok, sin
 * reescribirla, si guarda esos mismos bytes (el reintento de una subida que ya entró); si guarda otros,
 * o no se sabe cuáles, el 409.
 */
function yaSubida(c: Context, key: string, hay: R2Object | null, md5: ArrayBuffer): Response {
	if (hay && mismoMd5(hay.checksums.md5, md5)) return c.json({ ok: true, key });
	return c.json({ error: "imagen_ya_subida" }, 409);
}

// SEC-SESION: sin persona. La Handy sube su cola de imágenes en segundo plano (el job `imagenes`, que
// corre siempre), también después del logout: quién podía guardarla se miró al encolarla. Al aparato
// se le exige el enlace vigente: uno caducado se queda con su cola hasta que lo vuelvan a vincular.
//
// Por eso subir no cambia nunca una imagen que ya está: machacar sus bytes sería borrarla y poner otra
// sin la puerta del DELETE (la persona y el permiso de la carpeta). `save_image` estrena un UUID en cada
// imagen, así que lo único que vuelve a subir una clave es el reintento de la cola, con los mismos bytes:
// ése contesta ok sin reescribir, y unos bytes distintos, 409 `imagen_ya_subida` (la cola de Rust la
// aparta). Se mira antes si la clave está y, si no, la escritura sólo entra si sigue sin estar
// (`If-None-Match: *`, en la misma operación de R2, como el PDF de las facturas): dos subidas a la vez
// no se pisan.
imagesRoutes.put("/*", bodyLimit({ maxSize: MAX_BYTES, onError: (c) => c.json({ error: "image_too_large" }, 413) }), tenantAuth, sinSesion("la cola de imágenes sube también después del logout"), async (c) => {
	const relPath = relPathFromUrl(c.req.url);
	if (!RUTA_DE_IMAGEN.test(relPath)) {
		return c.json({ error: "bad_image_path" }, 400);
	}

	const body = await c.req.arrayBuffer();
	if (!body.byteLength) return c.json({ error: "empty_body" }, 400);
	if (body.byteLength > MAX_BYTES) return c.json({ error: "image_too_large" }, 413);

	const bytes = new Uint8Array(body);
	const contentType = tipoImagen(bytes);
	if (!contentType || contentType !== contentTypeFor(relPath)) return c.json({ error: "bad_image_path" }, 400);
	// AUD-31: lo que la Main no decodificaría (`imagenes::decodificar`) tampoco lo pinta la Handy por
	// el GET: ni WebP (AUD-30, `tipoImagen` no lo reconoce) ni una cabecera de más de 8192 px de lado o 24 Mpx.
	if (!dentroDeLasCotas(bytes)) return c.json({ error: "image_too_large" }, 413);
	// El tenant SIEMPRE sale del token (no del cliente): aislamiento por tenant garantizado.
	const key = prefijoDelNegocio(c.get("tenantId")) + relPath;

	// SEC-SESION (9.2): nunca se pisa una imagen que ya está (ver arriba).
	const md5 = await crypto.subtle.digest("MD5", body);
	const hay = await c.env.IMAGES.head(key);
	if (hay) return yaSubida(c, key, hay, md5);
	const escrita = await c.env.IMAGES.put(key, body, {
		httpMetadata: { contentType, cacheControl: CACHE_CONTROL },
		onlyIf: new Headers({ "If-None-Match": "*" }),
	});
	// Otra subida la ha escrito entre medias.
	if (!escrita) return yaSubida(c, key, await c.env.IMAGES.head(key), md5);

	return c.json({ ok: true, key });
});

// ───────────────── DESCARGA (firmada, R2 → Main) ─────────────────
//
// La Main sirve las imágenes desde su disco local, así que necesita BAJAR de R2 las que se
// crearon en otra Handy (cuya fila ya le llegó por sync, pero cuyo binario solo vive en R2).
// Es un POST firmado (no el GET público): el tenant sale del token, no del path, así la Main
// no necesita conocer su propio tenant. El `rel_path` viaja en el cuerpo.
//
// SEC-SESION: sin persona. Sólo la pide la Main (`images_ensure_local`; la Handy pinta por el GET
// público y no la llama), que no tiene sesión personal, y lo que entrega ya es público por el GET. Un
// veto de la Main (`soloLaMainVigente`) costaría dos lecturas de la base central por cada imagen que
// baja, sin cerrar nada. A una Handy le pide el enlace, como a todo lo suyo.
imagesRoutes.post(
	"/download",
	tenantAuth,
	sinSesion("sólo la Main baja imágenes, y lo que da ya es público por el GET"),
	cuerpoConIdentificador(
		z.object({
			rel_path: z
				.string({ message: "bad_image_path" })
				.trim()
				.regex(RUTA_DE_IMAGEN, { message: "bad_image_path" }),
		}),
	),
	async (c) => {
		const key = prefijoDelNegocio(c.get("tenantId")) + c.req.valid("json").rel_path;
		const obj = await c.env.IMAGES.get(key);
		if (!obj) {
			// 404: el binario aún no se ha subido (la subida va por otro canal). La Main reintenta.
			return c.json({ error: "not_found" }, 404);
		}

		const headers = new Headers();
		headers.set("Content-Type", contentTypeFor(c.req.valid("json").rel_path));
		if (obj.httpEtag) headers.set("ETag", obj.httpEtag);
		return new Response(obj.body, { headers });
	},
);

/**
 * URL pública de una imagen: la clave con la que el GET de arriba la guardó en el caché del edge.
 * Se construye sobre el origen de ESTA petición porque es el mismo worker el que sirve las dos.
 */
function urlPublica(reqUrl: string, tenantId: string, relPath: string): string {
	const u = new URL(reqUrl);
	u.pathname = `/v1/images/${tenantId}/${relPath}`;
	u.search = "";
	return u.toString();
}

/**
 * SEC-SESION (9.2) · Lo que pide borrar una imagen según su carpeta, como `exigir_permiso_de_carpeta`
 * de la Main (`save_image`, `images_delete`): el logo, ser Administrador; los productos y las
 * categorías, `catalogo.editar`; los proveedores, `proveedores.gestionar`; lo demás (los alérgenos, o
 * una ruta que no es de imagen y la ruta rechazará), sólo la sesión.
 */
function exigenciaDeLaCarpeta(relPath: string): Exigencia | null {
	switch (RUTA_DE_IMAGEN.exec(relPath)?.[1]) {
		case "logo":
			return { administrador: true };
		case "productos":
		case "categorias":
			return { permiso: "catalogo.editar" };
		case "proveedores":
			return { permiso: "proveedores.gestionar" };
		default:
			return null;
	}
}

/** Lo que exige el borrado de esta petición. */
const exigenciaDelBorrado = (c: Context) => exigenciaDeLaCarpeta(relPathFromUrl(c.req.url));

// SEC-SESION (9.2): borrar pide persona. Se queda en el Worker (purga la caché del edge), así que la
// persona de la sesión y el permiso de la carpeta se le preguntan al TenantHub por RPC; la Main pasa
// sin persona. La Handy lo manda por su cliente de la nube, con la sesión.
imagesRoutes.delete("/*", tenantAuth, conSesionFueraDelHub(exigenciaDelBorrado), async (c) => {
	const relPath = relPathFromUrl(c.req.url);
	if (!RUTA_DE_IMAGEN.test(relPath)) {
		return c.json({ error: "bad_image_path" }, 400);
	}
	const tenantId = c.get("tenantId");
	const key = prefijoDelNegocio(tenantId) + relPath;
	await c.env.IMAGES.delete(key);

	// REV-20: borrarla de R2 no la quitaba de la calle. El GET público la guarda en el caché del
	// edge con `max-age=31536000, immutable`, así que la copia cacheada seguía sirviéndose un año
	// después de borrar el original — para siempre, a efectos prácticos. Es poco enumerable (el
	// nombre es un UUID) pero «borrar» tiene que significar que deja de ser pública.
	//
	// ⚠️ **Esto purga el colo que atiende esta petición, no toda la red.** La Cache API de Workers
	// es por centro de datos y no hay forma de barrer los demás sin el API de purga de Cloudflare,
	// que pide un token nuevo. Cubre el caso real —el bar borra una foto y sus propios
	// dispositivos, que salen por el mismo colo, dejan de verla— y no cubre a quien guardó la URL
	// y la abre desde otro país. Si algún día hace falta que cubra eso, la pieza que falta es ese
	// token, no este código.
	await caches.default.delete(new Request(urlPublica(c.req.url, tenantId, relPath)));

	return c.json({ ok: true });
});
