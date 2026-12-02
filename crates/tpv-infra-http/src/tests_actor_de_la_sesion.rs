//! SEC-SESION: la Handy no le dice a la nube quién es. Quién abre la comanda, añade la línea,
//! cocina, ajusta el stock o finaliza la tarea, y de quién son «mis» notificaciones y «mis» tareas,
//! lo saca la nube de la sesión personal con la que sale la petición. Si la Handy siguiera mandando
//! el actor en el cuerpo, en la query o en el camino, una Handy manipulada podría firmar a nombre
//! de otra persona o leer lo suyo.
//!
//! Un servidor local hace de nube: recibe cada petición de verdad (firmada con una firma ficticia,
//! sin la identidad del equipo) y el test mira su línea (método, camino y query) y su cuerpo. A los
//! repositorios se les pasa como actor el id de OTRA persona: si viajara, saldría en la petición.

use std::future::Future;
use std::sync::Arc;

use serde_json::{json, Value as JsonValue};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use tpv_application::error::AppResult;
use tpv_application::ports::cuentas::{AnularPagoArgs, CuentasRepository};
use tpv_application::ports::inventario::InventarioRepository;
use tpv_application::ports::login::TokenSesionPersonal;
use tpv_application::ports::mesas::MesasRepository;
use tpv_application::ports::notificaciones::NotificacionesRepository;
use tpv_application::ports::tareas::TareasRepository;
use tpv_application::ports::trabajadores::TrabajadoresRepository;
use tpv_application::ports::venta_rapida::VentaRapidaRepository;
use tpv_domain::estados::EstadoCocina;
use tpv_domain::inventario::{AjusteLote, AjusteSuelto, LoteNuevo, ProductoUpsert};
use tpv_domain::mesas::AbrirComandaData;
use tpv_domain::trabajadores::TrabajadorCambios;

use crate::cuentas::HttpCuentasRepository;
use crate::inventario::HttpInventarioRepository;
use crate::mesas::HttpMesasRepository;
use crate::notificaciones::HttpNotificacionesRepository;
use crate::tareas::HttpTareasRepository;
use crate::trabajadores::HttpTrabajadoresRepository;
use crate::venta_rapida::HttpVentaRapidaRepository;
use crate::{CloudClient, CredencialCompartida, CredencialPersonal};

/// El id de otra persona, que es lo que pasa a los repositorios como actor.
const OTRA: &str = "id-de-otra-persona";
/// El token de la sesión personal de quien usa la Handy (Ana).
const TOKEN: &str = "token-de-la-sesion-de-ana";

/// Los nombres con los que viajaba un actor.
const DE_ACTOR: &[&str] = &[
    "id_usuario",
    "id_trabajador",
    "id_trabajador_o_usuario",
    "id_usuario_cocinero",
    "usuario",
    "trabajador",
];

/// Una petición tal como llega a la nube.
struct Recibida {
    /// `MÉTODO /camino?query HTTP/1.1`.
    linea: String,
    /// Las cabeceras, en crudo.
    cabeceras: String,
    cuerpo: String,
}

impl Recibida {
    fn json(&self) -> JsonValue {
        serde_json::from_str(&self.cuerpo).unwrap_or_else(|_| panic!("{}: el cuerpo no es JSON", self.linea))
    }

    /// Los nombres del primer nivel del cuerpo, ordenados.
    fn claves(&self) -> Vec<String> {
        let mut v: Vec<String> = self.json().as_object().expect("un objeto").keys().cloned().collect();
        v.sort();
        v
    }

    /// Ni el camino, ni la query, ni el cuerpo llevan a la otra persona ni un nombre de actor.
    fn sin_actor(&self) -> &Self {
        self.sin_actor_salvo(&[])
    }

    /// Lo mismo, dejando pasar los `permitidos` (un destinatario, que no es quien pide).
    fn sin_actor_salvo(&self, permitidos: &[&str]) -> &Self {
        assert!(!self.linea.contains(OTRA), "{}: el actor viaja en la URL", self.linea);
        assert!(!self.cuerpo.contains(OTRA), "{}: el actor viaja en el cuerpo: {}", self.linea, self.cuerpo);
        let query = self.linea.split_once('?').map(|(_, q)| q).unwrap_or_default();
        for nombre in DE_ACTOR.iter().filter(|n| !permitidos.contains(n)) {
            assert!(
                !query.split(['&', ' ']).any(|par| par.split('=').next() == Some(nombre)),
                "{}: `{nombre}` en la query",
                self.linea
            );
            if !self.cuerpo.is_empty() {
                assert!(self.json().get(nombre).is_none(), "{}: `{nombre}` en el cuerpo: {}", self.linea, self.cuerpo);
            }
        }
        self
    }
}

