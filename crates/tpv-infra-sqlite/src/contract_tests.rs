//! # Tests de contrato Main (Rust) ↔ worker (TS) — ARCH-01
//!
//! La lógica de convertir un comando de negocio en sentencias SQL vive **dos veces** (Rust en la
//! Main, TypeScript en el worker) y tiene que comportarse **igual** para que la replicación converja.
//! Se igualan a mano y ya han divergido (MESA-04/MESA-07). Este harness pincha esa igualdad.
//!
//! **Qué se compara: el EFECTO, no el texto SQL.** Los dos lados escribieron su SQL por separado, así
//! que el texto difiere aunque el resultado sea idéntico; comparar el texto daría falsos positivos.
//! Lo que importa para la convergencia es que, partiendo del **mismo estado sembrado**, aplicar el
//! comando deje **las mismas filas**. Así que el "golden" es el estado resultante (las filas de las
//! tablas que toca el comando), y cada lado corre su propia implementación y compara contra él.
//!
//! **Contrato compartido** (mismo en los dos lados, documentado en `tests/contract/README.md`):
//! - Un **caso** (`tests/contract/casos/<nombre>.json`) trae: `seed` (SQL de siembra), `entrada` (el
//!   input del comando) y `snapshot` (un SELECT por tabla a inspeccionar). Los SELECT **omiten a
//!   propósito** las columnas no deterministas (UUIDs generados, `Fecha_Hora`): lo que queda es el
//!   efecto determinista (importes, stock por lote, consumos, qué detalles se cobraron).
//! - El **golden** (`tests/contract/golden/<nombre>.json`) es `{ tabla: [filas] }`.
//! - La comparación es por **multiconjunto** de filas (sin orden) con igualdad estructural (números
//!   como números, con tolerancia). El golden lo **bendice Rust** (lado canónico: escritor único);
//!   el worker se conforma. Regenerar: `BLESS_CONTRACT=1 cargo nextest run -p tpv-infra-sqlite contract_tests`.
//!
//! **Los tests se llaman `dominio__caso`**, con doble guion bajo, para separar de un vistazo el
//! dominio del supuesto — y ese nombre es ademas la clave del JSON en `tests/contract/casos/`. Como
//! `non_snake_case` considera que dos guiones bajos seguidos no son snake case, se silencia abajo:
//! es la convencion del harness, no un descuido, y renombrarlos rompe esa correspondencia.
#![allow(non_snake_case)]

use tpv_domain::dinero::Dinero;
use std::path::PathBuf;
use std::sync::Arc;

use crate::ejecutor::Value;
use serde_json::{Map, Value as Json};

use tpv_application::ports::clientes::ClientesRepository;
use tpv_application::ports::configuracion::ConfiguracionRepository;
use tpv_application::ports::cuentas::CuentasRepository;
use tpv_application::ports::inventario::InventarioRepository;
use tpv_application::ports::mesas::MesasRepository;
use tpv_application::ports::notificaciones::{NotificacionesRepository, Notifier};
use tpv_application::ports::pedidos_proveedor::PedidoProveedorRepository;
use tpv_application::ports::proveedores::ProveedoresRepository;
use tpv_application::ports::reservas::ReservasRepository;
use tpv_application::ports::tareas::TareasRepository;
use tpv_application::ports::trabajadores::TrabajadoresRepository;
use tpv_application::ports::venta_rapida::VentaRapidaRepository;
use tpv_contracts::mesas::SalonInput;
use tpv_domain::clientes::{Cliente, DatosFiscales, NuevoCliente};
use tpv_domain::cuentas::{normalize_metodo, GastoData, PagoData};
use tpv_domain::inventario::{
    AjusteLote, AjusteSuelto, CategoriaUpsert, LoteNuevo, LoteUpdate, ProductoUpsert,
};
use tpv_domain::mesas::{AbrirComandaData, CobroDetalles};
use tpv_domain::notificaciones::NuevaNotificacion;
use tpv_domain::proveedores::ProveedorValidado;
use tpv_domain::reservas::{ClienteReserva, ReservaValidada};
use tpv_domain::tareas::TareaData;
use tpv_domain::venta_rapida::CobroFraccionado;

use crate::clientes::SqliteClientesRepository;
use crate::configuracion::SqliteConfiguracionRepository;
use crate::contract_comun::{cell_eq, cell_to_json, contract_dir, db_temporal, sembrar};
use crate::cuentas::SqliteCuentasRepository;
use crate::db::{Db, Reader};
use crate::inventario::SqliteInventarioRepository;
use crate::mesas::SqliteMesasRepository;
use crate::notificaciones::SqliteNotificacionesRepository;
use crate::pedidos_proveedor::SqlitePedidoProveedorRepository;
use crate::proveedores::SqliteProveedoresRepository;
use crate::reservas::SqliteReservasRepository;
use crate::tareas::SqliteTareasRepository;
use crate::trabajadores::SqliteTrabajadoresRepository;
use crate::venta_rapida::SqliteVentaRapidaRepository;

/// Ruta del fichero (`casos` o `golden`) de un caso. Se organizan por módulo: el nombre lógico
/// `<modulo>__<caso>` vive en `<base>/<modulo>/<caso>.json`.
fn ruta_caso(base: &str, nombre: &str) -> PathBuf {
    let (modulo, caso) = nombre.split_once("__").unwrap_or(("otros", nombre));
    contract_dir().join(base).join(modulo).join(format!("{caso}.json"))
}

/// Nombres de columna del SELECT (entre `SELECT` y `FROM`). Los SELECT del harness son planos a
/// propósito (sin `*`, sin subconsultas), así que este parseo simple basta.
///
/// Tiene que dar **el mismo nombre que devolvería SQLite**, porque el lado worker no parsea nada:
/// lee las claves de la fila que le devuelve SQLite y las compara contra este golden. Por eso:
/// `X AS Y` → `Y` (manda el alias) y `M.Numero_Mesa` → `Numero_Mesa` (SQLite quita el prefijo de
/// tabla). Sin esto, un snapshot con JOIN —necesario cuando el ID de la fila lo genera cada lado
/// por su cuenta y hay que anclarse a otra columna— compararía claves distintas y saldría rojo por
/// un motivo que no es la divergencia que se busca.
fn columnas(select: &str) -> Vec<String> {
    let up = select.to_uppercase();
    let ini = up.find("SELECT ").expect("SELECT") + "SELECT ".len();
    let fin = up.find(" FROM ").expect("FROM");
    select[ini..fin]
        .split(',')
        .map(|c| {
            let c = c.trim();
            let up_c = c.to_uppercase();
            let base = match up_c.rfind(" AS ") {
                Some(i) => &c[i + " AS ".len()..],
                None => c,
            };
            let base = base.trim();
            match base.rsplit_once('.') {
                Some((_, col)) => col.to_string(),
                None => base.to_string(),
            }
        })
        .collect()
}

