# Pruebas de carga

`pnpm carga` monta un negocio de pruebas con una Main y una Handy sintéticas, lanza un plan de
peticiones variadas de un servicio y mide lo que cuesta: los viajes de cada paso a la base central y
al `TenantHub`, que cuenta el propio worker, y en la nube, además, el worker y los dos Durable Objects
por los que pasa la tanda (el del negocio y la base central) con la analítica de Cloudflare. El
código está en [scripts/carga/](../../scripts/carga/) y cada tanda deja su carpeta en
`target/carga/`.

## Qué hace una tanda

1. **Preparación**, como el primer día de un bar:
   - licencia de pruebas (`pruebas: true`) y su activación en la Main, que crea la base del negocio
     en su `TenantHub` con el esquema y el administrador inicial;
   - el socket de la Main, que saluda en recuperación como la real (AUD-15: congela a las Handy), y su
     catch-up;
   - la semilla de la Main por el socket, en lotes `apply_lote` como `subir_pendientes`: el PIN del
     administrador, los datos del negocio, 2 categorías, 4 productos, el plano con sus mesas, los
     permisos del rol Camarero que pide el plan (la nube los mira en cada petición de la Handy), un
     camarero sin PIN y un cliente; después, `recovery_ready` suelta a las Handy;
   - una Handy emparejada (`create` → `claim` → `approve` → `fetch-token`), con su enlace para
     trabajar de 8 horas, su socket, el fichaje de entrada del camarero y del administrador (sin él
     no se entra, RI-83; el administrador entra en la carga) y el login del
     camarero, que le abre su sesión personal: desde ahí sus peticiones llevan `X-Sesion-Personal`,
     como las de la app ([permisos.md](../arquitectura/permisos.md#la-sesión-personal-en-la-nube-sec-sesion)).
     Si la nube la da por caducada a mitad de tanda, se vuelve a entrar y se repite la petición.
2. **Carga**: 33 pasos por vuelta, a 1 por segundo:
   - 3 `OPTIONS` que el worker contesta sin base: la referencia de lo que tarda la red en esa tanda;
   - 14 pantallas de la Handy;
   - 10 escrituras suyas: abrir o retomar la mesa, líneas, quitar una, nota, cocina, clientes y
     fichaje;
   - un login con PIN, que es lo que más CPU gasta en el worker: el del administrador, que desde ahí
     es quien trabaja en la Handy (una sesión por aparato, como en la real);
   - 3 operaciones de la Main por el socket, cada una en su `apply_lote` (abrir mesa, añadir línea y
     cobrar);
   - 2 peticiones de la Main por REST (catch-up e interruptores).

   La Handy trabaja en su mesa y la Main en la 2, para que no se pisen. Los pasos van en serie: si
   uno tarda más de lo que le toca, el siguiente sale en cuanto termina. Con `--vueltas n` el servicio
   se repite sobre el mismo negocio: la Handy abre una mesa nueva en cada vuelta, la Main vuelve a
   abrir y cobrar la suya, y el fichaje sólo va en las dos primeras: la entrada ya la fichó en la
   preparación, así que en la primera ficha la salida y en la segunda la entrada de la segunda parte,
   con el turno partido marcado en el mismo fichaje (una segunda entrada el mismo día sin turno partido
   es un 409, AUD-47).
3. **Comprobación de la subida** (en local, o en la nube con `--sin-medir`): lo que la Main dio por
   confirmado se contrasta con el log de la nube, leído entero por `/v1/sync/changes` desde 0. Cada
   operación tiene que estar una vez, con el `Seq` de su acuse; a la Handy le tiene que haber llegado
   el aviso de cada una, sin datos del negocio, y a la Main ninguno de los suyos. Si no cuadra, la
   tanda falla. Con la medida de Cloudflare no se hace: sus peticiones caerían en el minuto de la
   carga.
4. **Cierre y medida.** Se cierran los sockets, se mide y, en la nube, se retira el negocio.

Las peticiones son las de la app:
- la firma del dispositivo (`DEVICE_PROOF`), `x-client-now`, `x-idempotency-key` y, en las de la
  Handy con alguien dentro, `x-sesion-personal`;
- el saludo firmado del socket y el ping exacto `{"type":"ping"}`, que contesta el edge sin
  despertar al `TenantHub`.

Las operaciones de la Main llevan el SQL que sube su outbox (`crates/tpv-infra-sqlite`), con la hora
en literal, en lotes de hasta 200 operaciones y 256 KB de sentencias, y el acuse trae el veredicto
de cada una (aplicada, ya estaba, sin intentar o rechazada). De cada petición se guarda el desglose
de `Server-Timing` que el worker da a un dispositivo autenticado: cuántos viajes hizo a la base
central y al `TenantHub`, y lo que tardaron. Si cambia el formato de la firma, del socket o de una
ruta, la tanda recibe un 401 o un rechazo y se para: hay que poner al día `scripts/carga/`. `node
--test scripts/carga/firma.test.mjs` fija la firma contra los valores de `device.rs`.

## En este equipo: `pnpm carga --local`

No sale nada a internet ni gasta cuota.

**Requisitos:**
- `pnpm install`;
- el widget compilado en `apps/reservas-web/dist` (`pnpm --filter @tpv/reservas-web build`).

**Qué monta:**
- El worker empaquetado con `wrangler deploy --dry-run` y arrancado con `wrangler dev --local`, sin
  cron y con secretos de usar y tirar. Sus Durable Objects guardan lo suyo en la carpeta de la tanda.
- La base central es su objeto `BaseCentral`, que nace sin aprovisionar: la tanda le da esquema con
  `/v1/admin/central/aprovisionar` y el token de administración local, como a la de producción.
- La base del negocio es el SQLite de su `TenantHub`: el alta la crea igual que en la nube.

Antes de empezar se comprueba que la base central local nace sin aprovisionar (la de producción lo
está) y que, ya aprovisionada, `/health` llega a ella. Al acabar se para wrangler; lo que guardó se
queda en la carpeta de la tanda.

**Qué mide:** los viajes de cada paso a la base central y al `TenantHub` que cuenta el worker, y con
ellos y los lotes de la Main, las peticiones a los Durable Objects por paso.

**Qué no mide:** la CPU, la duración de los Durable Objects y las filas que leen y escriben (tampoco
las de la base central), la latencia real ni el coste de los isolates. Hay un solo isolate, así que
sus cachés de 60 s hacen que la base central se lea mucho menos que en la nube.

## En la nube: `node scripts/carga/carga.mjs --nube`

Va contra el worker desplegado (`TPV_API_BASE` o `--base`) con el `ADMIN_API_TOKEN` del `.env` de la
raíz. Mejor con `node` que con `pnpm carga --nube`: en Windows, Ctrl+C sobre pnpm devuelve el prompt
mientras la tanda sigue detrás, y un segundo Ctrl+C la mataría sin limpiar.

**Antes de empezar se niega si:**
- es entre las 06:20 y las 07:30 UTC, porque una tanda con sus medidas puede durar media hora y
  pisaría el cron diario de las 07:00;
- hay licencias de pruebas sin anular, porque la retirada se las llevaría también: es global.

**Frenos durante la tanda.** Se para ante cualquiera de estos:
- un 401 o un 403;
- un 5xx en la preparación, o dos en la carga;
- una operación de la Main rechazada;
- las peticiones de `--tope` (150 por defecto) antes de limpiar.

Cada uno de esos fallos manda eventos a Axiom o a Sentry, y por eso no se insiste. Ctrl+C deja de
avanzar, se salta las medidas y va directo a retirar. La limpieza no tiene frenos ni tope, y repite
lo que falle.

**Medida:** con el GraphQL de analítica de Cloudflare y la sesión de wrangler de este equipo
(`wrangler auth token`, sin dejar el token en los logs de wrangler): las peticiones y la CPU del
worker, y de los dos Durable Objects por los que pasa la tanda, el del negocio y la base central
(`BaseCentral`), sus invocaciones, su duración y las filas que lee y escribe su SQLite. Mide cinco
ventanas, cada una en sus propios minutos porque los Durable Objects se agregan por minuto:
- la preparación;
- los minutos entre la preparación y la carga, con la sesión abierta y sin tráfico: lo que cuesta una
  Main conectada sin que nadie toque nada;
- la carga;
- el cierre de los sockets, que es coste de la sesión y no de los pasos;
- una de control sin prueba, que da el ruido de fondo.

Empieza a leer 5 minutos después de la carga. Da la medida por buena cuando dos lecturas coinciden y
recogen al menos las peticiones que el generador sabe que mandó. Si no se asienta,
`pnpm carga --medir <carpeta>` vuelve a medir y rehace el informe. Las peticiones al worker no salen
del GraphQL, que mezcla las invocaciones de los Durable Objects: las cuenta el propio generador.

La base central es una para todos los negocios, también los de verdad: lo suyo en cada ventana lleva
lo que hicieran los demás equipos en esos minutos. Lo que gasta la carga en ella es lo de su ventana
menos lo de la de control, que es del mismo largo. Lo incluido de los Durable Objects es de toda la
cuenta, así que el informe suma los dos objetos al calcular cuántos pasos caben al mes.

**Limpieza:** `/v1/admin/pruebas/retirar` anula la licencia y borra lo que el negocio guarda en la
nube: su base en el `TenantHub`, su agenda de reservas web y sus imágenes. El negocio sólo se da por
retirado si la licencia quedó anulada y la retirada no devolvió fallos para él. Aunque la
activación no llegue a contestar, la licencia lleva su negocio reservado desde antes de crear la base
(AUD-09), así que la retirada también la ve. Quedan, como con los E2E, las filas de
`devices` de los dos equipos sintéticos, la del negocio en `tenants` (dada por borrada), la licencia
anulada y las copias diarias que su `TenantHub` llegara a hacer (una por madrugada que pasó vivo).

`pnpm carga --retirar` lista los negocios de pruebas sin retirar; `pnpm carga --retirar --si` los
retira todos y reintenta lo que una retirada anterior no pudo borrar.

No se lanza a la vez que una tanda de E2E: cada una retira todos los negocios de pruebas.

## Opciones

| Opción | Qué hace |
|---|---|
| `--ritmo <n>` | Peticiones por segundo de la carga (1 por defecto, 5 como mucho) |
| `--vueltas <n>` | Repite el servicio sobre el mismo negocio (1 por defecto, 20 como mucho); el tope tiene que dar para todas |
| `--tope <n>` | Peticiones como mucho antes de limpiar (150 por defecto, 70 como mínimo) |
| `--sin-retirar` | En la nube, deja vivo el negocio de pruebas |
| `--sin-medir` | En la nube, no espera a medir Cloudflare y contrasta la subida de la Main |
| `--medir <carpeta>` | Vuelve a medir Cloudflare de una tanda en la nube |
| `--retirar [--si]` | Lista los negocios de pruebas; con `--si`, los retira todos |

## Lo que deja cada tanda

En `target/carga/<fecha>-<local|nube>/`:
- `informe.md`: el resultado de cada paso con sus viajes a la base central y al `TenantHub`, los
  tiempos por tipo, la subida de la Main (sus lotes y el contraste con el log de la nube), el coste
  y cuántos pasos de esa mezcla caben al mes en lo incluido.
- `peticiones.jsonl`: cada petición con su tiempo, su resultado y su `Server-Timing`.
- `estado.json`: los identificadores del negocio, las ventanas de tiempo y lo que dio el contraste.
- En local: `worker.log` y `worker-compilacion.log`, y en `worker/estado/` lo que guardó
  `wrangler dev` (la base central y la del negocio).
- En la nube: `coste.json`.