async fn leer(socket: &mut TcpStream) -> Recibida {
    let mut leido = Vec::new();
    let mut buf = [0u8; 4096];
    let fin_cabeceras = loop {
        let n = socket.read(&mut buf).await.unwrap();
        assert!(n > 0, "la conexión se cerró a mitad de las cabeceras");
        leido.extend_from_slice(&buf[..n]);
        if let Some(i) = leido.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
    };
    let texto = String::from_utf8(leido[..fin_cabeceras].to_vec()).unwrap();
    let (linea, cabeceras) = texto.split_once("\r\n").unwrap();
    let largo: usize = cabeceras
        .split("\r\n")
        .filter_map(|l| l.split_once(':'))
        .find(|(nombre, _)| nombre.eq_ignore_ascii_case("content-length"))
        .map(|(_, valor)| valor.trim().parse().unwrap())
        .unwrap_or(0);
    while leido.len() < fin_cabeceras + largo {
        let n = socket.read(&mut buf).await.unwrap();
        assert!(n > 0, "la conexión se cerró a mitad del cuerpo");
        leido.extend_from_slice(&buf[..n]);
    }
    Recibida {
        linea: linea.to_string(),
        cabeceras: cabeceras.to_string(),
        cuerpo: String::from_utf8(leido[fin_cabeceras..fin_cabeceras + largo].to_vec()).unwrap(),
    }
}

/// Lo que sale de una llamada a un repositorio de la Handy con la sesión de Ana puesta. La nube
/// contesta 200 con `respuesta`.
async fn lo_que_sale<T, F, Fut>(respuesta: &'static str, llamar: F) -> Recibida
where
    F: FnOnce(Arc<CloudClient>) -> Fut,
    Fut: Future<Output = AppResult<T>>,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let servidor = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let recibida = leer(&mut socket).await;
        let http = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{respuesta}",
            respuesta.len()
        );
        socket.write_all(http.as_bytes()).await.unwrap();
        recibida
    });

    let credencial = CredencialCompartida::default();
    credencial.poner(Some(CredencialPersonal::nueva("ana", TokenSesionPersonal::new(TOKEN))));
    let cliente = Arc::new(CloudClient::de_pruebas_con(base, credencial));
    if llamar(cliente).await.is_err() {
        panic!("la llamada ha fallado con la nube contestando 200 {respuesta}");
    }
    let recibida = servidor.await.unwrap();
    // De ahí saca la nube a la persona: la sesión personal va en cada petición.
    assert!(recibida.cabeceras.contains(TOKEN), "{}: sale sin la sesión personal", recibida.linea);
    recibida
}