/// Corre un SELECT del snapshot y devuelve sus filas como objetos JSON `{columna: valor}`.
async fn snapshot_tabla(db: &Arc<Db>, select: &str) -> Vec<Json> {
    let cols = columnas(select);
    let r = db.read().await;
    let mut rows = r.query(select, Vec::<Value>::new()).await.unwrap();
    let mut out = Vec::new();
    while let Some(row) = rows.next().await.unwrap() {
        let mut obj = Map::new();
        for (i, col) in cols.iter().enumerate() {
            obj.insert(col.clone(), cell_to_json(row.get_value(i as i32).unwrap()));
        }
        out.push(Json::Object(obj));
    }
    out
}

/// Igualdad de dos filas (mismos campos, valores estructuralmente iguales).
fn row_eq(a: &Json, b: &Json) -> bool {
    let (Some(oa), Some(ob)) = (a.as_object(), b.as_object()) else {
        return false;
    };
    if oa.len() != ob.len() {
        return false;
    }
    oa.iter().all(|(k, va)| ob.get(k).is_some_and(|vb| cell_eq(va, vb)))
}

/// Compara dos tablas como multiconjuntos (sin depender del orden de las filas).
fn multiset_eq(got: &[Json], want: &[Json], tabla: &str) -> Result<(), String> {
    if got.len() != want.len() {
        return Err(format!(
            "{tabla}: {} filas frente a {} esperadas\n  obtenido: {}\n  golden:   {}",
            got.len(),
            want.len(),
            Json::Array(got.to_vec()),
            Json::Array(want.to_vec())
        ));
    }
    let mut restantes: Vec<&Json> = want.iter().collect();
    for fila in got {
        match restantes.iter().position(|w| row_eq(fila, w)) {
            Some(i) => {
                restantes.swap_remove(i);
            }
            None => {
                return Err(format!("{tabla}: fila sin equivalente en el golden: {fila}"));
            }
        }
    }
    Ok(())
}

/// Ejecuta el snapshot completo del caso contra la BD y devuelve `{ tabla: [filas] }`.
async fn estado_resultante(db: &Arc<Db>, snapshot: &Map<String, Json>) -> Json {
    let mut estado = Map::new();
    for (tabla, select) in snapshot {
        let sql = select.as_str().expect("cada snapshot es un SELECT");
        estado.insert(tabla.clone(), Json::Array(snapshot_tabla(db, sql).await));
    }
    Json::Object(estado)
}

/// Compara el estado obtenido contra el golden del caso, o lo bendice si `BLESS_CONTRACT` está.
fn comparar_o_bendecir(nombre: &str, estado: &Json) {
    let golden_path = ruta_caso("golden", nombre);

    if std::env::var("BLESS_CONTRACT").is_ok() || !golden_path.exists() {
        std::fs::create_dir_all(golden_path.parent().unwrap()).unwrap();
        let pretty = serde_json::to_string_pretty(estado).unwrap();
        std::fs::write(&golden_path, pretty + "\n").unwrap();
        eprintln!("[contract] golden bendecido: {}", golden_path.display());
        return;
    }

    let golden: Json =
        serde_json::from_str(&std::fs::read_to_string(&golden_path).unwrap()).unwrap();

    let (obj_got, obj_want) = (estado.as_object().unwrap(), golden.as_object().unwrap());
    assert_eq!(
        obj_got.keys().collect::<Vec<_>>(),
        obj_want.keys().collect::<Vec<_>>(),
        "las tablas del snapshot no coinciden con el golden"
    );
    for (tabla, got) in obj_got {
        let want = obj_want.get(tabla).unwrap();
        multiset_eq(
            got.as_array().unwrap(),
            want.as_array().unwrap(),
            tabla,
        )
        .unwrap_or_else(|e| panic!("contrato roto en {nombre}\n{e}"));
    }
}

fn leer_caso(nombre: &str) -> Json {
    let path = ruta_caso("casos", nombre);
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap())
        .unwrap_or_else(|e| panic!("caso ilegible {}: {e}", path.display()))
}

fn strings(v: &Json) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_str().unwrap().to_string())
        .collect()
}

/// Campo opcional del `entrada`: `null`/ausente → `None`, string → `Some`.
fn opt_str(v: &Json) -> Option<String> {
    v.as_str().map(|s| s.to_string())
}

/// RI-28-AUD: quien finaliza una tarea, la sesión del caso (`id_usuario_actor`). Es obligatorio, igual
/// que en el arnés del worker (`actorDeLaTarea` en `contract.test.ts`): si cada lado pusiera otro por
/// defecto (aquí el usuario del asignado, allí `null`), un caso que no lo dijera escribiría
/// `Finalizada_Por` distinto en cada lado (revisión 21 de Codex).
fn actor_de_la_tarea(e: &Json) -> String {
    opt_str(&e["id_usuario_actor"]).expect("un caso de tareas dice quién la finaliza (`id_usuario_actor`)")
}

/// `entrada` → `GastoData`: lo comparten el alta y la edición de gastos.
fn gasto_del_caso(e: &Json) -> GastoData {
    GastoData {
        fecha: s(&e["fecha"]),
        tipo_gasto: s(&e["tipo_gasto"]),
        concepto: s(&e["concepto"]),
        importe: dinero(&e["importe"]).unwrap_or(Dinero::CERO),
        proveedor_id: opt_str(&e["proveedor_id"]),
        pagado_con_caja: e["pagado_con_caja"].as_bool().unwrap_or(false),
    }
}

/// Un importe del fichero de caso. Viene en CENTIMOS enteros, como en la BD (ARQ-01).
fn dinero(v: &Json) -> Option<Dinero> {
    v.as_i64().map(Dinero::de_centimos)
}

fn s(v: &Json) -> String {
    v.as_str().unwrap().to_string()
}

