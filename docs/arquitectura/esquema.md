# Esquema de base de datos y migraciones

Hay **un solo esquema** para la base local de la Main (`data.db`, rusqlite) y para la base de cada negocio
en la nube, que vive en el SQLite de su `TenantHub`: los ficheros `.sql` de
`packages/database/migrations/`, aplicados en orden.
Hoy son seis: `0001_inicial.sql`, con el esquema completo, `0002_negocio.sql`, el sello de la base
(AUD-06, [recuperacion.md](recuperacion.md#una-base-sólo-se-usa-con-la-licencia-de-su-negocio)),
`0003_ingredientes.sql`, los ingredientes ([abajo](#los-ingredientes-0003)),
`0004_producto_sin_categoria.sql`, que deja a un producto sin categoría
([abajo](#borrar-una-categoría-de-productos-0004)), `0005_subida_completa.sql`, el estado local de
la subida completa de la Main a una nube devuelta (`_Sync_Subida*`, DO-SUBIDA,
[sincronizacion.md](sincronizacion.md#la-subida-completa-tras-una-nube-devuelta-do-subida)): tablas del
equipo, escritas por `raw()`, que en la nube existen vacías; `0006_facturas_pdf.sql`, el estado
local del PDF de cada factura completa (`_Facturas_Pdf`, [abajo](#el-andamiaje-local-16-de-0001-y-0002))
y el índice con el que se buscan. En la `0001` están también las horas que dura el enlace para
trabajar de una Handy (`Business_Settings.Horas_Enlace_Handy`, de 1 a 720, 8 por defecto) y quién
abrió cada comanda, añadió cada línea y finalizó cada tarea (`Comandas.Abierta_Por`,
`Detalle_Comanda.Anadida_Por`, `Tarea_Asignaciones.Finalizada_Por`: el ID de usuario; RI-28-AUD).
Las tres se escriben sólo al insertar, con el usuario de la sesión, nunca con lo que mande el
cliente ([permisos.md](permisos.md#la-sesión-personal-en-la-nube-sec-sesion)), y van sin FK, como
las demás firmas ([abajo](#las-firmas-van-sin-fk-fk-firmas)).
(La base central del worker es otra base, con sus propias migraciones: [abajo](#la-base-central).)

| Pieza | Archivo | Rol |
|---|---|---|
| El esquema | `packages/database/migrations/*.sql` | Fuente única |
| Runner de la Main | `crates/tpv-infra-sqlite/src/migrations.rs` | Embebe las migraciones con `include_dir!`, controla `_migrations (name, hash, applied_at)` |
| Runner de la nube | `apps/cloud-worker-licensing/src/server/tenantMigrations.ts` | El mismo control sobre cada base de tenant; registro a mano |
| Foto anti-deriva | `packages/database/schema.snapshot.sql` | El esquema resultante, comparado en un test |
| Esquema de los tests del worker | `apps/cloud-worker-licensing/test/helpers/esquemaTenant.ts` | Aplica las mismas migraciones sobre el SQLite del DO |
| Guardia del registro | `scripts/check-migration-registry.mjs` | En CI: todo `.sql` está registrado en `tenantMigrations.ts` (y los de la base central, en el suyo) |

## Cómo se aplica

Cada base lleva `_migrations`. Una base nueva se construye desde `0001`; una existente aplica sólo lo
que le falta. El hash es el SHA-256 del fichero entero con los finales de línea normalizados
(**incluidos los comentarios**): si una migración ya aplicada cambia, los dos runners fallan con
`migration_altered`. Los dos aplican cada migración en su transacción con las FK apagadas alrededor de
la tanda y comprueban `foreign_key_check` antes de confirmar.

### Por qué con las FK apagadas

Una migración que le quita una restricción a una tabla tiene que reconstruirla: crear la nueva,
copiar, `DROP` de la vieja y renombrar. Con las FK activas, ese `DROP` borra las filas de la tabla y
ejecuta las acciones de las que la apuntan: las hijas con `ON DELETE CASCADE` **se borran, sin error
y sin dejar nada que `foreign_key_check` vea después**, y una hija sin acción lo hace fallar. Con
ellas apagadas la tabla se reconstruye sin tocar a las hijas, y `foreign_key_check` comprueba, antes
de confirmar, que la migración no ha dejado huérfanas.

En el SQLite del Durable Object eso tiene sus condiciones (`sqliteDelObjeto.ts::migrarBase`,
comprobadas en `test/sondaSqliteDo.test.ts`):

- `PRAGMA foreign_keys` **no hace nada, y no avisa, con una transacción abierta**. El DO abre una en
  cuanto se escribe algo y no la cierra hasta que lo escrito está confirmado: ni al acabar un
  `transactionSync` ni cediendo a las microtareas, sí tras `storage.sync()`. El runner da la orden,
  mira si ha surtido efecto y, si no, espera a esa confirmación y la repite; sin efecto, falla.
- **Es de la conexión**: lo que se deja apagado lo hereda todo lo que venga detrás en ese objeto.
  Por eso el runner comprueba que quedan encendidas también cuando no hay nada que migrar.
- **Mientras están apagadas no corre nada más en el objeto**: el motor migra dentro de
  `blockConcurrencyWhile` (`migrarEnExclusiva`), que tiene 30 s. Una migración que reconstruya una
  tabla grande tiene que caber ahí.

**La regla para escribir una migración**: una que reconstruya una tabla o borre filas que otras
apuntan cuenta con las FK apagadas; no las enciende ni las apaga por su cuenta (dentro de la
transacción de la migración el `PRAGMA` no haría nada), y no puede dejar huérfanas. Una vista que
lea la tabla reconstruida hay que quitarla antes y volver a crearla después: el `RENAME` falla si
alguna apunta a una tabla que en ese momento no existe.

### Si la migración falla en la nube

El DO migra la primera vez que toca su base tras un despliegue. Si no puede, cada petición de ese
negocio contesta 503 `tenant_db_migration_failed` (o el 500 `migration_altered` de una migración ya
aplicada que ha cambiado) hasta que se arregle; lo que la migración hubiera hecho se deshace. Para
una operación de la Main es un fallo pasajero: no se aparta ni gasta intentos
([sincronizacion.md](sincronizacion.md#subir-el-outbox)). El DO avisa una vez por instancia: a Sentry
(`tenant_db.migration`) y a Axiom (`migracion_fallida`).

## Cambiar el esquema

Los cambios que deban conservar las bases de trabajo se añaden en una migración **nueva**.
No se modifica el hash de una migración aplicada ni se resetean bases como parte de una corrección.
Una consolidación del esquema de desarrollo requiere decidir expresamente el reset de sus datos.

En los dos casos:

1. Registrar el fichero en `tenantMigrations.ts` y en `test/helpers/esquemaTenant.ts` (el script de CI
   sólo vigila el primero).
2. Regenerar la foto: `BLESS_SCHEMA_SNAPSHOT=1 cargo nextest run -p tpv-infra-sqlite schema_snapshot`.
3. **Redesplegar el worker antes** de que una Main escriba la columna nueva: lleva el esquema compilado
   dentro, y uno por detrás rechaza esa escritura (y la operación acaba apartada).
4. Una tabla de negocio nueva lleva su entrada en `apps/tpv-main/src/shared/lib/syncStatements.ts`: qué
   pantallas la enseñan ([frontend.md](frontend.md#datos-tanstack-query-y-zustand)). Sin ella, cada
   escritura en esa tabla hace releerlo todo a los demás equipos; lo vigila `test/syncStatements.test.ts`.

Cargo vigila la carpeta de migraciones mediante `tpv-infra-sqlite/build.rs`: al editar, añadir o
eliminar SQL se recompila lo embebido por `include_dir!`, sin tocar `migrations.rs`.

## La base central

La base central del worker (licencias, negocios, dispositivos…) no es este esquema: vive en el
SQLite de su objeto `BaseCentral` y tiene sus propias migraciones, en
`apps/cloud-worker-licensing/src/server/central/migraciones/`, registradas en orden en
`server/central/migraciones.ts` ([worker.md](worker.md#su-esquema-migraciones-en-código)). Las aplica
el propio objeto al arrancar, con el mismo runner que la base de cada negocio (`migrarBase`) y el mismo
control: `_migrations` con el nombre y el hash del texto entero, comentarios incluidos; una aplicada
que cambia deja la central sin atender (`central_migracion_alterada`). No se replica, y no sigue las
reglas de abajo.

Hoy son tres: `0001_inicial.sql`, `0002_avisos_enviando.sql` (la marca «enviando» de los avisos de
caducidad) y `0003_enlace_handy.sql`, el enlace para trabajar de cada Handy
(`devices.enlace_hasta_ms`) y las horas que lleva cada código de vinculación
(`pair_requests.horas_enlace`, [emparejamiento.md](emparejamiento.md#el-enlace-para-trabajar)).

Para cambiarla:

1. Una migración **nueva** en esa carpeta (`0004_….sql`), sin abrir ni cerrar transacciones: las abre
   el runner. Una aplicada no se toca, tampoco sus comentarios.
2. **Aditiva**: tablas, columnas que admiten `NULL` o llevan `DEFAULT`, índices. Nada de lo que el
   código de antes lee o escribe desaparece, se renombra ni cambia de sentido: durante un despliegue,
   un isolate con el código de antes puede hablar con el objeto ya migrado.
3. Registrarla en `migraciones.ts`, en orden (lo vigila `scripts/check-migration-registry.mjs`).
4. Regenerar la foto, `src/server/central/esquema.snapshot.sql`, con
   `pnpm --filter tpv-api exec vitest run test/centralEsquema.test.ts -u`, y revisar su diferencia con
   la de la migración.
5. **Desplegarla antes que el código que la usa**, en un despliegue aparte: un Worker nuevo puede
   hablar un rato con el objeto de antes, que todavía no la tiene. En ese despliegue, su hash se añade
   a `APLICADAS` en `test/centralEsquema.test.ts`, que vigila que no cambie ninguna de las que tiene la
   central de producción, ni en un comentario ([worker.md](worker.md#su-esquema-migraciones-en-código)).

## Reglas del esquema

- **Toda `TEXT PRIMARY KEY` lleva `NOT NULL`** y su UUID se genera antes del `INSERT`, sin `DEFAULT` ni
  trigger ([sincronizacion.md](sincronizacion.md#escritor-único-y-captura)).
- **Ninguna columna tiene un `DEFAULT` de hora**: quien inserta la informa. Lo vigila
  `db.rs::ninguna_columna_del_esquema_elige_su_hora`.
- **Cada columna de dinero lleva `CHECK (typeof(col) IN ('integer','null'))`**: guarda céntimos enteros
  ([../decisiones/0005-dinero-en-centimos.md](../decisiones/0005-dinero-en-centimos.md)). El `CHECK` mira
  el valor ya convertido por la afinidad (`750.0` y `'750'` entran como 750). Una columna `INTEGER` que
  no sea dinero tiene que declararse como tal en
  `migrations.rs::todas_las_columnas_de_dinero_llevan_su_check`.
- **Las cantidades y los tipos de IVA son `REAL`** (0,5 kg; un 7,5 %). `Cantidad × Precio_Unitario` da
  un flotante, así que antes de sumar se vuelve a entero: `SUM(CAST(ROUND(Cantidad * Precio_Unitario) AS
  INTEGER))`. Nunca `ROUND(x, 2)` sobre dinero.
- **Toda cantidad de stock se escribe redondeada a milésimas** (RI-26): `ROUND(… , 3)` en el SQL y
  `redondear_cantidad` / `redondearCantidad` al calcularla (`tpv_domain::cantidad`, `lib/cantidad.ts`,
  con su tabla `cantidad_casos.json`). Sin eso, un kilo vendido en diez raciones de 0,1 dejaba
  `1,39e-16` en el lote y el FEFO lo seguía eligiendo.
- **El canal de una comanda**: `Comandas.Canal` es `'MESA'` (con `ID_Mesa`) o `'BARRA'` (venta rápida,
  sin mesa), con un `CHECK` que impide mezclarlos. `idx_comandas_una_abierta_por_mesa` garantiza una
  comanda abierta por mesa; los tickets de barra no compiten porque los `NULL` son distintos en un índice
  único. Un canal nuevo sólo amplía el `CHECK`.
- **Lo que tiene historia se archiva, no se borra** (RI-54): un producto con ventas o consumos
  (`Productos.Archivado_En`), una mesa o zona con comandas o reservas (`Archivada_En`) y un
  trabajador con fichajes o algo firmado, también en lo de otro (`Usuarios.Archivado_En`, [permisos.md](permisos.md#eliminar-a-un-trabajador)). Lo archivado
  sale de la carta, del inventario, del plano, de la plantilla y de las reservas nuevas, y sigue en
  estadísticas, tickets y reconciliación. Sus `UNIQUE` de nombre sólo cuentan entre los activos (índices parciales,
  y los `ON CONFLICT` llevan su `WHERE`). Una lista nueva de catálogo filtra `Archivado_En IS NULL`.
  Una categoría de productos no se archiva: se borra, y sus productos archivados se quedan sin ella
  ([abajo](#borrar-una-categoría-de-productos-0004)).
- **Una firma, y el producto o el lote de lo vendido, van sin FK** (FK-FIRMAS,
  [abajo](#las-firmas-van-sin-fk-fk-firmas)): quien cobra, anula, cierra, ficha… puede no existir ya
  en el lado que recibe la fila, y la lectura que da su nombre va por `LEFT JOIN`.
- **Los valores de dominio cerrados son triggers, no `CHECK`** (RI-48): métodos de pago y estados de
  cocina, reservas, tareas y fichajes. Un `RAISE(ABORT)` corta también un `INSERT OR IGNORE`, que ante
  un `CHECK` se saltaría la fila en silencio. Cocina (líneas que no pasan por ella), fichajes y
  movimientos de caja admiten `NULL`. Las guardas de solape de `Asignacion_Turnos` (RI-85) van igual.
- **El día libre de un trabajador** es una asignación del turno LIBRE que siembra `0001` (id fijo,
  `ID_TURNO_LIBRE`) **sin horas**: los triggers de `Asignacion_Turnos` rechazan un LIBRE con horas
  (`horario_invalido`). Tapa el horario predeterminado de ese día y cuenta 0 horas
  ([frontend.md](frontend.md#el-dinero-en-pantalla)).
- **«Línea cobrada»** se lee por la vista `v_lineas_cobradas` (pagos activos), no por `Pago_Detalles`
  ([caja.md](caja.md#dar-de-baja-un-cobro)). **«Línea por cobrar»**, por `v_lineas_por_cobrar`: ni
  cobrada ni devuelta entera por la baja (`DEVOLUCION`) de su cobro. Las dos se consultan con
  `EXISTS (… WHERE ID_Detalle = X)` para que SQLite las aplane.
- **Lo devuelto de una línea** se lee por la vista `v_unidades_devueltas` (devoluciones vigentes), no
  por `Devolucion_Lineas`. Un pago negativo con `ID_Pago_Origen` es una devolución de parte de un cobro
  ([caja.md](caja.md#devolver-parte-de-un-cobro)).
- **`Registros_Facturacion` y `Serie_Facturacion` no se purgan nunca** ([verifactu.md](verifactu.md)).

`Roles_Permisos` es negocio replicable: las concesiones por rol viajan por el outbox.
El rol Encargado y sus concesiones iniciales nacen de `0001`, igual en Main y Worker (RI-70).

## Las firmas van sin FK (FK-FIRMAS)

Lo que un lado puede borrar de verdad mientras el otro escribe una fila que lo nombra va **sin
FK**. Son las firmas y el producto y el lote de lo que se vende:

| Tabla | Columnas sin FK |
|---|---|
| `Pagos` | `ID_Usuario_Cobrador`, `Anulado_Por`, `ID_Trabajador_Cobrador` |
| `Movimientos_Caja` | `ID_Usuario`, `ID_Trabajador` |
| `Comandas` | `ID_Trabajador`, `Abierta_Por` |
| `Detalle_Comanda` | `ID_Producto`, `Anadida_Por`, `ID_Usuario_Cocinero` |
| `Lote_Consumos` | `ID_Lote` |
| `Cierres_Caja` | `ID_Usuario`, `Reabierto_Por` |
| `Cierre_Rectificaciones` | `ID_Usuario` |
| `Aperturas_Cajon` | `ID_Usuario` |
| `Movimientos_Stock` | `ID_Usuario` |
| `Fichajes`, `Fichaje_Dia` | `ID_Usuario` |
| `Tarea_Asignaciones` | `Finalizada_Por` |

Cada lado borra de verdad a un usuario, un trabajador o un producto sólo si allí no tiene historia;
si la tiene, lo retira (`HISTORIA_DEL_TRABAJADOR` en `tpv-infra-sqlite/src/trabajadores.rs` y en
`trabajadores.commands.ts`; `SQL_QUITAR_PRODUCTO` en `inventario.rs` y su espejo del worker). En ese
lado ninguna fila se queda colgando. Pero el otro puede tener ya escrita una que lo nombra: la Main
que cobra o ficha sin red, o la nube que abre una comanda o añade una línea desde una Handy antes de
enterarse. Con la FK, esa fila (un cobro, un fichaje, una comanda abierta, y lo que cuelga de ellos)
no entraba nunca al replicar: la nube la rechazaba para siempre (`loteEnBruto` hace
`foreign_key_check` de la base entera) y la Main la dejaba en cuarentena. Sin la FK entra y se queda
con un **id sin nombre**.

Por eso toda lectura que tiene que sacar la fila aunque falte el nombre (la cocina, la cuenta, los
cierres, las anulaciones, los tickets) cruza estas columnas con `Usuarios`, `Trabajadores`,
`Productos` o `Lotes_Producto` (o con lo que cuelga de ellos, como la categoría del producto) por
`LEFT JOIN`: una línea cuyo producto ya no existe sigue saliendo en la cocina y en la cuenta, con
el nombre que guarda ella misma (`Nombre_Producto`). Se quedan con `JOIN` las que son «por
trabajador» (los cobros por camarero, en `stats.rs` y `stats.queries.ts`), donde una firma huérfana
no es de nadie de la plantilla y no se imputa, y las guardas de borrar un producto o una categoría
(`inventario.rs`, `inventario.commands.ts`), que no listan nada. Al fichar, lo que
antes hacía la FK (que nadie fiche a un usuario que no existe) lo hace una comprobación dentro de la
escritura del fichaje: `exigir_usuario_activo` en la Main (`login.rs`) y la guarda del lote
`guardaDelUsuario` en el worker (`login.commands.ts`).

Siguen con FK las demás: las que no tienen esa carrera (la ficha de un usuario,
`Trabajadores.ID_Usuario` e `Intentos_Login`; lo que se borra junto con su padre; lo que no se
borra nunca) y unas pocas que la tienen pero donde quitarla no salvaría nada (la mesa de una
comanda, la zona de una mesa, el turno de un trabajador). Lo vigilan
`migrations.rs::las_firmas_van_sin_fk_y_las_horas_del_enlace_con_su_check` y su copia en el worker
(`tenantMigrations.test.ts`): ninguna de estas columnas lleva FK, y una fila de cada tabla firmada
por quien ya no existe entra sin que `foreign_key_check` encuentre nada roto. Lo que falta para que
la carrera de las FK que siguen (`Comandas.ID_Mesa`, `Mesas.ID_Zona`…) converja sola está en
[FK-PADRES](../pendientes.md#fk-padres--las-reparaciones-no-llevan-los-padres-que-faltan).

## El andamiaje local (§16 de `0001`, y `0002`)

`_Sync_Outbox`, `_Sync_Applied_Ops`, `_Sync_State`, `_Sync_Failed`, `_Sync_Por_Contrastar` (las filas
que hay que traer de la nube porque su orden las dejó de otra forma aquí,
[sincronizacion.md](sincronizacion.md#el-orden-de-la-nube-manda-sync-29)), `_Jobs_State`,
`_Recovery_State`, `_Backfill_Historico`,
`_Verificacion_Nube` (cuándo se contrastó con la nube por última vez,
[jobs-e-interruptores.md](jobs-e-interruptores.md#cuándo-se-contrasta-con-la-nube-verif-02)) y
`_Negocio` (de qué negocio es la base) describen **este equipo**, se escriben por `raw()` y no se replican. Que se creen
también, vacías, en la base del tenant es deliberado: hay un único esquema, y el volcado de
recuperación descarta todo lo que empieza por `_`.

`_Facturas_Pdf` (`0006`) es otra de ellas: por cada factura completa (un alta de
`Registros_Facturacion` con destinatario), su PDF local (`Ruta`, relativa a AppData), de dónde salió
(`Origen`: `generado` o `bajado`), cuándo se generó y cuándo lo confirmó la nube (`Generado_Ms`,
`Subido_Ms`), los fallos al componerlo (`Intentos`, `Ultimo_Error`, `Proximo_Intento_Ms`) y si la
nube lo rechazó (`Apartado`). La escribe el job `facturas_pdf` ([tickets.md](tickets.md#el-pdf-de-una-factura-completa)).
Un PDF compuesto aquí borra `Subido_Ms` aunque la nube lo tuviera: al subirlo se sabe si la nube tenía
otro, que es el que se queda. Al restaurar una copia local se olvida lo local de cada fila y se
conserva `Subido_Ms` ([recuperacion.md](recuperacion.md#lo-que-vuelve-y-lo-que-no)).
Las facturas completas se buscan por `idx_regfact_completas`, un índice parcial de
`Registros_Facturacion` (`WHERE Tipo = 'ALTA' AND Destinatario_Json IS NOT NULL`) que la consulta pide
con `INDEXED BY`: sin estadísticas, SQLite prefiere `ux_regfact_idfactura`, que recorre todos los
registros. Por el mismo índice busca la ficha del cliente las facturas de su NIF. Lo vigilan
`facturas_pdf::tests::buscar_las_nuevas_no_recorre_los_tickets` y
`las_facturas_de_un_nif_no_recorren_los_tickets`.

Al revés, `Applied_Operations`, `Sync_Changes` y `Sync_Main_Checkpoints` sólo las usa la nube y existen
vacías en la Main. Un volcado o una comparación que recorra tablas se las salta. `Sync_Changes` lleva
un índice por `Op_Id` (`idx_sync_changes_op_id`): el `TenantHub` busca por él el cambio de una
operación que vuelve a llegar ya aplicada (un reintento, un lote de la Main reenviado) para
contestar con su `Seq`, y sin el índice cada búsqueda recorrería el log entero.

## El resumen diario de las estadísticas (§17 de `0001`)

Las estadísticas de productos y de mesas de una semana, un mes o un año leen los días ya cerrados de
`_Estad_Producto_Dia` (lo vendido de cada día por producto y nombre de línea) y `_Estad_Mesa_Dia` (lo
cobrado de cada día por mesa, con tres recuentos de comandas), y de los cobros sólo lo de hoy. Con un
año de un bar de mucho movimiento, recorrer los cobros tardaba segundos por lectura, y en la nube la
base de un negocio es un solo hilo ([worker.md](worker.md#la-base-del-negocio-dentro-de-su-tenanthub)).

- **Es una caché local, no un agregado replicado.** La regla de los agregados (`Total_Comanda` y
  compañía se re-derivan en el SQL de cada escritura, nunca se escriben como literal) es para lo que
  se replica. Esto no se replica, no viaja en un volcado ni en una copia que se restaura, y la Main y
  el `TenantHub` mantienen cada uno el suyo con las mismas sentencias
  (`packages/database/estadisticas/`, que leen `tpv-infra-sqlite/src/estadisticas_diarias.rs` y
  `domains/stats/resumenDiario.ts`). La Main lo escribe por `raw()`; el `TenantHub`, fuera del motor,
  como el resto de su estado propio ([worker.md](worker.md#la-base-del-negocio-dentro-de-su-tenanthub)),
  y sólo con sentencias que escriben en estas tablas (`anotarResumen`).
- **Los triggers sólo apuntan días.** Cada cambio en `Pagos`, `Pago_Detalles`, `Detalle_Comanda` o
  `Comandas` que mueve una cifra apunta en `_Estad_Dias_Sucios` el día de los cobros afectados, con
  un `INSERT OR IGNORE … SELECT DISTINCT … WHERE … NOT IN (SELECT Dia FROM _Estad_Dias_Sucios)`: días
  que no son NULL, una vez cada uno y sólo los que no están, así que no hay restricción que pueda
  violar aunque la sentencia que lo dispara lleve otra cláusula de conflicto (que manda sobre la del
  trigger). No calculan nada: corren dentro del cobro, y nada de lo que lo rodea puede impedirlo.
  Todos van detrás de la escritura salvo `estad_pagos_reemplazo` y `estad_pagos_reemplazo_clave`,
  que van delante del alta de un cobro y del cambio de su clave: un `INSERT OR REPLACE` o un `UPDATE
  OR REPLACE` (prohibidos en el programa, pero la base no los impide) borrarían la fila que ocupa esa
  clave sin disparar el de borrado, que con `recursive_triggers` apagado no salta en un reemplazo, y
  su día se quedaría limpio. Son
  iguales en la Main y en la nube, y también saltan al aplicar lo que llega de la otra parte, en una
  restauración y en el histórico de la fase 2. Lo vigila
  `estadisticas_diarias::tests::los_triggers_solo_apuntan_dias`.
- **Un día se rehace entero**: se borran sus filas y se insertan con las dos sentencias compartidas, y
  se le quita la marca, todo en una transacción. Quien lee una estadística rehace antes los días
  sucios de su rango (hoy no, que se lee de los cobros), y la sentencia que lee no se fía de eso: el
  día que siga sucio (un cobro que ha entrado entre rehacerlo y leer) lo lee de los cobros, con la
  misma sentencia compartida y en la misma instantánea, así que nunca mezcla un día viejo con lo
  nuevo. En la Main lo adelanta el job
  `resumen_estadisticas`, y la reconciliación diaria contrasta los siete últimos días y siete más al
  azar con lo que sale de los cobros ([jobs-e-interruptores.md](jobs-e-interruptores.md)). En la nube
  cada lectura contrasta un día al azar de su rango. Un día que no cuadra se rehace y se avisa: es un
  cambio sin su trigger.
- **Un día por línea, el de su último cobro activo**: los rangos acaban ahora, así que una línea (o
  una comanda) entra en uno si tiene un cobro dentro, que es lo mismo que su último cobro caiga
  dentro. Por eso cobrar otra parte de una línea, o anular un cobro, apunta también los días de los
  demás cobros de la línea y de la comanda. Un cobro fechado después de «ahora» (el de un reloj
  adelantado) saca a su línea o a su comanda del día que era su último, y lo de hoy la vuelve a
  contar si tiene otro cobro dentro del rango: la lectura de hoy mira las líneas y las comandas con
  un cobro desde el principio de hoy, también los posteriores a ahora, y cuenta las que tienen uno
  dentro del rango.
- **Las unidades van en milésimas enteras** (`_Estad_Producto_Dia.Milesimas`; las cantidades se
  guardan redondeadas a milésimas, RI-26), también lo de hoy y lo que se lee de los cobros: sumadas
  por días y después por rango dan lo mismo que de una vez. Sumando `REAL` no pasa: el mismo 1,5
  sale 1,4999999999999998 según cómo se agrupe, y redondea a una unidad menos.
- **Tras restaurar la base se vacía**: `bootstrap_restaurar` y la copia que se va a instalar
  (`prepare_restore`) borran el resumen y apuntan como sucios todos los días con cobros
  (`estadisticas_diarias::reiniciar`).

## Borrar una categoría de productos (`0004`)

Borrar una categoría se lleva sus productos, y a cada uno le pasa lo mismo que al quitarlo solo: se
archiva si tiene historia y se borra si no. Los archivados se quedan **sin categoría**
(`Productos.ID_Categoria` admite `NULL` desde `0004`, que reconstruye la tabla) y la categoría se borra,
así que su nombre queda libre. Lo impide sólo que alguno de sus productos esté en una comanda abierta.

- Un archivado sin categoría no sale en ninguna lista. Las estadísticas ya no contaban un producto
  archivado dentro de ninguna categoría, así que sus ventas siguen en los totales igual que antes. Su
  ficha se lee con la categoría vacía (`""`) en la Main y en el worker.
- Son las sentencias de `SQL_QUITAR_CATEGORIA` (`tpv-infra-sqlite/src/inventario.rs`), las mismas en el
  worker (`borrarCategoria`). Todas llevan la condición de la comanda abierta: se aplican todas o
  ninguna, también al volver a evaluarlas el otro lado. En el worker la decide además una guarda
  (`categoria_en_comanda_abierta`).
- Se hace en Inventario, dentro de la categoría, con el permiso `catalogo.borrar`.

## Los ingredientes (`0003`)

Qué lleva cada producto, para pedirlo «sin cebolla» o «con extra de queso». **Sin cantidades, sin stock
y sin precio**: nada de esto toca el cobro, el inventario ni el registro fiscal.

- `Categorias_Ingrediente` y `Ingredientes` son el catálogo, agrupado por categorías (Pan, Salsas…):
  el nombre de una categoría no se repite, y el de un ingrediente no se repite dentro de su categoría.
  Se gestionan en Inventario → Ingredientes, con el permiso `catalogo.editar`.
- `Producto_Ingredientes` dice qué lleva cada producto; se guarda con la ficha
  (`UpsertProductoInput.ids_ingredientes`). Sin la lista (`null`) no se tocan, para que un cliente que
  no los enseña no los borre al guardar. Un id que ya no existe no entra.
- `Detalle_Comanda.Cambios_Ingredientes` es lo que se pidió distinto en una línea: un array JSON de
  `{id, nombre, tipo}` con `tipo` `SIN` o `EXTRA`, o `NULL` si va como el producto. Guarda el nombre que
  tenía el ingrediente al pedirlo, como `Nombre_Producto`: renombrar o borrar un ingrediente no cambia lo
  ya pedido. La forma la fija `tpv_domain::ingredientes::cambios_de_linea` y el worker la escribe igual
  (`cambiosIngredientesSchema`), con su caso en `validacion_casos.json`. Como la nota, una línea cobrada
  no se cambia.
- Borrar una categoría se lleva sus ingredientes y los quita de los productos; borrar un ingrediente, lo
  mismo. Se hace con sentencias explícitas y en orden en los dos lados (`SQL_BORRAR_CATEGORIA`,
  `SQL_BORRAR_INGREDIENTE`), no con las cascadas de las FK, como `SQL_QUITAR_PRODUCTO`.