#[tokio::test]
async fn las_notificaciones_son_las_de_la_sesion_sin_usuario_en_la_query_ni_en_el_cuerpo() {
    let repo = |c| HttpNotificacionesRepository::new(c);

    let r = lo_que_sale("[]", |c| async move { repo(c).listar(OTRA, true).await }).await;
    assert_eq!(r.sin_actor().linea, "GET /v1/notificaciones?solo_no_leidas=true HTTP/1.1");
    let r = lo_que_sale(r#"{"count":0}"#, |c| async move { repo(c).contar_no_leidas(OTRA).await }).await;
    assert_eq!(r.sin_actor().linea, "GET /v1/notificaciones/count HTTP/1.1");
    let r = lo_que_sale("[]", |c| async move { repo(c).listar_descartadas(OTRA).await }).await;
    assert_eq!(r.sin_actor().linea, "GET /v1/notificaciones/papelera HTTP/1.1");

    let r = lo_que_sale("{}", |c| async move { repo(c).marcar_leida("n1", OTRA).await }).await;
    assert_eq!(r.sin_actor().linea, "POST /v1/notificaciones/n1/leer HTTP/1.1");
    assert_eq!(r.json(), json!({}));
    let r = lo_que_sale(r#"{"marcadas":2}"#, |c| async move { repo(c).marcar_todas_leidas(OTRA).await }).await;
    assert_eq!(r.sin_actor().linea, "POST /v1/notificaciones/leer-todas HTTP/1.1");
    assert_eq!(r.json(), json!({}));
    let r = lo_que_sale("{}", |c| async move { repo(c).descartar("n1", OTRA).await }).await;
    assert_eq!(r.sin_actor().linea, "POST /v1/notificaciones/n1/descartar HTTP/1.1");
    assert_eq!(r.json(), json!({}));
    let r = lo_que_sale("{}", |c| async move { repo(c).restaurar("n1", OTRA).await }).await;
    assert_eq!(r.sin_actor().linea, "POST /v1/notificaciones/n1/restaurar HTTP/1.1");
    assert_eq!(r.json(), json!({}));
    let r = lo_que_sale("{}", |c| async move { repo(c).eliminar("n1", OTRA).await }).await;
    assert_eq!(r.sin_actor().linea, "POST /v1/notificaciones/n1/eliminar HTTP/1.1");
    assert_eq!(r.json(), json!({}));
}

#[tokio::test]
async fn mis_tareas_y_finalizar_la_mia_no_dicen_que_trabajador_soy() {
    let repo = |c| HttpTareasRepository::new(c);

    let r = lo_que_sale("[]", |c| async move { repo(c).get_mis_tareas(OTRA).await }).await;
    assert_eq!(r.sin_actor().linea, "GET /v1/tareas/mias HTTP/1.1");
    let r = lo_que_sale("{}", |c| async move { repo(c).marcar_finalizada("t1", OTRA, OTRA).await }).await;
    assert_eq!(r.sin_actor().linea, "POST /v1/tareas/t1/finalizar HTTP/1.1");
    assert_eq!(r.json(), json!({}));
}

/// RI-28-AUD: finalizar la asignación de otro lleva en el cuerpo sólo al DESTINATARIO
/// (`id_trabajador`, de quién es la asignación); quien la finaliza no viaja: la nube lo saca de la
/// sesión personal, que sí va en la cabecera.
#[tokio::test]
async fn finalizar_la_de_otro_lleva_el_destinatario_y_no_quien_la_finaliza() {
    const DESTINATARIO: &str = "trab-pedro";
    let r = lo_que_sale("{}", |c| async move {
        HttpTareasRepository::new(c).finalizar_asignacion("t1", DESTINATARIO, OTRA).await
    })
    .await;
    assert_eq!(r.sin_actor_salvo(&["id_trabajador"]).linea, "POST /v1/tareas/t1/finalizar-asignacion HTTP/1.1");
    assert_eq!(r.json(), json!({ "id_trabajador": DESTINATARIO }));
}

#[tokio::test]
async fn la_mesa_la_linea_y_la_cocina_no_llevan_quien_lo_hace() {
    let repo = |c| HttpMesasRepository::new(c);
    let abrir = || AbrirComandaData {
        id_mesa: "m1".into(),
        id_trabajador_o_usuario: Some(OTRA.into()),
        id_reserva: Some("r1".into()),
        // RI-28-AUD: quien abre tampoco viaja.
        abierta_por: Some(OTRA.into()),
    };

    let r = lo_que_sale("null", |c| async move { repo(c).abrir_comanda(abrir()).await }).await;
    assert_eq!(r.sin_actor().linea, "POST /v1/mesas/comandas HTTP/1.1");
    assert_eq!(r.json(), json!({ "id_mesa": "m1", "id_reserva": "r1" }));
    let r = lo_que_sale("null", |c| async move { repo(c).abrir_o_retomar_comanda(abrir()).await }).await;
    assert_eq!(r.sin_actor().linea, "POST /v1/mesas/comandas/abrir-o-retomar HTTP/1.1");
    assert_eq!(r.json(), json!({ "id_mesa": "m1", "id_reserva": "r1" }));
    let r = lo_que_sale("true", |c| async move {
        repo(c).comanda_set_trabajador_if_null("c1", Some(OTRA.into())).await
    })
    .await;
    assert_eq!(r.sin_actor().linea, "PUT /v1/mesas/comandas/trabajador-if-null HTTP/1.1");
    assert_eq!(r.json(), json!({ "id_comanda": "c1" }));
    let r = lo_que_sale(r#"{"lineas":[]}"#, |c| async move {
        repo(c).add_linea_comanda("c1", "p1", 2.0, Some(OTRA.into()), Some(OTRA.into())).await
    })
    .await;
    assert_eq!(r.sin_actor().linea, "POST /v1/mesas/lineas HTTP/1.1");
    assert_eq!(r.claves(), ["cantidad", "id_comanda", "id_producto"]);
    let r = lo_que_sale("{}", |c| async move {
        repo(c).kitchen_set_line_state("d1", OTRA, EstadoCocina::Preparado).await
    })
    .await;
    assert_eq!(r.sin_actor().linea, "PUT /v1/mesas/kitchen/line-state HTTP/1.1");
    assert_eq!(r.claves(), ["estado", "id_detalle"]);
}

#[tokio::test]
async fn el_ticket_de_barra_no_lleva_el_trabajador() {
    let r = lo_que_sale(r#"{"id_comanda":"c1"}"#, |c| async move {
        HttpVentaRapidaRepository::new(c).create_comanda_barra(Some(OTRA.into()), true, Some(OTRA.into())).await
    })
    .await;
    assert_eq!(r.sin_actor().linea, "POST /v1/venta-rapida/comandas/barra HTTP/1.1");
    assert_eq!(r.claves(), ["get_or_create", "id_comanda"]);
}