/// Un caso puede describir un rechazo (`"rechazo": "not_found"`): el comando no escribe y lo que se
/// compara es que el otro lado tampoco. Si no lo dice, el comando tiene que ir bien.
fn como_espera_el_caso<T: std::fmt::Debug>(e: &Json, r: tpv_application::error::AppResult<T>) {
    match e["rechazo"].as_str() {
        None => {
            r.expect("el comando del caso");
        }
        Some("not_found") => assert!(
            matches!(r, Err(tpv_application::error::AppError::NotFound(_))),
            "se esperaba not_found: {r:?}"
        ),
        // En el worker, la guarda del comando (SYNC-30).
        Some("conflict") => assert!(
            matches!(r, Err(tpv_application::error::AppError::Conflict(_))),
            "se esperaba conflict: {r:?}"
        ),
        Some(otro) => panic!("rechazo desconocido en el caso: {otro}"),
    }
}

/// Las líneas de un pedido del caso, ya válidas (el arnés entra por debajo de la validación).
fn lineas_pedido(v: &Json) -> Vec<tpv_domain::pedidos_proveedor::LineaPedidoNueva> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|l| tpv_domain::pedidos_proveedor::LineaPedidoNueva {
            id_linea: s(&l["id_linea"]),
            nombre_producto: s(&l["nombre_producto"]),
            cantidad: l["cantidad"].as_f64().unwrap(),
            precio_unitario: dinero(&l["precio_unitario"]),
            unidad: opt_str(&l["unidad"]),
        })
        .collect()
}

/// Genera **un `#[tokio::test]` por caso** (en vez de un solo bucle): cada caso con su propia BD,
/// que pasa o falla por su cuenta sin arrastrar a los demás. El identificador del test **es** el
/// nombre del caso (`<modulo>__<caso>`), que también es la ruta de su fixture.
///
/// Añadir un caso: crear su fixture en `tests/contract/casos/<modulo>/`, sumar su nombre aquí y en el
/// test del worker (`test/contract.test.ts`), y bendecir su golden.
/// Correr/bendecir: `cargo test -p tpv-infra-sqlite contract_tests` (con `BLESS_CONTRACT=1` regenera).
macro_rules! casos_de_contrato {
    ($($caso:ident),* $(,)?) => {
        $(
            #[tokio::test]
            async fn $caso() {
                correr_caso(stringify!($caso)).await;
            }
        )*
    };
}

casos_de_contrato! {
    venta_rapida__cobro_fraccionado_un_lote,
    venta_rapida__cobro_fraccionado_fefo_multilote,
    venta_rapida__cobro_fraccionado_120_lineas,
    mesas__cobrar_detalles_un_lote,
    mesas__cobrar_detalles_con_cliente,
    mesas__cobrar_detalles_lote_y_suelto,
    mesas__cobrar_detalles_decimos,
    mesas__cobrar_detalles_120_lineas,
    clientes__crear,
    clientes__actualizar,
    tareas__crear,
    tareas__actualizar,
    tareas__set_asignaciones,
    tareas__set_asignaciones_120,
    tareas__eliminar,
    tareas__restaurar,
    tareas__vaciar_papelera,
    tareas__marcar_finalizada,
    // RI-28-AUD: finalizar una ya finalizada no cambia `Finalizada_Por` (9.9), y la de otro.
    tareas__marcar_finalizada_ya_finalizada,
    tareas__finalizar_asignacion,
    tareas__finalizar_asignacion_ya_finalizada,
    // RI-28-AUD (revisión): la de otro que ya no tiene asignada, not_found sin «a ti».
    tareas__finalizar_asignacion_no_asignada,
    inventario__create_lote,
    inventario__create_lote_id_existente,
    inventario__create_categoria,
    inventario__upsert_producto,
    inventario__delete_producto,
    inventario__update_lote,
    inventario__delete_producto_con_lote_vendido,
    inventario__delete_producto_sin_historia,
    inventario__ajustar_lote,
    inventario__ajustar_lote_stock_cambiado,
    inventario__ajustar_stock_suelto,
    inventario__upsert_producto_con_suelto,
    inventario__upsert_producto_no_toca_suelto,
    inventario__guardar_categoria_ingrediente,
    inventario__guardar_categoria_ingrediente_renombrar,
    inventario__guardar_ingrediente,
    inventario__guardar_ingrediente_mover,
    inventario__borrar_categoria_ingrediente,
    inventario__borrar_ingrediente,
    inventario__upsert_producto_con_ingredientes,
    inventario__upsert_producto_sin_lista_de_ingredientes,
    inventario__delete_producto_con_ingredientes,
    inventario__borrar_categoria,
    configuracion__patch_business,
    configuracion__patch_contact,
    configuracion__patch_ticket,
    proveedores__guardar,
    proveedores__eliminar,
    proveedores__set_vinculos,
    pedidos_proveedor__crear,
    pedidos_proveedor__crear_sin_proveedor,
    pedidos_proveedor__actualizar,
    pedidos_proveedor__actualizar_enviado,
    pedidos_proveedor__cambiar_estado_enviar,
    pedidos_proveedor__cambiar_estado_proveedor_borrado,
    pedidos_proveedor__cambiar_estado_ya_enviado,
    reservas__guardar_cliente_nuevo,
    reservas__guardar_cliente_existente,
    reservas__guardar_sin_mesa,
    reservas__guardar_sin_cliente,
    reservas__guardar_con_duracion,
    reservas__guardar_otra_persona_mismo_telefono,
    reservas__editar_web_conserva_origen,
    reservas__editar_conserva_estado,
    reservas__eliminar,
    reservas__cancelar_web,
    venta_rapida__create_comanda_barra,
    venta_rapida__add_linea,
    venta_rapida__add_linea_sin_precio,
    venta_rapida__remove_last_unpaid_linea,
    venta_rapida__delete_linea_if_unpaid,
    venta_rapida__update_nota_detalle,
    venta_rapida__delete_comanda_if_safe,
    mesas__save_layout,
    mesas__save_layout_archiva,
    mesas__save_layout_120_mesas,
    mesas__set_reserva_estado,
    mesas__abrir_comanda,
    mesas__set_trabajador_if_null,
    mesas__abrir_o_retomar,
    mesas__abrir_o_retomar_sin_abierta,
    mesas__abrir_o_retomar_con_trabajador,
    mesas__set_reserva_if_null,
    mesas__add_linea,
    mesas__add_linea_sin_precio,
    mesas__remove_one_pending_detalle,
    mesas__delete_detalle,
    mesas__update_detalle_nota,
    mesas__update_detalle_ingredientes,
    mesas__update_detalle_ingredientes_quitar,
    mesas__kitchen_set_line_state,
    cuentas__create_gasto,
    cuentas__update_gasto,
    cuentas__update_gasto_mismo_dia,
    cuentas__delete_gasto,
    cuentas__update_pago,
    cuentas__anular_pago,
    cuentas__anular_pago_reserva_borrada,
    cuentas__anular_pago_devolucion,
    cuentas__anular_pago_con_devolucion_parcial,
    cuentas__anular_pago_mesa_reabierta_vacia,
    cuentas__anular_pago_mesa_reabierta_con_lineas,
    cuentas__anular_pago_con_linea_devuelta,
    notificaciones__crear,
    notificaciones__crear_dedupe,
    notificaciones__crear_actualiza,
    notificaciones__crear_actualiza_sin_releer,
    notificaciones__marcar_leida,
    notificaciones__marcar_leidas_batch,
    notificaciones__resolver_por_clave,
    notificaciones__descartar,
    notificaciones__restaurar,
    notificaciones__eliminar,
    notificaciones__marcar_leida_ajena,
    notificaciones__descartar_ajena,
    notificaciones__eliminar_restaurada,
    login__punch_entrada,
    login__punch_salida,
    login__punch_salida_turno_noche,
    login__punch_entrada_parte_2_con_partido,
    login__punch_salida_sin_quitar_partido,
    login__punch_quitar_partido_con_parte_2,
    login__punch_quitar_partido_sin_fichaje,
    login__punch_marcar_partido_turno_noche,
    login__punch_entrada_usuario_inactivo,
    horarios__copiar_semana,
    horarios__set_predeterminado_desde_semana,
    horarios__marcar_libre,
    trabajadores__eliminar_con_historia,
    trabajadores__eliminar_sin_historia,
    // RI-28-AUD (9.13): una autoría en lo de otro es historia.
    trabajadores__eliminar_con_linea_en_comanda_ajena,
    trabajadores__eliminar_con_comanda_abierta_por,
    trabajadores__eliminar_con_tarea_finalizada_de_otro,
    horarios__guardar_asignacion,
    horarios__delete_asignacion,
}

