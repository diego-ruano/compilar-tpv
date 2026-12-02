# Pendientes

Lo que está abierto y no depende de que alguien se acuerde. Cada punto dice qué falta, por qué
importa y qué se ha decidido. **Lo que se resuelve se borra de aquí**: la traza del arreglo queda en
el código (un comentario con su ID, `git grep -n "FABLE-B"`) y en el commit.

Severidad: 🔴 bloqueante · 🟠 alta · 🟡 media · 🔵 baja

| ID | Sev | Qué | Estado |
|---|---|---|---|
| [VF-VUELTA](#vf-vuelta--volver-a-poner-verifactu) | 🔴 | Volver a poner Veri\*factu antes de que sea obligatorio | Aplazado; vive en `con-verifactu` |
| [LEGAL-01](#legal-01--rgpd) | 🟠 | Papeleo RGPD de encargado del tratamiento | Sin empezar |
| [LEGAL-02](#legal-02--reglamento-de-ciberresiliencia) | 🟠 | Reglamento de Ciberresiliencia | Sin empezar |
| [ARCH-01](#arch-01--doble-implementación-mainworker) | 🟠 | Doble implementación Main/worker | Refactor gradual tras el lanzamiento |
| [COBRO-RUTAS](#cobro-rutas--las-rutas-de-cobro-del-worker-no-las-llama-nadie) | 🔵 | Las rutas de cobro del worker (`cobrar-detalles`, `cobrar-fraccionado`) ya no tienen cliente | Lo decide el responsable |
| [DB-14](#db-14--retención-y-archivado) | 🟡 | Sin retención ni archivado de datos de negocio | Decidido: archivo en R2, falta medir |
| [CENTRAL-RETENCION](#central-retencion--nada-purga-webhook_events-ni-admin_audit) | 🟡 | Nada purga `webhook_events` ni `admin_audit` de la base central | Sin decidir |
| [COPIAS-RETENCION](#copias-retencion--las-copias-de-un-negocio-que-ya-no-copia-no-se-borran-nunca) | 🟡 | Las copias de un negocio retirado o cuyo objeto se ha perdido no se borran nunca | Lo decide el responsable |
| [INFRA-01](#infra-01--entorno-de-staging) | 🟡 | No hay entorno de staging | Aplazado |
| [INFRA-02](#infra-02--instalador-sin-firmar) | 🟡 | El instalador no va firmado (Authenticode) | Aceptado a sabiendas |
| [SUBIDA-TECHO](#subida-techo--el-techo-total-de-la-subida-completa) | 🔵 | El techo de 60 millones de filas de la subida completa, sin medir con bares reales | Medir en producción |
| [VUELTA-DESHACER](#vuelta-deshacer--deshacer-la-vuelta-de-un-negocio-lo-dejaría-cerrado) | 🟡 | Deshacer la vuelta a un instante de un negocio lo dejaría cerrado | Sin comprobar: en local no existe |
| [CENTRAL-RESTAURAR](#central-restaurar--la-central-se-restaura-en-una-sola-llamada) | 🔵 | La central se restaura en una sola llamada, de 30 s como mucho | Avisa el cron; sin hacer |
| [CENTRAL-AUTH](#central-auth--tenantauth-lee-la-central-en-tres-viajes) | 🔵 | `tenantAuth` lee la base central en tres viajes, que podrían ser uno | Sin decidir; hacia los 1.000 negocios |
| [SOCKET-DISPERSION](#socket-dispersion--el-reintento-del-socket-casi-sin-dispersión) | 🔵 | Tras una caída o un despliegue, todos los equipos reconectan a la vez | Sin decidir; hacia los 1.000 negocios |
| [WIDGET-LOGO](#widget-logo--el-widget-de-reservas-no-enseña-el-logo) | 🔵 | El widget de reservas no enseña el logo del negocio | Sin hacer: pide una ruta pública nueva |
| [TRASLADO-CORREO](#traslado-correo--el-correo-del-traslado-se-repite-en-cada-reintento) | 🔵 | El correo «tu licencia ha cambiado de equipo» sale otra vez en cada reintento reconocido del traslado, sin tope | Lo decide el responsable |
| [FK-PADRES](#fk-padres--las-reparaciones-no-llevan-los-padres-que-faltan) | 🟡 | Una fila cuyo padre se borró en el otro lado no se cura al repararla, y el contraste borra arriba al usuario retirado que la Main ya borró | Sin decidir; sin hacer |
| [SEC-FICHA-AJENA](#sec-ficha-ajena--la-ficha-de-otro-por-su-usuario) | 🔵 | Cualquiera con sesión lee el `ID_Trabajador` de otro usuario (`GET /v1/trabajadores/by-usuario/:id`) | Sin decidir |
| [SEC-EDITAR-FICHA](#sec-editar-ficha--la-main-edita-el-usuario-que-dicen-los-argumentos) | 🔵 | Editar una ficha en la Main cambia el usuario que dicen los argumentos, no el de la ficha | Sin decidir |
| [IMG-PRIMERA](#img-primera--la-primera-subida-de-una-imagen-gana) | 🔵 | La primera subida de una imagen gana: quien conozca la clave antes puede ocuparla | Aceptado; sin decidir si se cierra |
| [SEC-AVISOS](#sec-avisos--lo-libre-de-un-aviso-que-crea-una-handy) | 🔵 | El cuerpo y el destinatario de los avisos que crea una Handy siguen libres | Sin decidir |
| [FABLE-E](#fable-e--sin-nonce-en-el-device-proof) | 🔵 | Sin nonce anti-repetición en el device-proof | Aplazado |
| [LOGIN-04](#login-04--el-hash-del-pin-se-puede-romper-offline) | 🔵 | El hash del PIN se puede romper offline | Aplazado |
| [LIC-02](#lic-02--sin-certificate-pinning) | 🔵 | Sin *certificate pinning* del host de la API | Aplazado |

---

## Veri\*factu

### VF-VUELTA · Volver a poner Veri\*factu

Esta rama no remite a la AEAT. Veri\*factu entero —remisión, certificado, QR en el papel, avisos,
anomalías, exportación, declaración responsable y modo prueba— está en `con-verifactu` (Windows 10
y 11) y `con-verifactu-windows-7`, tal como estaba el 25-10-2026. La retirada es un solo commit de
`main` (`git log --oneline --grep "sin Veri"`): volver a ponerlo empieza por revertirlo sobre la
rama de trabajo y resolver lo que haya cambiado desde entonces. Lo que se ha escrito después para
esta rama no lo devuelve la reversión: [tickets.md](arquitectura/tickets.md) y los comentarios del
papel (`impresion.rs`, `printing.rs`, `printerApis.ts`, `PrintTicketModal.tsx`) describen un ticket
sin el QR, y hay que volver a ponerlo en ellos.

Tampoco devuelve lo que se quitó de `main` después por no tener uso sin Veri\*factu, y que la
reversión vuelve a usar; hay que volver a ponerlo al traer la rama:

- La prop `solo` de `AvisoInterruptores`, con la que la pantalla Fiscal enseñaba sólo su
  interruptor (M-076).
- El destino `ver_fiscal` de las notificaciones (`features/notificaciones/acciones.ts`), al que
  llevan los avisos de envío a la AEAT (M-077).
- `Entorno::es_pruebas` y el campo `verifactu_entorno` de `BusinessSettingsPatch`, con su rama en
  `SqliteConfiguracionRepository::patch_business` y en el schema del worker
  (`configuracion.schemas.ts`) (M-082). Sin `es_pruebas` la reversión no compila; sin el campo
  compila, pero el cambio de entorno de `Fiscal.tsx` lo rechazan `deny_unknown_fields` y el
  `.strict()` del worker.
- El esquema de la remisión (M-086), que la retirada no tocó y la reversión no repone: las tablas
  `_Verifactu_Envios`, `_Verifactu_Anomalias` y `_Verifactu_Flujo` y las columnas
  `Rechazo_Previo`, `Sin_Registro_Previo` y `Subsana_ID_Registro` de `Registros_Facturacion`, tal
  como están en la `0001` de `con-verifactu`. Va en la `0001` o en una migración nueva según haya ya
  negocios, con lo que pide [esquema.md](arquitectura/esquema.md). Una base de `con-verifactu` no
  abre en esta rama ni al revés: las dos `0001` ya no son la misma.

Con él vuelve lo que estaba pendiente allí:

- **La identidad del productor**: `PRODUCTOR_NIF` está vacío y sin él no se remite. Falta saber si
  el productor será un autónomo o una sociedad, y confirmar `PRODUCTOR_NOMBRE_RAZON`,
  `PRODUCTOR_NOMBRE_SISTEMA` y `PRODUCTOR_ID_SISTEMA`.
- **El texto de la declaración responsable** (art. 13 RRSIF), que es un borrador.
- **Quitar el modo prueba**, que vuelve con la reversión. Su columna, `Business_Settings.Modo_Prueba`,
  ya no está en el esquema (M-086): el código que la lee falla hasta que se quite.
- **Qué se hace con lo emitido en esta rama.** Esos registros tienen su huella y su QR, pero no fila
  en `_Verifactu_Envios`: tras revertir, `resembrar_cola_de_envio` los encolaría todos para remitir.
  Hay que decidir entonces si se remiten.
- **`Registros_Facturacion.Sin_Registro_Previo`**: en `con-verifactu`, `verifactu.rs` la lee y la
  lleva al XML, pero ningún camino la rellena. Al volver a poner la columna, decidir cuándo vale
  `S` (la anulación de un registro que nunca llegó a la AEAT) o dejarla fuera.

La fecha la anunció Hacienda el 5 de octubre de 2026
([nota informativa](https://www.hacienda.gob.es/sgt/gabsehacienda/nota-informativa-verifactu.pdf)):
aplazar Veri\*factu hasta octubre de 2028 para que coincida con la factura electrónica obligatoria
de quien factura hasta 8 millones al año. **Todavía no está en el BOE.** Hasta que salga, lo vigente
es el Real Decreto-ley 15/2025: 1 de enero de 2027 para los contribuyentes del Impuesto sobre
Sociedades y 1 de julio de 2027 para el resto
([AEAT](https://sede.agenciatributaria.gob.es/Sede/iva/sistemas-informaticos-facturacion-verifactu/nota-informativa-ampliacion-plazo-adaptacion-facturacion.html)).
Si al acercarse el 1 de enero de 2027 no se ha publicado, la fecha que vale es esa.

---

## Legal

### LEGAL-01 · RGPD

El TPV guarda datos de clientes (nombre, teléfono, email, notas) y PII del personal, y los replica a
la nube: somos **encargado del tratamiento**. Falta el contrato de encargado, la política de
privacidad, el ejercicio de derechos (exportar y borrar un cliente) y la política de retención.

La reserva web ([plan](estudios/reservas-web.md)) recoge esos datos directamente del público: su
formulario necesita el texto informativo, con el negocio como responsable, antes del piloto.

El cifrado de la PII del personal no la pone fuera de nuestro alcance: el texto cifrado está en la
base del negocio en la nube y la DEK en el control-plane
([arquitectura/licencias.md](arquitectura/licencias.md)). Hay que declararlo así.

Marco de la política de retención (fuentes oficiales):

- Limitación del plazo de conservación: RGPD art. 5.1.e
  ([AEPD](https://www.aepd.es/derechos-y-deberes/cumple-tus-deberes/principios)).
- Derecho de supresión: RGPD art. 17; no procede si conservar es una obligación legal
  ([AEPD](https://www.aepd.es/derechos-y-deberes/conoce-tus-derechos/derecho-de-supresion-al-olvido)).
- Suprimir empieza por bloquear: LOPDGDD art. 32
  ([BOE-A-2018-16673](https://www.boe.es/buscar/act.php?id=BOE-A-2018-16673)).
- Plazos que obligan a conservar: documentación del negocio, **6 años** (Código de Comercio art. 30,
  [BOE-A-1885-6627](https://www.boe.es/buscar/act.php?id=BOE-A-1885-6627)); registros de jornada,
  **4 años** (Estatuto de los Trabajadores art. 34.9,
  [RDL 8/2019](https://www.boe.es/buscar/doc.php?id=BOE-A-2019-3481)); registros de facturación, no
  se purgan (DB-14).

### LEGAL-02 · Reglamento de Ciberresiliencia

El TPV es un *producto con elementos digitales* del Reglamento (UE) 2024/2847
([BOE](https://www.boe.es/buscar/doc.php?id=DOUE-L-2024-81720),
[Comisión](https://digital-strategy.ec.europa.eu/en/policies/cra-summary)).

- **Desde el 11 de septiembre de 2026:** notificar las vulnerabilidades explotadas activamente y los
  incidentes graves al CSIRT del país del establecimiento principal (y a ENISA) por la plataforma
  única: alerta temprana en 24 h, notificación en 72 h, informe final a los 14 días de la corrección
  o al mes de la notificación
  ([Comisión](https://digital-strategy.ec.europa.eu/en/policies/cra-reporting)).
- **Desde el 11 de diciembre de 2027:** el reglamento entero, incluida la información para el usuario
  del Anexo II.

Falta: saber a qué CSIRT le toca y cómo se notifica en 24 h, y leer el Anexo II en el texto oficial
antes de redactar esa información.

---

## Seguridad

### SEC-FICHA-AJENA · La ficha de otro por su usuario

`GET /v1/trabajadores/by-usuario/:id` lleva sólo `conSesion()`: cualquier persona con sesión en una
Handy sabe el `ID_Trabajador` de cualquier usuario, y el comando de la Main
(`trabajadores_get_trabajador_id_by_usuario`) no tiene gate. La pantalla sólo lo pide con el usuario
de la sesión (Trabajadores, el cuadrante de quien no gestiona horarios), y lo que devuelve es un
identificador, no la ficha. Qué decidir: dejarlo así o que conteste por la persona de la sesión, sin
id en el camino, como `GET /v1/trabajadores/permisos`.

### SEC-EDITAR-FICHA · La Main edita el usuario que dicen los argumentos

`update_trabajador` (`tpv-infra-sqlite/src/trabajadores.rs`) actualiza `Usuarios` con el
`id_usuario` que trae `TrabajadorUpdateInput`, no con el de la ficha que se edita: una petición que
cruce la ficha de uno con el usuario de otro cambia el rol, el estado o el PIN del segundo. En la
nube no pasa: `PUT /v1/trabajadores/:id` saca el usuario de la ficha del camino dentro de cada
sentencia. En la Main es local y con el gate de administrador. Qué decidir: sacarlo también de la
ficha en la Main (y quitar `id_usuario` del DTO) o dejarlo.

### SEC-AVISOS · Lo libre de un aviso que crea una Handy

`AVISOS_DE_LA_HANDY` (`notificaciones.permisos.ts`) fija de cada aviso que puede crear una Handy
su tipo, su permiso, su clave y lo que la Main pone fijo ([permisos.md](arquitectura/permisos.md#capacidades-por-rol-ri-70)).
Lo que lleva el dato de la acción queda libre: el cuerpo de `reserva_nueva` y de los avisos de
tareas, los valores del payload de una reserva y la persona a la que va un aviso de tarea. Con el
permiso de esa acción y un cliente modificado, se puede mandar un aviso de tarea con otro texto a
cualquier usuario, o uno de reserva con un cuerpo inventado. Qué decidir: si basta, o si la nube
compone ella esos avisos desde la escritura que los provoca (y la Handy deja de mandarlos).

### IMG-PRIMERA · La primera subida de una imagen gana

Subir una imagen (`PUT /v1/images/*`) no pide persona, sólo el enlace de la Handy, así que no pisa
una clave que ya existe: con otros bytes contesta 409 `imagen_ya_subida`
([worker.md](arquitectura/worker.md#imágenes)). Queda una carrera: un aparato con el
enlace vigente que conozca la clave antes de que suba la imagen de verdad (la fila con su
`Ruta_Imagen` puede replicarse antes que la imagen) la ocupa con la suya. La de verdad recibe
entonces el 409, la cola la aparta y avisa (`image_upload_rejected`), y se arregla volviendo a
elegir la imagen en su ficha, que estrena otra clave. Reemplazar una imagen exige siempre otra
clave: la app ya lo hace. Sin probar en producción que R2 respete `If-None-Match: *` en el PUT (lo
cumple en local, y la consulta previa deja la sobrescritura sólo en una carrera). Qué decidir: si se
acepta, o si la subida pide persona y el permiso de la carpeta, como borrar, a costa de que la cola
no pueda subir tras el logout.

### FABLE-E · Sin nonce en el device-proof

La firma del dispositivo cubre método, ruta, token y cuerpo, pero no lleva nonce: dentro de la
ventana de ±2 minutos (`MAX_SKEW_MS` en `server/middleware/auth.ts`) una petición firmada se podría
reproducir tal cual. Aplazado: hay que haber capturado el tráfico (va por TLS) y las escrituras son
idempotentes por `Op_Id`. Cuando se retome hace falta un almacén de nonces compartido entre isolates
(KV es eventualmente consistente; un Durable Object o una tabla con TTL sí sirven) y un despliegue en
tres pasos: worker tolerante, clientes nuevos, worker estricto.

La firma de `/v1/license/activate` es ese mismo device-proof y comparte la ventana. Una activación
ya aceptada que se repite tal cual dentro de ella **vuelve a ejecutarse**, no sólo a contestar
(`test/activarConFirma.test.ts`):

- La primera activación, o la del mismo equipo: vuelve a dar de alta el dispositivo (le quita una
  revocación posterior), repone los datos del negocio que llevaba la petición (el nombre), pasa otra
  vez por el aprovisionamiento de su base y entrega de nuevo la DEK y un token. No abre otro negocio
  ni mueve la caducidad.
- El cambio de equipo: el código ya está consumido y la licencia ya es de ese equipo, así que entra
  como el caso anterior, sin anotar otro traslado.
- El canje: no se repite. La clave ya está canjeada y contesta `license_already_used`, sin DEK ni
  token, con `soloSumar` o sin él y aunque la licencia que recibió el tiempo se haya anulado o
  trasladado después: una clave canjeada no vuelve a sumar ni estrena un negocio (AUD-07).

Lo que queda, entonces, es de la primera activación y del cambio de equipo: quien haya capturado
una de esas peticiones entera puede, durante dos minutos, deshacer la baja de ese equipo, reponer
el nombre del negocio y recibir otra vez su DEK y un token.

### LOGIN-04 · El hash del PIN se puede romper offline

PBKDF2-HMAC-SHA256, 100.000 iteraciones, sal de 16 bytes por usuario (`tpv-domain/src/login.rs`,
`PBKDF2_ITERS`). `Usuarios.Password_Hash` se replica a la nube porque el worker verifica el PIN de la
Handy. Con un PIN de 4 cifras (10⁴ candidatos), probarlos todos contra un hash cuesta décimas de
segundo en una GPU de consumo.

Para eso hay que leer el hash. Está en `data.db` de la Main y en la base del negocio en la nube, que
sólo se vuelca a la Main (`/v1/sync/*`, `soloLaMain`). A una Handy no le llega por ninguna ruta ni
por el socket, que sólo lleva avisos de qué ha cambiado
([sincronizacion.md](arquitectura/sincronizacion.md#servicio-de-avisos-de-la-handy)). La sesión
personal guarda una huella del hash (sha256 de `Sin_PIN:Password_Hash`), que sin el hash, y con él la
sal, no sirve para probar PIN.

- 100.000 es el techo de `crypto.subtle` en Cloudflare Workers, no del plan: subirlo no se puede, y a
  600.000 tampoco cambiaría nada con ese espacio de claves.
- Lo que movería la aguja, por coste: **PIN más largo** para administradores (el dominio exige
  `len >= 4`); un **pepper** fuera de la base (secreto del worker más almacén de secretos de la Main;
  perderlo deja a todos fuera); un KDF más fuerte, que aporta menos que los dos anteriores.
- Dejar de replicar `Password_Hash` está descartado: la Handy lo necesita.
- El ataque online ya lo corta el bloqueo escalado (LOGIN-01), y el rehash al iniciar sesión
  (`tpv-infra-sqlite/src/login.rs`) migraría los hashes solos si cambia el esquema.

Aplazado: exige primero leer `data.db` de la Main o la base del negocio en la nube.

### LIC-02 · Sin certificate pinning

`http_client()` (`tpv-infra-licensing/src/lib.rs`) no fija el certificado del host. No habilita ningún
bypass: el estado de licencia va firmado con ed25519 y la clave pública está fijada en el binario
(`LICENSE_SIGNING_PUBLIC_KEYS_B64`), y el emparejamiento firma con la clave del dispositivo. Queda como
extra opcional, a revisar al fijar el modelo de precios.

---

## Infraestructura y operación

### INFRA-01 · Entorno de staging

Hay un worker (`tpv-api`), una base de control y un juego de secretos, y los binarios apuntan a ellos
por constante. No hay dónde probar un cambio del worker, del esquema de la nube o de licencias antes
de que lo vea un cliente. Aplazado a cuando el SaaS esté asentado: es duplicar la infraestructura.
Por orden de dependencia:

1. Un `env.staging` en `wrangler.json` con su `name` y sus `vars` (`ENVIRONMENT: "staging"`,
   `EMAIL_*`). Sus Durable Objects (`TenantHub`, `AgendaWeb` y `BaseCentral`) serían otros espacios
   de nombres.
2. Todos los secretos repetidos con `--env staging`.
3. **Su propia base central**: en otro worker, `BaseCentral` es otro objeto, que nace sin aprovisionar
   y se aprovisiona con `pnpm central:aprovisionar -- --si` apuntando `TPV_API_BASE` a staging.
   Compartir la de producción sería escribir sobre datos de clientes. Las bases de los negocios van
   con su `TenantHub`, que ya es otro.
4. Otros buckets de R2: el de las imágenes y los de las copias. La URL de las imágenes de la Handy sale de `CLOUD_API_BASE` (`handy_url_imagenes`, punto 6), y el `img-src` de la CSP la repite.
5. Stripe en modo test, con su webhook y sus Prices.
6. Cliente compilable contra staging: `CLOUD_API_BASE` (`tpv-infra-licensing/src/lib.rs`) y
   `LICENSE_SIGNING_PUBLIC_KEYS_B64` están fijados en el código; hay que hacerlos configurables al
   compilar (como `TPV_SENTRY_DSN`). El WebSocket nativo deriva su URL de `CLOUD_API_BASE`.
7. Etiqueta de entorno: `tpv_telemetry::Environment` sólo tiene `Dev` y `Prod`, y el entorno de Sentry
   lo decide `lib.rs::entorno_de_sentry` (`e2e` / `dev` / `prod`).
8. Correo contenido: staging no puede mandar pedidos a proveedores reales.
9. Un workflow que despliegue staging.

El canal de actualizaciones ya existe: el TPV de staging se marca como bar piloto y recibe las versiones
de `beta` antes que nadie ([publicar-version.md](guias/publicar-version.md#bares-piloto-y-promoción-ri-30)).

Los puntos 1–4 ya bastan para probar el backend con `curl` o el CLI de licencias; el 6 es lo que hace
falta para probar la aplicación.

### INFRA-02 · Instalador sin firmar

`tauri.conf.json` empaqueta NSIS sin Authenticode. La firma ed25519 del updater protege las
actualizaciones, no la primera instalación. **Aceptado** mientras no haya ingresos: SmartScreen avisa
pero deja instalar («Más información → Ejecutar de todas formas»). Azure Trusted Signing evita el token
hardware de un certificado EV.

### SUBIDA-TECHO · El techo total de la subida completa

La subida completa de la Main a una nube devuelta (DO-SUBIDA,
[worker.md](arquitectura/worker.md)) tiene un techo total de filas escritas, índices y triggers
incluidos: el menor entre 60 millones y diez veces lo que la Main declaró en su plan
(`LIMITES_DE_SUBIDA.filasTotales` en `tenantHub.subida.ts`). Al pasarlo, la petición queda `agotada`
y la reabre la administración con `pnpm negocio:subida -- --reabrir`, que sigue por donde iba
([restaurar-un-negocio.md](guias/restaurar-un-negocio.md)).

El 60 es una estimación: un bar de mil comandas diarias escribe unos 70-80 millones de filas en dos
años, así que uno con mucho movimiento, años de histórico y una base vacía llegaría al techo. Subirlo
es también subir lo que puede escribir un cliente que abuse. Falta medir cuánto escribe un bar real
al año (las filas de su base y las escritas por la subida) y ajustarlo con ese dato.

### VUELTA-DESHACER · Deshacer la vuelta de un negocio lo dejaría cerrado

Al volver a un instante (DO-03, `tenantHub.instante.ts`), el `TenantHub` deja su marca de vuelta en
curso hasta reiniciarse. Según la documentación de Cloudflare, el marcador de deshacer que devuelve
`onNextSessionRestoreBookmark` es el estado del objeto «justo antes de la recuperación», así que lleva
la marca dentro (`durableObjects/instantes.ts`). Al deshacer, el objeto arrancaría con la marca:
`trasVolver` contestaría `vuelta_sin_aplicar`, y `getTenantDb`, `tenant_db_restaurando`, para siempre.
La base central lo resuelve quitando al arrancar la marca que quede (`baseCentral.ts`, `ponerAlDia`);
en el negocio no vale tal cual, porque `trasVolver` usa la marca para saber que tiene que abrir el log
por encima. Y desde VUELTA-REPETIR la marca lleva el `deshacer` de la vuelta (`vueltaPreparada`), que
es lo que decide si una vuelta sigue preparada: tras deshacer, la marca que trae el objeto dice que la
primera vuelta sigue sin aplicar, y aplicarla con ese `deshacer` (`--reiniciar`,
`reiniciarParaAplicar`) sólo reiniciaría el objeto, que seguiría cerrado. El arreglo tiene que
distinguir esa marca de una vuelta preparada de verdad.

En local no se puede comprobar (no hay vuelta a un instante). Toca en el simulacro de vuelta en
producción: volver, deshacer y ver si el negocio atiende.

### CENTRAL-RESTAURAR · La central se restaura en una sola llamada

Restaurar la central desde una copia (`baseCentral.restaurar.ts`) va entero dentro de un
`blockConcurrencyWhile`, que reinicia el objeto pasados 30 s; la marca de restauración lo deja
entonces sin atender, y cada intento volvería a cortarse. Medido en local, 150.000 filas de las más
caras tardan como mucho la mitad, y el cron avisa a Sentry cuando la copia del día pasa de ahí
(`FILAS_QUE_SE_RESTAURAN_DE_UNA_VEZ`). Antes de llegar hay que partir la carga en varias llamadas,
cada una en su `blockConcurrencyWhile`, con la marca puesta entre ellas. Qué hacer mientras tanto:
[restaurar-la-central.md](guias/restaurar-la-central.md#si-no-cabe-en-30-s-central-restaurar).

### CENTRAL-AUTH · `tenantAuth` lee la central en tres viajes

`tenantAuth` (`middleware/tenant.ts`) lee de la base central el dispositivo con su clave pública
(`server/middleware/auth.ts`) y el veto de la licencia (`lib/licenciaEnUso.ts`: la licencia y el rol
del equipo). Cada cosa tiene su caché de un minuto por isolate, pero con las dos frías son tres viajes
seguidos al objeto `BaseCentral` en la misma petición, y la central atiende de una en una lo de todos
los negocios ([worker.md](arquitectura/worker.md#un-solo-hilo)). Las lecturas no dependen unas de
otras, así que podrían ir en un solo viaje. Hoy no aprieta: el estudio que llevó a
[0009](decisiones/0009-la-base-central-en-su-durable-object.md) lo situaba hacia los 1.000
negocios. Antes de decidir, medirlo con el generador de carga
([pruebas-de-carga.md](guias/pruebas-de-carga.md)).

### SOCKET-DISPERSION · El reintento del socket, casi sin dispersión

Cuando se corta el socket, la Main (`src-tauri/src/replicacion.rs`) y la Handy
(`src-tauri/src/socket_handy.rs`) vuelven a intentarlo a los 3 s, doblando la espera hasta 30 s, con
menos de un segundo al azar. Un despliegue reinicia los objetos y corta los sockets de todos a la vez,
y una caída de la nube también: al volver, todos los equipos de todos los negocios reconectan casi al
mismo tiempo, y cada reconexión pide su ticket y lo canjea en la base central (dos lotes y varias
lecturas), justo cuando la central arranca. Con muchos negocios eso pasa de lo que atiende un solo
objeto, y se vería como 503 `hub_overloaded` y más reintentos. Opciones, sin decidir: más dispersión en el primer reintento,
respetar el `Retry-After` del 503, o sacar el ticket del socket de la central (firmado, o en el
`TenantHub`). Es un cambio en Rust, y como CENTRAL-AUTH no aprieta hasta los 1.000 negocios o así.

### WIDGET-LOGO · El widget de reservas no enseña el logo

`GET /v1/publico/reservas/:clave/negocio` no manda el logo (M-072), y el widget pinta sólo el nombre.
`Logo_DataUrl` es la ruta de una imagen del bucket, y la única ruta pública que sirve imágenes,
`GET /v1/images/:tenant/…`, lleva el id del negocio en el camino: ponerla en la respuesta publicaría
ese id, que no se revoca, cuando lo público de la reserva web es la clave, que sí. Haría falta una
ruta por la clave (`GET /v1/publico/reservas/:clave/logo`, detrás de `puertaPublica`) que lea
`Logo_DataUrl` en el `TenantHub` y sirva la imagen de R2 con las cabeceras del GET de imágenes, el
campo `logo` de vuelta en `Negocio` del SDK (un booleano o esa URL) y el `<img>` en `App.tsx`. La
CSP del widget (`img-src 'self'`) ya lo admite: la ruta es del mismo origen.

### TRASLADO-CORREO · El correo del traslado se repite en cada reintento

Un reintento reconocido del traslado de licencia (TRASLADO-REINTENTO: el mismo equipo, con su firma
y el código que ya gastó, menos de un día después; `trasladoQueSeRepite`) vuelve a mandar al titular
el correo «tu licencia ha cambiado de equipo» (`licensing.routes.ts`, `sendDeviceChangedNoticeEmail`),
cada vez y sin tope durante ese día. Sólo lo puede repetir el equipo legítimo, una activación cada vez
(el cerrojo `ACTIVACIONES` de la Main, `use_cases/licensing.rs`), y [licencias.md](arquitectura/licencias.md#3-cambio-de-equipo-la-licencia-ya-está-en-otro) ya dice que
puede llegar dos veces. Acotarlo a una vez por traslado pide saber si el traslado original llegó a
mandarlo: sin una marca, «el 200 se perdió» (el correo ya salió) no se distingue de «la central no
contestó y tampoco la lectura de la traza» (el reintento es el único que lo manda), y quitar el correo
del reintento perdería el aviso en el segundo caso. La marca sería una columna en
`license_device_swaps` (una migración nueva de la central). Lo decide el responsable: dejarlo así o
poner la marca.

---

## Datos

### FK-PADRES · Las reparaciones no llevan los padres que faltan

Las firmas y el producto y el lote de lo vendido van sin FK
([esquema.md](arquitectura/esquema.md#las-firmas-van-sin-fk-fk-firmas)), pero el resto de FK sigue, y
la misma carrera de borrado puede romper una de ellas: un lado borra de verdad lo que allí no tiene
historia (una mesa, una zona, un trabajador) mientras el otro escribe una fila que cuelga de ello.
Por ejemplo, la Main borra una mesa sin comandas mientras una Handy abre una comanda en ella: la
nube, al recibir el borrado, ya la ve con una comanda y la conserva (`sql_quitar_mesas` decide en
cada lado); la Main no la tiene, y la comanda que baja choca con `Comandas.ID_Mesa`. Lo mismo con `Mesas.ID_Zona` o `Asignacion_Turnos.ID_Trabajador`.
Hay dos huecos:

- **Lo que repara no lleva los padres.** La reparación inmediata de un cambio que la nube rechaza
  (`reparacion_de` en `crates/tpv-infra-sqlite/src/sync.rs`, con `sync_reparacion.rs`) sube por
  estado las filas que tocó el cambio y, si cuelgan de una comanda, la comanda entera, pero no los
  padres de fuera de ella (la mesa, la zona, el trabajador). La salida de una cuarentena de la bajada
  (`cuarentenas_bajada.rs`, SYNC-36) trae de la nube sólo las filas que tocó el cambio, no sus
  padres. Así, la fila que chocaba con una FK que sigue vuelve a chocar: se cura en la pasada del
  contraste, si ésta llega a poner al padre en los dos lados, o no se cura nunca, y mientras tanto
  la cuarentena es la barrera del contraste. Habría que hacer que la reparación suba antes los
  padres que la Main tiene de cada FK de las filas que repara (los ordena ya `sentencias_padres_primero`)
  y que la salida de cuarentena traiga de la nube, por estado y en la misma transacción, los padres
  que aquí faltan.
- **El contraste borra arriba al retirado.** Con la Main de autoridad, una fila que sólo está arriba
  sobra y se borra allí (`borrado_si_la_nube_no_ha_cambiado` en `contraste.rs`). Un usuario o un
  trabajador que la Main borró (allí no tenía historia) y la nube retiró (allí la tenía: un fichaje,
  una firma que escribió una Handy) es una de esas filas: el contraste lo borra arriba, y sus
  fichajes y firmas se quedan en los dos lados con un id sin nombre. Habría que hacer que el
  contraste, en `Usuarios` y `Trabajadores`, baje a la Main la fila retirada (`Archivado_En`) que
  sobra arriba en vez de borrarla.

### DB-14 · Retención y archivado

Nada purga `Comandas`, `Detalle_Comanda`, `Pagos`, `Movimientos_Stock` ni `Notificaciones` (las
notificaciones se borran de una en una). `purga_sync` limpia el andamiaje de replicación. Las siete
copias diarias son completas y engordan con todo. Lo de la base central, en
[CENTRAL-RETENCION](#central-retencion--nada-purga-webhook_events-ni-admin_audit).

Reglas fijadas:

- `Registros_Facturacion` y `Serie_Facturacion` **no se purgan nunca** (art. 7 RRSIF; borrar una serie
  devolvería su contador a 1).
- Una comanda no se archiva sin comprobar que ningún registro de facturación la necesita para
  reimprimir el papel (`Registros_Facturacion.ID_Pago` es `ON DELETE SET NULL`). El importe y el
  desglose ya viven dentro del registro.

Decidido, a falta de medir cuánto genera un bar al año:

- Lo que no vale nada se purga sin archivar: notificaciones cerradas y estado de cocina antiguo.
- Lo antiguo que hay que conservar va a R2, en un bucket **privado** propio: un SQLite comprimido por
  negocio y ejercicio, legible sin nuestro código. En la base quedan los resúmenes de estadísticas.
- KV no sirve (valores pequeños, no consultable) y D1 no aporta (es otra base SQL con su propio tope).
- Coste: R2 a 0,015 $/GB-mes (0,01 $ en acceso poco frecuente), salida gratis
  ([tarifa](https://developers.cloudflare.com/r2/pricing/)).
- Lo legal manda (LEGAL-01): plazos mínimos, bloqueo y supresión de lo personal, borrar el fichero del
  ejercicio al vencer.

⚠️ El ID `DB-14` también aparece en el código para otra cosa: la reconciliación de valores derivados
(`use_cases/reconciliacion.rs`, `jobs/registro.rs::reconciliacion`).

### CENTRAL-RETENCION · Nada purga `webhook_events` ni `admin_audit`

La purga diaria de la base central (`server/purga.ts`) borra lo que crece desde fuera y ya no sirve
(los fallos, códigos y retos de emparejamiento, los eventos de los códigos de cambio de equipo) y las
trazas de correo a los 90 días. Dos tablas crecen sin que nada las borre, y van enteras en cada copia
diaria:

- `webhook_events`: cada evento de Stripe con su cuerpo entero (`payload_json`), que lleva el nombre,
  el correo, el teléfono y la dirección de quien compra. Hace falta para no aplicar dos veces un
  evento y para investigar un cobro: la consulta de AUD-45 la cruza con la auditoría
  ([licencias.md](arquitectura/licencias.md#reparar-lo-que-revocó-una-consulta-del-banco)).
- `admin_audit`: la auditoría de la administración y de los cobros, con hasta dónde se abrió el log de
  cada negocio devuelto (`negocio_log_reservado`), que la siguiente devolución de ese negocio usa para
  no repetir números ([worker.md](arquitectura/worker.md#las-copias-de-la-base-de-cada-negocio-do-03)).

Falta decidir cuánto se guarda cada una y qué parte (quizá sólo caduca el cuerpo de los eventos), con
el marco de [LEGAL-01](#legal-01--rgpd), y sin perder lo que usan la consulta de AUD-45 y
`negocio_log_reservado`.

### COPIAS-RETENCION · Las copias de un negocio que ya no copia no se borran nunca

Las copias diarias de cada negocio (`tpv-copias-negocios`) sólo se podan al subir una nueva
(`tenantHub.copia.ts::subirCopia` → `podarCopias`), y eso lo hace la alarma del propio objeto. Un
negocio que ya no hace copias deja las suyas para siempre, con los datos personales de sus clientes y
de su personal:

- **Retirado** (`/v1/admin/pruebas/retirar`, `/v1/admin/negocios-huerfanos`): la retirada vacía su
  `TenantHub` y con él su alarma, pero no toca el bucket de las copias, y nada en el código las borra.
- **Con el objeto perdido**: aquí quedarse es lo que se quiere, porque son las copias con las que se
  restaura ([worker.md](arquitectura/worker.md#las-copias-de-la-base-de-cada-negocio-do-03)).

El bucket no tiene ninguna regla de ciclo de vida por antigüedad (sólo la que aborta las subidas por
partes sin terminar a los 7 días), y una sin más borraría también las del objeto perdido. Lo decide
el responsable: que la retirada borre las copias (`podarCopias` con cero, en `tenantHub.copia.ts`),
una regla por antigüedad larga en Cloudflare, que habría que crear (de un plazo que no alcance a las
de un negocio vivo pero sí, pasado ese plazo, a las de un objeto perdido), o las dos, con el marco de
[LEGAL-01](#legal-01--rgpd).

---

## Arquitectura

### ARCH-01 · Doble implementación Main/worker

Cada escritura existe en Rust (`tpv-infra-sqlite`, para la Main) y en TypeScript
(`domains/*/*.commands.ts`, para la Handy), con dos sistemas de tipos (Specta y zod) y dos
validaciones. Tienen que producir lo mismo para que la replicación converja. La red que hay: los dos
arneses de contrato ([tests/contract/README.md](../tests/contract/README.md)) y
`scripts/check-contract-coverage.mjs`, que lista en CI lo que se quede sin caso.

Opciones, de menos a más ambiciosas:

1. Tests de contrato. **Hecho**, en escritura y lectura.
2. El texto SQL en una fuente compartida (ficheros `.sql` o JSON con *placeholders*, leídos con
   `include_str!` e `import`). Elimina la divergencia más frecuente; la orquestación seguiría doble.
3. Un solo cerebro en WASM: los *command builders* compilados a WebAssembly e importados en el worker.
   Es un refactor sólo del worker, desplegable con clientes en producción y con el arnés como red.
4. La Handy delega siempre en una Main viva: decisión de producto, cambia su historia offline.
5. Codegen desde una especificación: el generador pasa a ser su propia carga.

Decisión: refactor gradual después del lanzamiento, por (2) y luego (3) si la duplicación sigue
doliendo.

### COBRO-RUTAS · Las rutas de cobro del worker no las llama nadie

`POST /v1/mesas/cobrar-detalles` y `POST /v1/venta-rapida/cobrar-fraccionado` siguen en el worker
detrás de `soloLaMainCobra`, pero no tienen cliente: la Main cobra en su SQLite y la Handy contesta
`cobro_solo_en_main` sin salir a la red (M-083, `tpv-infra-http`). Con ellas viven sus comandos
(`cobrarDetalles`, `cobrarFraccionado`), sus planes, sus schemas con su drift-guard, los casos de
`tests/contract/casos/mesas/cobrar_detalles_*` y `venta_rapida/cobro_fraccionado_*` del arnés del
worker, las dos rutas en `cobroSoloMain` y `vetoAntesDelCuerpo`, y la de mesa en `rolEnLaIdentidad`. Quitarlas deja
el cobro sin su segunda implementación (ARCH-01) y esos tests sin objeto; mantenerlas es código que
sólo ejercitan los tests. Lo decide el responsable.