/// RI-28-AUD: la línea de barra tampoco lleva quien la añade (lo pone la nube desde la sesión).
#[tokio::test]
async fn la_linea_de_barra_no_lleva_quien_la_anade() {
    let r = lo_que_sale(r#"{"id_detalle":"d1","precio_unitario":250}"#, |c| async move {
        HttpVentaRapidaRepository::new(c).add_linea_comanda("c1", "p1", 1.0, Some(OTRA.into())).await
    })
    .await;
    assert_eq!(r.sin_actor().linea, "POST /v1/venta-rapida/lineas HTTP/1.1");
    assert_eq!(r.claves(), ["cantidad", "id_comanda", "id_detalle", "id_producto"]);
}

#[tokio::test]
async fn los_lotes_y_los_ajustes_de_stock_no_llevan_quien_los_hace() {
    let repo = |c| HttpInventarioRepository::new(c);

    let r = lo_que_sale("{}", |c| async move {
        let lote = LoteNuevo {
            id: Some("l1".into()),
            id_producto: "p1".into(),
            codigo_lote: "L-1".into(),
            caducidad: None,
            stock_disponible: 3.0,
            fecha_entrada: None,
            coste_unitario: None,
            id_proveedor: None,
            notas: None,
        };
        repo(c).create_lote(OTRA, lote).await
    })
    .await;
    assert_eq!(r.sin_actor().linea, "POST /v1/inventario/lotes HTTP/1.1");
    assert_eq!(r.json()["id_lote"], json!("l1"));

    let r = lo_que_sale("{}", |c| async move {
        let ajuste = AjusteLote { id_lote: "l1".into(), stock_visto: 3.0, stock_nuevo: 2.0, motivo: None };
        repo(c).ajustar_lote(OTRA, ajuste).await
    })
    .await;
    assert_eq!(r.sin_actor().linea, "PATCH /v1/inventario/lotes/l1 HTTP/1.1");
    assert_eq!(r.claves(), ["motivo", "stock_nuevo", "stock_visto"]);

    let r = lo_que_sale("{}", |c| async move {
        let ajuste =
            AjusteSuelto { id_producto: "p1".into(), stock_visto: Some(3.0), stock_nuevo: Some(2.0), motivo: None };
        repo(c).ajustar_stock_suelto(OTRA, ajuste).await
    })
    .await;
    assert_eq!(r.sin_actor().linea, "PATCH /v1/inventario/productos/p1/stock-suelto HTTP/1.1");
    assert_eq!(r.claves(), ["motivo", "stock_nuevo", "stock_visto"]);
}