/// Corre el comando del caso por su camino real (el que captura el efecto en la BD). El `match` es
/// el punto de extensión: un dominio nuevo añade su brazo aquí y en el lado worker.
async fn aplicar_comando(db: &Arc<Db>, caso: &Json) {
    let e = &caso["entrada"];
    match caso["comando"].as_str().unwrap() {
        "venta_rapida.cobrar_fraccionado" => {
            let repo = SqliteVentaRapidaRepository::new(db.clone());
            repo.cobrar_fraccionado(CobroFraccionado {
                todo: false,
                id_pago: crate::util::new_id(),
                id_comanda: e["id_comanda"].as_str().unwrap().to_string(),
                metodo: tpv_domain::pago::normalize_metodo(e["metodo"].as_str().unwrap()).unwrap(),
                // El importe lo recalcula el comando desde la BD (se ignora el de entrada).
                importe_total: Dinero::CERO,
                id_usuario_cobrador: None,
                id_trabajador_cobrador: None,
                detalles: strings(&e["detalles"]),
                // FISCAL-02: una venta normal es un ticket (F2), sin datos de cliente.
                destinatario: None,
            })
            .await
            .expect("el cobro debe aplicarse");
        }
        "mesas.cobrar_detalles" => {
            let repo = SqliteMesasRepository::new(db.clone());
            repo.cobrar_detalles(CobroDetalles {
                todo: false,
                id_comanda: e["id_comanda"].as_str().unwrap().to_string(),
                metodo: tpv_domain::pago::normalize_metodo(e["metodo"].as_str().unwrap()).unwrap(),
                tipo: e["tipo"].as_str().unwrap().to_string(),
                detalle_ids: strings(&e["detalle_ids"]),
                id_usuario: None,
                // FISCAL-02: una venta normal es un ticket (F2), sin datos de cliente.
                destinatario: None,
            })
            .await
            .expect("el cobro de mesa debe aplicarse");
        }
        "clientes.crear" => {
            let repo = SqliteClientesRepository::new(db.clone());
            repo.create(NuevoCliente {
                id: opt_str(&e["id_cliente"]),
                nombre: s(&e["nombre"]),
                email: opt_str(&e["email"]),
                telefono: opt_str(&e["telefono"]),
                notas: opt_str(&e["notas"]),
                fiscal: DatosFiscales {
                    nif: opt_str(&e["nif"]),
                    razon_social: opt_str(&e["razon_social"]),
                    direccion_fiscal: opt_str(&e["direccion_fiscal"]),
                },
            })
            .await
            .expect("alta de cliente");
        }
        "clientes.actualizar" => {
            let repo = SqliteClientesRepository::new(db.clone());
            repo.update(Cliente {
                id: s(&e["id_cliente"]),
                nombre: s(&e["nombre"]),
                email: opt_str(&e["email"]),
                telefono: opt_str(&e["telefono"]),
                notas: opt_str(&e["notas"]),
                fiscal: DatosFiscales {
                    nif: opt_str(&e["nif"]),
                    razon_social: opt_str(&e["razon_social"]),
                    direccion_fiscal: opt_str(&e["direccion_fiscal"]),
                },
            })
            .await
            .expect("edición de cliente");
        }
        "tareas.crear" => {
            let repo = SqliteTareasRepository::new(db.clone());
            repo.create_tarea(
                TareaData {
                    titulo: s(&e["titulo"]),
                    descripcion: opt_str(&e["descripcion"]),
                    fecha_limite: opt_str(&e["fecha_limite"]),
                },
                strings(&e["ids_trabajadores"]),
            )
            .await
            .expect("crear tarea");
        }
        "tareas.actualizar" => {
            let repo = SqliteTareasRepository::new(db.clone());
            repo.update_tarea(
                &s(&e["id_tarea"]),
                TareaData {
                    titulo: s(&e["titulo"]),
                    descripcion: opt_str(&e["descripcion"]),
                    fecha_limite: opt_str(&e["fecha_limite"]),
                },
            )
            .await
            .expect("actualizar tarea");
        }
        "tareas.set_asignaciones" => {
            let repo = SqliteTareasRepository::new(db.clone());
            repo.set_asignaciones(&s(&e["id_tarea"]), strings(&e["ids_trabajadores"]))
                .await
                .expect("set asignaciones");
        }
        "tareas.eliminar" => {
            let repo = SqliteTareasRepository::new(db.clone());
            repo.delete_tarea(&s(&e["id_tarea"])).await.expect("eliminar tarea");
        }
        "tareas.restaurar" => {
            let repo = SqliteTareasRepository::new(db.clone());
            repo.restaurar_tarea(&s(&e["id_tarea"])).await.expect("restaurar tarea");
        }
        "tareas.vaciar_papelera" => {
            let repo = SqliteTareasRepository::new(db.clone());
            repo.vaciar_papelera().await.expect("vaciar papelera");
        }
        // RI-28-AUD: quien la finaliza llega del caso (`id_usuario_actor`) porque en el TPV llega de la
        // sesión: el fixture hace de sesión. Sin él, el usuario del asignado. Una ya finalizada se
        // describe con `"rechazo": "conflict"`.
        "tareas.marcar_finalizada" => {
            let repo = SqliteTareasRepository::new(db.clone());
            let actor = actor_de_la_tarea(e);
            como_espera_el_caso(
                e,
                repo.marcar_finalizada(&s(&e["id_tarea"]), &s(&e["id_trabajador"]), &actor).await,
            );
        }
        "tareas.finalizar_asignacion" => {
            let repo = SqliteTareasRepository::new(db.clone());
            como_espera_el_caso(
                e,
                repo.finalizar_asignacion(&s(&e["id_tarea"]), &s(&e["id_trabajador"]), &actor_de_la_tarea(e))
                    .await,
            );
        }
        "inventario.create_lote" => {
            let repo = SqliteInventarioRepository::new(db.clone());
            repo.create_lote(&s(&e["id_usuario"]), LoteNuevo {
                id: opt_str(&e["id_lote"]),
                id_producto: s(&e["id_producto"]),
                codigo_lote: s(&e["codigo_lote"]),
                caducidad: opt_str(&e["caducidad"]),
                stock_disponible: e["stock_disponible"].as_f64().unwrap(),
                fecha_entrada: opt_str(&e["fecha_entrada"]),
                coste_unitario: dinero(&e["coste_unitario"]),
                id_proveedor: opt_str(&e["id_proveedor"]),
                notas: opt_str(&e["notas"]),
            })
            .await
            .expect("crear lote");
        }
        "inventario.create_categoria" => {
            let repo = SqliteInventarioRepository::new(db.clone());
            repo.create_categoria(CategoriaUpsert {
                id: opt_str(&e["id_categoria"]),
                nombre: s(&e["nombre"]),
                nombre_imagen: s(&e["nombre_imagen"]),
                ruta_imagen: s(&e["ruta_imagen"]),
                vendible: e["vendible"].as_bool().unwrap(),
                pasa_cocina: e["pasa_cocina"].as_bool().unwrap(),
            })
            .await
            .expect("crear categoria");
        }
        "inventario.upsert_producto" => {
            let repo = SqliteInventarioRepository::new(db.clone());
            repo.upsert_producto_autorizado(&s(&e["id_usuario"]), ProductoUpsert {
                id: opt_str(&e["id_producto"]),
                id_categoria: s(&e["id_categoria"]),
                id_proveedor: opt_str(&e["id_proveedor"]),
                nombre: s(&e["nombre"]),
                precio_venta: dinero(&e["precio_venta"]),
                stock_minimo: e["stock_minimo"].as_f64(),
                unidad_medida: opt_str(&e["unidad_medida"]),
                nombre_imagen: opt_str(&e["nombre_imagen"]),
                ruta_imagen: opt_str(&e["ruta_imagen"]),
                cantidad_pedido_esperada: e["cantidad_pedido_esperada"].as_f64(),
                stock_suelto: e["stock_suelto"].as_f64(),
                iva_percent: e["iva_percent"].as_f64(),
                ids_alergenos: strings(&e["ids_alergenos"]),
                ids_ingredientes: e.get("ids_ingredientes").filter(|v| !v.is_null()).map(strings),
            }, true, true)
            .await
            .expect("upsert producto");
        }
        "inventario.guardar_categoria_ingrediente" => {
            let repo = SqliteInventarioRepository::new(db.clone());
            repo.guardar_categoria_ingrediente(tpv_domain::ingredientes::CategoriaIngredienteGuardar {
                id: opt_str(&e["id_categoria_ingrediente"]),
                nombre: s(&e["nombre"]),
            })
            .await
            .expect("guardar categoria de ingredientes");
        }
        "inventario.borrar_categoria_ingrediente" => {
            let repo = SqliteInventarioRepository::new(db.clone());
            repo.borrar_categoria_ingrediente(&s(&e["id_categoria_ingrediente"]))
                .await
                .expect("borrar categoria de ingredientes");
        }
        "inventario.guardar_ingrediente" => {
            let repo = SqliteInventarioRepository::new(db.clone());
            repo.guardar_ingrediente(tpv_domain::ingredientes::IngredienteGuardar {
                id: opt_str(&e["id_ingrediente"]),
                id_categoria: s(&e["id_categoria_ingrediente"]),
                nombre: s(&e["nombre"]),
            })
            .await
            .expect("guardar ingrediente");
        }
        "inventario.borrar_ingrediente" => {
            let repo = SqliteInventarioRepository::new(db.clone());
            repo.borrar_ingrediente(&s(&e["id_ingrediente"])).await.expect("borrar ingrediente");
        }
        "inventario.borrar_categoria" => {
            let repo = SqliteInventarioRepository::new(db.clone());
            repo.borrar_categoria(&s(&e["id_categoria"])).await.expect("borrar categoria");
        }
        "inventario.delete_producto" => {
            let repo = SqliteInventarioRepository::new(db.clone());
            repo.delete_producto(&s(&e["id_producto"])).await.expect("delete producto");
        }
        "inventario.update_lote" => {
            let repo = SqliteInventarioRepository::new(db.clone());
            repo.update_lote(LoteUpdate {
                id_lote: s(&e["id_lote"]),
                id_producto: s(&e["id_producto"]),
                codigo_lote: s(&e["codigo_lote"]),
                caducidad: opt_str(&e["caducidad"]),
                fecha_entrada: opt_str(&e["fecha_entrada"]),
                coste_unitario: dinero(&e["coste_unitario"]),
                id_proveedor: opt_str(&e["id_proveedor"]),
                notas: opt_str(&e["notas"]),
            })
            .await
            .expect("update lote");
        }
        "inventario.ajustar_lote" => {
            let repo = SqliteInventarioRepository::new(db.clone());
            // Un ajuste que llega tarde (RI-55) es un `Conflict` que no toca nada: lo que se
            // compara es el efecto, así que el error no se trata como fallo del caso.
            let _ = repo
                .ajustar_lote(&s(&e["id_usuario"]), AjusteLote {
                    id_lote: s(&e["id_lote"]),
                    stock_visto: e["stock_visto"].as_f64().unwrap(),
                    stock_nuevo: e["stock_nuevo"].as_f64().unwrap(),
                    motivo: opt_str(&e["motivo"]),
                })
                .await;
        }
        "inventario.ajustar_stock_suelto" => {
            let repo = SqliteInventarioRepository::new(db.clone());
            let _ = repo
                .ajustar_stock_suelto(&s(&e["id_usuario"]), AjusteSuelto {
                    id_producto: s(&e["id_producto"]),
                    stock_visto: e["stock_visto"].as_f64(),
                    stock_nuevo: e["stock_nuevo"].as_f64(),
                    motivo: opt_str(&e["motivo"]),
                })
                .await;
        }
        "config.patch_business" => {
            let repo = SqliteConfiguracionRepository::new(db.clone());
            repo.patch_business(&e["patch"]).await.expect("patch business");
        }
        "config.patch_contact" => {
            let repo = SqliteConfiguracionRepository::new(db.clone());
            repo.patch_contact(&e["patch"]).await.expect("patch contact");
        }
        "config.patch_ticket" => {
            let repo = SqliteConfiguracionRepository::new(db.clone());
            repo.patch_ticket(&e["patch"]).await.expect("patch ticket");
        }
        "proveedores.guardar" => {
            let repo = SqliteProveedoresRepository::new(db.clone());
            repo.guardar(ProveedorValidado {
                id: opt_str(&e["id_proveedor"]),
                nombre_empresa: s(&e["nombre_empresa"]),
                contacto: opt_str(&e["contacto"]),
                telefono: opt_str(&e["telefono"]),
                email: opt_str(&e["email"]),
                cif: opt_str(&e["cif"]),
                informacion_adicional: opt_str(&e["informacion_adicional"]),
                nombre_imagen: opt_str(&e["nombre_imagen"]),
                ruta_imagen: opt_str(&e["ruta_imagen"]),
            })
            .await
            .expect("guardar proveedor");
        }
        "proveedores.eliminar" => {
            let repo = SqliteProveedoresRepository::new(db.clone());
            repo.eliminar(&s(&e["id_proveedor"])).await.expect("eliminar proveedor");
        }
        "pedidos_proveedor.crear" => {
            let repo = SqlitePedidoProveedorRepository::new(db.clone());
            repo.crear(
                tpv_domain::pedidos_proveedor::PedidoProveedorNuevo {
                    id_pedido: s(&e["id_pedido"]),
                    id_proveedor: opt_str(&e["id_proveedor"]),
                    email_destino: opt_str(&e["email_destino"]),
                    notas: opt_str(&e["notas"]),
                },
                lineas_pedido(&e["lineas"]),
            )
            .await
            .expect("crear pedido");
        }
        "pedidos_proveedor.actualizar" => {
            let repo = SqlitePedidoProveedorRepository::new(db.clone());
            let r = repo
                .actualizar(
                    &s(&e["id_pedido"]),
                    opt_str(&e["id_proveedor"]),
                    opt_str(&e["email_destino"]),
                    opt_str(&e["notas"]),
                    lineas_pedido(&e["lineas"]),
                )
                .await;
            como_espera_el_caso(e, r);
        }
        "pedidos_proveedor.cambiar_estado" => {
            let repo = SqlitePedidoProveedorRepository::new(db.clone());
            repo.cambiar_estado(&s(&e["id_pedido"]), &s(&e["estado"]), opt_str(&e["fecha_envio"]))
                .await
                .expect("cambiar estado del pedido");
        }
        "proveedores.set_vinculos" => {
            let repo = SqliteProveedoresRepository::new(db.clone());
            repo.set_vinculos(&s(&e["id_proveedor"]), strings(&e["producto_ids"]))
                .await
                .expect("set vinculos");
        }
        "reservas.guardar" => {
            let repo = SqliteReservasRepository::new(db.clone());
            repo.guardar(ReservaValidada {
                id: opt_str(&e["id_reserva"]),
                id_mesa: opt_str(&e["id_mesa"]),
                dia_ymd: s(&e["dia_ymd"]),
                hora: s(&e["hora"]),
                turno: s(&e["turno"]),
                comensales: e["comensales"].as_i64().unwrap(),
                duracion_min: e["duracion_min"].as_i64(),
                nota: opt_str(&e["nota"]),
                // RI-61: el mismo reparto que hace la validación (y el schema del worker).
                cliente: ClienteReserva::desde(
                    opt_str(&e["id_cliente"]),
                    opt_str(&e["nombre_cliente"]),
                    opt_str(&e["telefono"]),
                    opt_str(&e["email"]),
                )
                .expect("cliente de la reserva"),
                visto: None,
            }, e["forzar_solape"].as_bool().unwrap_or(false))
            .await
            .expect("guardar reserva");
        }
        "reservas.eliminar" => {
            let repo = SqliteReservasRepository::new(db.clone());
            repo.eliminar(&s(&e["id_reserva"])).await.expect("eliminar reserva");
        }
        "reservas.cancelar" => {
            let repo = SqliteReservasRepository::new(db.clone());
            assert!(repo.cancelar(&s(&e["id_reserva"])).await.expect("cancelar reserva"));
        }
        "venta_rapida.create_comanda_barra" => {
            let repo = SqliteVentaRapidaRepository::new(db.clone());
            // RI-28-AUD: el autor llega del caso (`id_usuario_actor`), que hace de sesión.
            repo.create_comanda_barra(None, false, opt_str(&e["id_usuario_actor"])).await.expect("create comanda barra");
        }
        "venta_rapida.add_linea" => {
            let repo = SqliteVentaRapidaRepository::new(db.clone());
            repo.add_linea_comanda(
                &s(&e["id_comanda"]),
                &s(&e["id_producto"]),
                e["cantidad"].as_f64().unwrap(),
                opt_str(&e["id_usuario_actor"]),
            )
            .await
            .expect("add linea");
        }
        "venta_rapida.remove_last_unpaid_linea" => {
            let repo = SqliteVentaRapidaRepository::new(db.clone());
            repo.remove_last_unpaid_linea(&s(&e["id_comanda"]), &s(&e["id_producto"]))
                .await
                .expect("remove last unpaid");
        }
        "venta_rapida.delete_linea_if_unpaid" => {
            let repo = SqliteVentaRapidaRepository::new(db.clone());
            repo.delete_linea_if_unpaid(&s(&e["id_comanda"]), &s(&e["id_detalle"]))
                .await
                .expect("delete linea if unpaid");
        }
        "venta_rapida.update_nota_detalle" => {
            let repo = SqliteVentaRapidaRepository::new(db.clone());
            repo.update_nota_detalle(&s(&e["id_detalle"]), opt_str(&e["nota"]))
                .await
                .expect("update nota detalle");
        }
        "venta_rapida.delete_comanda_if_safe" => {
            let repo = SqliteVentaRapidaRepository::new(db.clone());
            repo.delete_comanda_if_safe(&s(&e["id_comanda"]))
                .await
                .expect("delete comanda if safe");
        }
        "mesas.save_layout" => {
            let repo = SqliteMesasRepository::new(db.clone());
            // El `entrada` se deserializa al DTO real (`SalonInput`), no a mano: así el fixture no
            // puede quedarse desalineado con la forma que de verdad recibe el comando.
            let salons: Vec<SalonInput> =
                serde_json::from_value(e["salons"].clone()).expect("salons del fixture");
            repo.save_layout(salons).await.expect("save layout");
        }
        "mesas.set_reserva_estado" => {
            let repo = SqliteMesasRepository::new(db.clone());
            repo.set_reserva_estado(&s(&e["id_reserva"]), tpv_domain::estados::EstadoReserva::desde_texto(&s(&e["estado"])).unwrap())
                .await
                .expect("set reserva estado");
        }
        "cuentas.create_gasto" => {
            let repo = SqliteCuentasRepository::new(db.clone());
            repo.crear_gasto(opt_str(&e["id_gasto"]), gasto_del_caso(e), None)
                .await
                .expect("crear gasto");
        }
        "cuentas.update_gasto" => {
            let repo = SqliteCuentasRepository::new(db.clone());
            repo.actualizar_gasto(&s(&e["id_gasto"]), gasto_del_caso(e))
                .await
                .expect("actualizar gasto");
        }
        "cuentas.delete_gasto" => {
            let repo = SqliteCuentasRepository::new(db.clone());
            repo.eliminar_gasto(&s(&e["id_gasto"]), None).await.expect("eliminar gasto");
        }
        "cuentas.update_pago" => {
            let repo = SqliteCuentasRepository::new(db.clone());
            repo.actualizar_pago(
                &s(&e["id_pago"]),
                PagoData {
                    fecha_hora: s(&e["fecha_hora"]),
                    // La normalización del método (CUENTA-03) vive en el CASO DE USO, no en el
                    // repositorio, y el otro lado la aplica en su builder: hay que entrar a la
                    // misma altura o el test compararía dos caminos distintos y cantaría una
                    // divergencia que no existe.
                    metodo: normalize_metodo(&s(&e["metodo"])).unwrap(),
                    // El importe del formulario se IGNORA a propósito (CUENTA-02): el comando lo
                    // recalcula desde las líneas cobradas. Se manda un valor absurdo para que, si
                    // algún día dejara de ignorarse, el golden lo cante.
                    importe: Dinero::de_centimos(-100),
                },
            )
            .await
            .expect("actualizar pago");
        }
        "cuentas.anular_pago" => {
            let repo = SqliteCuentasRepository::new(db.clone());
            // Quién anula y por qué llegan del caso porque en el TPV llegan de la sesión: el
            // fixture hace de sesión para que los dos lados escriban la misma firma.
            repo.anular_pago(tpv_application::ports::cuentas::AnularPagoArgs {
                id_pago: s(&e["id_pago"]),
                id_usuario: s(&e["id_usuario"]),
                motivo: s(&e["motivo"]),
                // FISCAL-01: sin `clase` en el caso, anulación POR ERROR, como en la pantalla.
                clase: tpv_application::ports::cuentas::ClaseBaja::desde_texto(
                    opt_str(&e["clase"]).as_deref(),
                ),
            })
            .await
            .expect("anular pago");
        }
        "notificaciones.crear" => {
            let repo = SqliteNotificacionesRepository::new(db.clone());
            // `validar` es parte del camino real (normaliza severidad/textos): el fixture entrega
            // los datos crudos, como los entrega la UI.
            let nueva = NuevaNotificacion::validar(tpv_domain::notificaciones::NotificacionEntrada {
                tipo: s(&e["tipo"]),
                severidad: &s(&e["severidad"]),
                titulo: s(&e["titulo"]),
                cuerpo: opt_str(&e["cuerpo"]),
                destino_tipo: &s(&e["destino_tipo"]),
                destino_valor: opt_str(&e["destino_valor"]),
                accion: opt_str(&e["accion"]),
                payload: opt_str(&e["payload"]),
                clave_dedupe: opt_str(&e["clave_dedupe"]),
                expira_en: opt_str(&e["expira_en"]),
            })
            .expect("notificacion valida");
            repo.emitir(nueva).await.expect("emitir notificacion");
        }
        "notificaciones.marcar_leida" => {
            let repo = SqliteNotificacionesRepository::new(db.clone());
            como_espera_el_caso(
                e,
                repo.marcar_leida(&s(&e["id_notificacion"]), &s(&e["id_usuario"])).await,
            );
        }
        "notificaciones.marcar_leidas_batch" => {
            let repo = SqliteNotificacionesRepository::new(db.clone());
            repo.marcar_todas_leidas(&s(&e["id_usuario"]))
                .await
                .expect("marcar todas leidas");
        }
        "notificaciones.resolver_por_clave" => {
            let repo = SqliteNotificacionesRepository::new(db.clone());
            repo.resolver_por_clave(&s(&e["clave_dedupe"]))
                .await
                .expect("resolver por clave");
        }
        "mesas.abrir_comanda" => {
            let repo = SqliteMesasRepository::new(db.clone());
            repo.abrir_comanda(AbrirComandaData {
                id_mesa: s(&e["id_mesa"]),
                id_trabajador_o_usuario: None,
                id_reserva: None,
                abierta_por: opt_str(&e["id_usuario_actor"]),
            })
            .await
            .expect("abrir comanda");
        }
        "mesas.set_trabajador_if_null" => {
            let repo = SqliteMesasRepository::new(db.clone());
            repo.comanda_set_trabajador_if_null(
                &s(&e["id_comanda"]),
                opt_str(&e["id_trabajador_o_usuario"]),
            )
            .await
            .expect("set trabajador if null");
        }
        "mesas.abrir_o_retomar" => {
            let repo = SqliteMesasRepository::new(db.clone());
            repo.abrir_o_retomar_comanda(AbrirComandaData {
                id_mesa: s(&e["id_mesa"]),
                id_trabajador_o_usuario: opt_str(&e["id_trabajador_o_usuario"]),
                id_reserva: opt_str(&e["id_reserva"]),
                abierta_por: opt_str(&e["id_usuario_actor"]),
            })
            .await
            .expect("abrir o retomar la mesa");
        }
        "mesas.set_reserva_if_null" => {
            let repo = SqliteMesasRepository::new(db.clone());
            repo.comanda_set_reserva_if_null(&s(&e["id_comanda"]), &s(&e["id_reserva"]))
                .await
                .expect("set reserva if null");
        }
        "mesas.add_linea" => {
            let repo = SqliteMesasRepository::new(db.clone());
            repo.add_linea_comanda(
                &s(&e["id_comanda"]),
                &s(&e["id_producto"]),
                e["cantidad"].as_f64().unwrap(),
                None,
                opt_str(&e["id_usuario_actor"]),
            )
            .await
            .expect("add linea mesa");
        }
        "mesas.remove_one_pending_detalle" => {
            let repo = SqliteMesasRepository::new(db.clone());
            repo.remove_one_pending_detalle(&s(&e["id_comanda"]), &s(&e["id_producto"]))
                .await
                .expect("remove one pending");
        }
        "mesas.delete_detalle" => {
            let repo = SqliteMesasRepository::new(db.clone());
            repo.delete_detalle(&s(&e["id_detalle"])).await.expect("delete detalle");
        }
        "mesas.update_detalle_ingredientes" => {
            let repo = SqliteMesasRepository::new(db.clone());
            // La entrada trae la forma guardada (el JSON), que es lo que se compara con el worker.
            let cambios: Vec<tpv_domain::ingredientes::CambioIngrediente> = opt_str(&e["cambios"])
                .map(|t| serde_json::from_str(&t).expect("cambios en JSON"))
                .unwrap_or_default();
            repo.update_detalle_ingredientes(&s(&e["id_detalle"]), &cambios)
                .await
                .expect("update detalle ingredientes");
        }
        "mesas.update_detalle_nota" => {
            let repo = SqliteMesasRepository::new(db.clone());
            repo.update_detalle_nota(&s(&e["id_detalle"]), opt_str(&e["nota"]))
                .await
                .expect("update detalle nota");
        }
        "mesas.kitchen_set_line_state" => {
            let repo = SqliteMesasRepository::new(db.clone());
            repo.kitchen_set_line_state(
                &s(&e["id_detalle"]),
                &s(&e["id_usuario_cocinero"]),
                tpv_domain::estados::EstadoCocina::desde_texto(&s(&e["estado"])).unwrap(),
            )
            .await
            .expect("kitchen set line state");
        }
        "login.punch" => {
            // Se llama a `exec_punch` (el efecto) y no a `repo.punch`, que antes verifica el PIN:
            // el PIN es autenticación, no forma parte del contrato de replicación. SEC-SESION (9.8):
            // con el turno partido, que puede ir solo (sin `tipo`) y puede rechazarse.
            let conn = db.write().await;
            let r = crate::login::exec_punch(
                &conn,
                &s(&e["id_usuario"]),
                opt_str(&e["tipo"]).as_deref(),
                e["turno_partido"].as_bool(),
            )
            .await;
            como_espera_el_caso(e, r);
        }
        "horarios.copiar_semana" => {
            let repo = SqliteTrabajadoresRepository::new(db.clone());
            repo.copy_semana(
                s(&e["from_monday"]),
                s(&e["to_monday"]),
                e["overwrite"].as_bool().unwrap_or(false),
            )
            .await
            .expect("copiar semana");
        }
        "horarios.marcar_libre" => {
            let repo = SqliteTrabajadoresRepository::new(db.clone());
            repo.marcar_libre(&s(&e["id_trabajador"]), s(&e["fecha"]))
                .await
                .expect("marcar libre");
        }
        "trabajadores.eliminar" => {
            let repo = SqliteTrabajadoresRepository::new(db.clone());
            repo.eliminar_trabajador(&s(&e["id_trabajador"]))
                .await
                .expect("eliminar trabajador");
        }
        "horarios.set_predeterminado_desde_semana" => {
            let repo = SqliteTrabajadoresRepository::new(db.clone());
            repo.set_predeterminado_desde_semana(s(&e["fecha_lunes"]))
                .await
                .expect("predeterminado desde semana");
        }
        "horarios.guardar_asignacion" => {
            let repo = SqliteTrabajadoresRepository::new(db.clone());
            tpv_application::use_cases::trabajadores::guardar_asignacion(
                &repo,
                serde_json::from_value(e.clone()).expect("entrada de horario agrupado"),
            )
            .await
            .expect("guardar los dos tramos");
        }
        "horarios.delete_asignacion" => {
            let repo = SqliteTrabajadoresRepository::new(db.clone());
            repo.delete_asignacion(&s(&e["id_asignacion"]))
                .await
                .expect("delete asignacion");
        }
        // AUD-26: con el usuario que la toca (el de la sesión), como el worker.
        "notificaciones.descartar" => {
            let repo = SqliteNotificacionesRepository::new(db.clone());
            como_espera_el_caso(
                e,
                repo.descartar(&s(&e["id_notificacion"]), &s(&e["id_usuario"])).await,
            );
        }
        "notificaciones.restaurar" => {
            let repo = SqliteNotificacionesRepository::new(db.clone());
            como_espera_el_caso(
                e,
                repo.restaurar(&s(&e["id_notificacion"]), &s(&e["id_usuario"])).await,
            );
        }
        "notificaciones.eliminar" => {
            let repo = SqliteNotificacionesRepository::new(db.clone());
            como_espera_el_caso(
                e,
                repo.eliminar(&s(&e["id_notificacion"]), &s(&e["id_usuario"])).await,
            );
        }
        otro => panic!("comando sin soporte en el harness de contrato: {otro}"),
    }
}

/// Corre un caso: BD nueva, siembra, aplica el comando (que deja su efecto en la BD) y
/// compara/bendice su golden. Cada `#[tokio::test]` generado por `casos_de_contrato!` llama aquí.
async fn correr_caso(nombre: &str) {
    let caso = leer_caso(nombre);
    let (db, _dir) = db_temporal().await;
    sembrar(&db, caso["seed"].as_array().unwrap()).await;
    aplicar_comando(&db, &caso).await;
    let estado = estado_resultante(&db, caso["snapshot"].as_object().unwrap()).await;
    comparar_o_bendecir(nombre, &estado);
}