/// Lo que dependía de los permisos de la persona (conservar el precio, dar de alta existencias) lo
/// decide ahora la nube con los de la sesión: el adaptador ya no lo apaña con los de Rust.
#[tokio::test]
async fn guardar_un_producto_no_decide_por_los_permisos_ni_lleva_el_autor() {
    let producto = || ProductoUpsert {
        id: Some("p1".into()),
        id_categoria: "cat".into(),
        id_proveedor: None,
        nombre: "Hielo".into(),
        precio_venta: None,
        stock_minimo: None,
        unidad_medida: None,
        nombre_imagen: None,
        ruta_imagen: None,
        cantidad_pedido_esperada: None,
        stock_suelto: Some(5.0),
        iva_percent: None,
        ids_alergenos: vec![],
        ids_ingredientes: None,
    };
    // Sin `catalogo.precios` ni `stock.recibir` (lo que antes cambiaba el cuerpo) y con todo.
    for (precios, recibir) in [(false, false), (true, true)] {
        let r = lo_que_sale("{}", |c| async move {
            HttpInventarioRepository::new(c).upsert_producto_autorizado(OTRA, producto(), precios, recibir).await
        })
        .await;
        assert_eq!(r.sin_actor().linea, "POST /v1/inventario/productos HTTP/1.1");
        let cuerpo = r.json();
        assert!(cuerpo.get("conservar_precio").is_none(), "{cuerpo}");
        assert_eq!(cuerpo["stock_suelto"], json!(5.0), "el stock que trae, tenga o no `stock.recibir`");
    }
}

/// El usuario de un trabajador lo deduce la nube del trabajador del camino: con él en el cuerpo se
/// editaba la ficha de uno y el usuario (PIN, correo, rol) de otro.
#[tokio::test]
async fn editar_un_trabajador_no_lleva_su_usuario() {
    let r = lo_que_sale("{}", |c| async move {
        let cambios = TrabajadorCambios {
            id_usuario: OTRA.into(),
            id_rol: "r".into(),
            email: "a@b.es".into(),
            nombre: "Ana".into(),
            apellido: None,
            estado: "Activo".into(),
            dni: None,
            telefono: None,
            puesto: None,
            iban: None,
            numero_seguridad_social: None,
            fecha_inicio_contrato: None,
            fecha_fin_contrato: None,
            pin: None,
            sin_pin: None,
        };
        HttpTrabajadoresRepository::new(c).update_trabajador("t1", cambios).await
    })
    .await;
    // `id_trabajador` es el trabajador que se edita (el del camino), no quien edita.
    assert_eq!(r.sin_actor_salvo(&["id_trabajador"]).linea, "PUT /v1/trabajadores/t1 HTTP/1.1");
    assert_eq!(r.json()["id_trabajador"], json!("t1"));
}

// ── La comprobación, puesta a prueba: si no viera al actor, lo de arriba pasaría sin mirar nada ──

fn recibida(linea: &str, cuerpo: &str) -> Recibida {
    Recibida { linea: linea.into(), cabeceras: String::new(), cuerpo: cuerpo.into() }
}

#[test]
#[should_panic(expected = "`usuario` en la query")]
fn ve_a_la_persona_en_la_query() {
    recibida("GET /v1/notificaciones?usuario=u1&solo_no_leidas=true HTTP/1.1", "").sin_actor();
}

#[test]
#[should_panic(expected = "`trabajador` en la query")]
fn ve_al_trabajador_al_final_de_la_query() {
    recibida("GET /v1/tareas/mias?trabajador=t1 HTTP/1.1", "").sin_actor();
}

#[test]
#[should_panic(expected = "`id_usuario_cocinero` en el cuerpo")]
fn ve_al_actor_en_el_cuerpo_aunque_no_sea_el_id_de_otra() {
    recibida("PUT /v1/mesas/kitchen/line-state HTTP/1.1", r#"{"id_detalle":"d1","id_usuario_cocinero":"u1"}"#).sin_actor();
}

#[test]
#[should_panic(expected = "el actor viaja en la URL")]
fn ve_el_id_de_otra_en_el_camino() {
    recibida(&format!("GET /v1/trabajadores/permisos/{OTRA} HTTP/1.1"), "").sin_actor();
}

#[test]
fn un_destinatario_permitido_no_cuenta_como_actor() {
    recibida("PUT /v1/trabajadores/t1 HTTP/1.1", r#"{"id_trabajador":"t1"}"#).sin_actor_salvo(&["id_trabajador"]);
}

#[tokio::test]
async fn anular_un_cobro_no_lleva_quien_anula() {
    let r = lo_que_sale("{}", |c| async move {
        let args = AnularPagoArgs {
            id_pago: "p1".into(),
            id_usuario: OTRA.into(),
            motivo: "Mesa equivocada".into(),
            clase: Default::default(),
        };
        HttpCuentasRepository::new(c).anular_pago(args).await
    })
    .await;
    assert_eq!(r.sin_actor().linea, "POST /v1/cuentas/pagos/p1/anular HTTP/1.1");
    assert_eq!(r.json(), json!({ "motivo": "Mesa equivocada" }));
}
