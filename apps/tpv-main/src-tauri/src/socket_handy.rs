//! RI-31: servicio de avisos Handy. Su vida pertenece a la aplicación, no a React.
use std::{future::Future, sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex}, time::Duration};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::{sync::{watch, Notify}, time::Instant};
use tpv_application::{error::{AppError, AppResult}, ports::{canal_nube::CanalNube, licensing::PairingService}, use_cases::{autorizacion_guardada::Canal, presencia_handy::{self, AlVolver, PresenciaHandy, PLAZO_PONG_MS}, saludo_socket}};
use tpv_contracts::errors::ErrorCode;
use tpv_contracts::socket_handy::{AvisoSocketHandy, ConexionHandy, EstadoSocketHandy, RechazoHandy};
use tpv_infra_http::websocket::{conectar, Latido};
use tpv_infra_licensing::PairingAdapter;
use crate::{AppState, DeviceMode};

pub(crate) struct HandyNativo {
    presencia: Mutex<PresenciaHandy>,
    orden: watch::Sender<u64>,
    /// El latido de la conexión confirmada. Se guarda con el cerrojo de `presencia` cogido, en el
    /// mismo paso que la confirma: quien ve `Conectada` ve el latido de esa conexión.
    latido: Mutex<Option<Latido>>,
    /// Hay un ping de comprobación esperando su `pong`: los focos que lleguen entretanto no mandan otro.
    comprobando: AtomicBool,
}

/// Un ping de comprobación por mandar: el latido y la conexión a la que pertenece.
struct Comprobacion { latido: Latido, generacion: u64, conexion: u64 }

/// SEC-SESION (9.14) · La presencia pasa a rechazada por el enlace. Devuelve si hay que cortar el
/// socket: no, si ya lo estaba (ya se cortó al rechazarla).
fn rechazar_por_el_enlace(p: &mut PresenciaHandy) -> bool {
    let cortar = p.foto.rechazo != Some(RechazoHandy::Enlace);
    p.rechazar(ErrorCode::EnlaceCaducado);
    cortar
}

/// PERM-CACHE: la autorización guardada sólo vale mientras los avisos llegan, y por la conexión
/// por la que llegan. Cada vez que cambia la foto del socket se le dice cuál es, con el cerrojo de
/// `presencia` todavía cogido: quien vea la foto nueva ya no encuentra lo guardado con la anterior.
fn avisar_del_canal(app: &AppHandle, foto: &EstadoSocketHandy) {
    if let Some(estado) = app.try_state::<AppState>() { estado.canal_de_avisos(Canal::de(foto)); }
}

impl HandyNativo {
    fn nuevo(orden: watch::Sender<u64>) -> Self {
        Self { presencia: Mutex::new(PresenciaHandy::default()), orden, latido: Mutex::new(None), comprobando: AtomicBool::new(false) }
    }

    pub fn estado(&self) -> EstadoSocketHandy {
        self.presencia.lock().unwrap_or_else(|e| e.into_inner()).foto.clone()
    }

    /// La generación de la presencia: el vínculo del equipo. Cambia con `contexto_cambiado` (vincularlo
    /// de nuevo, desvincularlo, cambiar de modo).
    pub fn generacion(&self) -> u64 {
        self.presencia.lock().unwrap_or_else(|e| e.into_inner()).foto.generacion
    }

    fn publicar(&self, app: &AppHandle, generacion: u64, cambio: impl FnOnce(&mut PresenciaHandy)) {
        let mut p = self.presencia.lock().unwrap_or_else(|e| e.into_inner());
        if p.foto.generacion != generacion { return; }
        cambio(&mut p);
        p.foto.revision += 1;
        avisar_del_canal(app, &p.foto);
        let _ = app.emit("handy:estado", p.foto.clone());
    }

    pub fn contexto_cambiado(&self, app: &AppHandle) {
        // Invalida ANTES de despertar: una respuesta anterior ya no puede publicar presencia.
        let mut p = self.presencia.lock().unwrap_or_else(|e| e.into_inner());
        p.activar(None, false);
        p.foto.revision += 1;
        avisar_del_canal(app, &p.foto);
        let _ = app.emit("handy:estado", p.foto.clone());
        self.orden.send_modify(|revision| *revision += 1);
    }

    /// La aplicación vuelve a primer plano, vuelve la red o alguien pulsa «Reintentar».
    ///
    /// INC-20261030-019: una conexión abierta no se corta para comprobarla. Se le manda un ping, y
    /// sólo si no contesta se reconecta. Cada reconexión es un ticket nuevo (la base central), un
    /// saludo con el `TenantHub` y, en la interfaz, releerlo todo.
    pub fn reintentar(&self, app: &AppHandle, forzar: bool) {
        let Some(Comprobacion { mut latido, generacion, conexion }) = self.decidir_al_volver(forzar) else { return; };
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let viva = latido.comprobar(Duration::from_millis(PLAZO_PONG_MS)).await;
            let runtime = app.state::<HandyNativo>();
            if !viva && runtime.cortar_si_es(generacion, conexion) {
                tracing::warn!(target: "tpv::handy", "el socket de avisos no contestó al volver a primer plano");
            }
            runtime.comprobando.store(false, Ordering::Release);
        });
    }

    /// Decide qué hacer al volver y, si toca reconectar, lo ordena. Devuelve el ping de
    /// comprobación que queda por mandar, si lo hay.
    ///
    /// La decisión y la orden van con el cerrojo de `presencia` cogido. Una conexión sólo se
    /// confirma con ese cerrojo, así que entre mirar el estado y ordenar no puede abrirse otra:
    /// la orden no dice a qué conexión va, y cortaría la nueva.
    fn decidir_al_volver(&self, forzar: bool) -> Option<Comprobacion> {
        let p = self.presencia.lock().unwrap_or_else(|e| e.into_inner());
        let latido = self.latido.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let edad = latido.as_ref().map(|l| l.edad_ultimo_pong().as_millis() as u64);
        match (p.al_volver(forzar, edad), latido) {
            (AlVolver::Nada, _) => None,
            (AlVolver::Comprobar, Some(latido)) => {
                if self.comprobando.swap(true, Ordering::AcqRel) { return None; }
                Some(Comprobacion { latido, generacion: p.foto.generacion, conexion: p.foto.conexion })
            }
            (AlVolver::Comprobar, None) | (AlVolver::Reconectar, _) => {
                self.orden.send_modify(|revision| *revision += 1);
                None
            }
        }
    }

    /// SEC-SESION (9.14) · La nube dice que el enlace para trabajar de este equipo ha caducado. La
    /// presencia pasa a «rechazada por el enlace» —`AppBoot` pinta la espera con «Vincular de nuevo»,
    /// a pantalla entera o encima de la aplicación— y se corta el socket vivo, que con el enlace
    /// caducado no tiene que seguir abierto: al reconectar, la nube rechaza el ticket con el mismo
    /// código y la presencia se queda ahí, sin reintentar sola, hasta que lo vuelvan a vincular.
    ///
    /// Si ya estaba rechazada por el enlace no se vuelve a cortar: cada petición rechazada pediría
    /// otro ticket. `vinculo` es la generación con la que SALIÓ la petición rechazada: si entretanto
    /// lo han vuelto a vincular (otra generación), lo que llega tarde del vínculo de antes no toca nada
    /// del nuevo, ni su presencia ni su socket.
    pub fn enlace_caducado(&self, app: &AppHandle, vinculo: u64) -> bool {
        let mut cortar = false;
        // `publicar` no hace nada si la presencia ya es de otro vínculo, y `rechazar_el_enlace` lo
        // vuelve a mirar con el cerrojo cogido.
        self.publicar(app, vinculo, |p| cortar = self.rechazar_el_enlace(p, vinculo));
        cortar
    }

    /// Con el cerrojo de `presencia` cogido: si la presencia sigue siendo del vínculo con el que salió
    /// la petición rechazada, la rechaza por el enlace y, si no lo estaba ya, da la orden de cortar el
    /// socket. La orden va con el cerrojo cogido, como en `decidir_al_volver`: no puede llegarle a la
    /// conexión de otro vínculo. Devuelve si ha cortado.
    fn rechazar_el_enlace(&self, p: &mut PresenciaHandy, vinculo: u64) -> bool {
        if p.foto.generacion != vinculo { return false; }
        let cortar = rechazar_por_el_enlace(p);
        if cortar { self.orden.send_modify(|revision| *revision += 1); }
        cortar
    }

    /// El ping de una comprobación no ha vuelto: corta esa conexión, y sólo ésa. Si entretanto se
    /// cayó o se sustituyó ya hay otra en marcha, y cortarla sería empezar de nuevo. Con el
    /// cerrojo cogido, por lo mismo que en `decidir_al_volver`.
    fn cortar_si_es(&self, generacion: u64, conexion: u64) -> bool {
        let p = self.presencia.lock().unwrap_or_else(|e| e.into_inner());
        if !p.es_la_conexion(generacion, conexion) { return false; }
        self.orden.send_modify(|revision| *revision += 1);
        true
    }
}

/// La gracia vence también mientras se espera el ticket, TLS o el backoff; ningún fetch la alarga.
async fn vigilada<F: Future>(app: &AppHandle, generacion: u64, orden: &mut watch::Receiver<u64>, inicio: Instant, operacion: F) -> Option<F::Output> {
    tokio::pin!(operacion);
    loop {
        let runtime = app.state::<HandyNativo>();
        let gracia = runtime.presencia.lock().unwrap_or_else(|e| e.into_inner()).espera_gracia(inicio.elapsed().as_millis() as u64);
        tokio::select! {
            biased;
            _ = orden.changed() => return None,
            resultado = &mut operacion => return Some(resultado),
            _ = tokio::time::sleep(Duration::from_millis(gracia.unwrap_or(60_000))), if gracia.is_some() => {
                runtime.publicar(app, generacion, |p| { p.vencer_gracia(inicio.elapsed().as_millis() as u64); });
            }
        }
    }
}

async fn sesion(app: &AppHandle, nube: &PairingAdapter, generacion: u64) -> AppResult<()> {
    let ticket = nube.tpv_server_post_json("handy", "/v1/ws/ticket", json!({})).await?;
    let ticket = ticket.get("ticket").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(|| AppError::external("Respuesta sin ticket"))?;
    let mut canal = conectar(ticket, Arc::new(Notify::new())).await?;
    saludo_socket::saludar(&mut canal, |nonce| nube.firmar_hello("handy", nonce), "handy", false).await?;
    let fin = Instant::now() + Duration::from_secs(20);
    loop {
        let espera = fin.saturating_duration_since(Instant::now());
        if espera.is_zero() { return Err(AppError::external("La nube no confirmó la presencia de la Main")); }
        let m = canal.recibir(espera).await?.ok_or_else(|| AppError::external("La nube no confirmó la presencia de la Main"))?;
        if m.get("type").and_then(Value::as_str) == Some("main_status") {
            let (online, volcando) = presencia_handy::estado_main(&m)?;
            let runtime = app.state::<HandyNativo>();
            runtime.publicar(app, generacion, |p| {
                p.confirmar(online, volcando);
                *runtime.latido.lock().unwrap_or_else(|e| e.into_inner()) = Some(canal.latido());
            });
            break;
        }
        if m.get("type").and_then(Value::as_str) == Some("error") { return Err(AppError::external("La nube rechazó la conexión")); }
    }
    loop {
        let Some(m) = canal.recibir(Duration::from_secs(60)).await? else { continue; };
        let runtime = app.state::<HandyNativo>();
        let mut p = runtime.presencia.lock().unwrap_or_else(|e| e.into_inner());
        if p.foto.generacion != generacion { return Ok(()); }
        let anterior = (p.foto.main_online, p.foto.volcando);
        if let Some(cambio) = p.atender(m)? {
            // PERM-CACHE: antes de avisar a la pantalla, que relee sus permisos al enterarse.
            if let Some(estado) = app.try_state::<AppState>() { estado.aviso_de_cambio(&cambio); }
            let _ = app.emit("handy:cambio", AvisoSocketHandy { generacion, cambio });
        } else if anterior != (p.foto.main_online, p.foto.volcando) {
            p.foto.revision += 1;
            let _ = app.emit("handy:estado", p.foto.clone());
        }
    }
}

pub(crate) fn arrancar(app: AppHandle) {
    let (orden, mut cambios) = watch::channel(0);
    app.manage(HandyNativo::nuevo(orden));
    tauri::async_runtime::spawn(async move {
        let inicio = Instant::now();
        let mut retardo = 3u64;
        loop {
            cambios.borrow_and_update();
            let runtime = app.state::<HandyNativo>();
            let generacion = runtime.estado().generacion;
            let handy = *app.state::<AppState>().mode.lock().await == Some(DeviceMode::Handy);
            let nube = app.path().app_data_dir().ok().map(PairingAdapter::new);
            let tenant = if handy { nube.as_ref().and_then(|n| n.handy_get_tenant().ok().flatten()).filter(|t| !t.is_empty()) } else { None };
            if runtime.estado().generacion != generacion { continue; }
            runtime.publicar(&app, generacion, |p| {
                p.foto.tenant_id = tenant.clone();
                p.foto.estado = if !handy { ConexionHandy::Pausada } else if tenant.is_none() { ConexionHandy::SinIdentidad } else { ConexionHandy::Conectando };
            });
            if !handy || tenant.is_none() {
                let _ = vigilada(&app, generacion, &mut cambios, inicio, tokio::time::sleep(Duration::from_secs(60))).await;
                retardo = 3;
                continue;
            }
            let Some(nube) = nube else { continue; };
            let resultado = vigilada(&app, generacion, &mut cambios, inicio, sesion(&app, &nube, generacion)).await;
            let mut espera = retardo;
            match resultado {
                None => {
                    runtime.publicar(&app, generacion, |p| p.desconectar(inicio.elapsed().as_millis() as u64));
                    retardo = 3;
                    continue;
                }
                Some(Ok(())) => { retardo = 3; }
                Some(Err(e)) => {
                    let estuvo_conectada = runtime.estado().estado == ConexionHandy::Conectada;
                    let mut rechazo = false;
                    runtime.publicar(&app, generacion, |p| {
                        rechazo = p.rechazar(e.code());
                        if !rechazo { p.desconectar(inicio.elapsed().as_millis() as u64); }
                    });
                    // SEC-SESION (9.14): el ticket no sale por `CloudClient`; con el enlace caducado,
                    // el shell se entera igual (cierra la sesión y olvida la autorización).
                    crate::si_caduco_el_enlace(&app, &e, Some(generacion)).await;
                    tracing::warn!(target: "tpv::handy", codigo = ?e.code(), "se interrumpió el socket de avisos");
                    if rechazo { espera = 300; }
                    else {
                        if estuvo_conectada { retardo = 3; }
                        espera = retardo;
                        retardo = (retardo * 2).min(30);
                    }
                }
            }
            let jitter = u64::from(rand::random::<u16>()) % 1000;
            if vigilada(&app, generacion, &mut cambios, inicio, tokio::time::sleep(Duration::from_millis(espera * 1000 + jitter))).await.is_none() { retardo = 3; }
        }
    });
}

/// SEC-SESION (9.14) · Ver `HandyNativo::enlace_caducado`.
pub(crate) fn enlace_caducado(app: &AppHandle, vinculo: u64) {
    if let Some(runtime) = app.try_state::<HandyNativo>() { runtime.enlace_caducado(app, vinculo); }
}

/// SEC-SESION · El vínculo del equipo ahora (la generación de la presencia), para que cada petición a
/// la nube lo apunte al salir (`CloudClient::con_el_vinculo`). Sin el servicio de la Handy, `None`.
pub(crate) fn vinculo(app: &AppHandle) -> Option<u64> {
    app.try_state::<HandyNativo>().map(|runtime| runtime.generacion())
}

pub(crate) fn contexto_cambiado(app: &AppHandle) {
    if let Some(runtime) = app.try_state::<HandyNativo>() { runtime.contexto_cambiado(app); }
    // La Main comprueba el modo al despertar y sale de su sesión sin interrumpir transacciones.
    if let Some(runtime) = app.try_state::<crate::replicacion::SyncNativo>() { runtime.reintentar(); }
}

#[cfg(test)]
mod tests {
    //! Quién ordena reconectar y a qué conexión. La orden es un contador sin destinatario: lo que
    //! se vigila es que sólo se dé con la conexión que se miraba todavía abierta.
    use super::*;
    use tpv_contracts::errors::ErrorCode;

    fn servicio() -> (HandyNativo, watch::Receiver<u64>) {
        let (orden, ordenes) = watch::channel(0);
        (HandyNativo::nuevo(orden), ordenes)
    }

    /// Deja el servicio con una conexión confirmada y dice cuál es.
    fn conectar(servicio: &HandyNativo) -> (u64, u64) {
        let mut p = servicio.presencia.lock().unwrap();
        p.activar(Some("negocio-a".into()), true);
        p.confirmar(true, false);
        (p.foto.generacion, p.foto.conexion)
    }

    /// ¿Se ha dado una orden desde la última vez que se miró?
    fn ordenado(ordenes: &mut watch::Receiver<u64>) -> bool {
        let hay = ordenes.has_changed().unwrap();
        ordenes.borrow_and_update();
        hay
    }

    #[test]
    fn un_ping_sin_respuesta_corta_la_conexion_que_se_comprobaba() {
        let (servicio, mut ordenes) = servicio();
        let (generacion, conexion) = conectar(&servicio);
        assert!(servicio.cortar_si_es(generacion, conexion));
        assert!(ordenado(&mut ordenes));
    }

    #[test]
    fn un_ping_sin_respuesta_no_corta_la_conexion_que_sustituyo_a_la_suya() {
        let (servicio, mut ordenes) = servicio();
        let (generacion, conexion) = conectar(&servicio);
        // Alguien pulsó «Reintentar» mientras se esperaba el pong: ya hay otra conexión abierta.
        servicio.presencia.lock().unwrap().confirmar(true, false);
        assert!(!servicio.cortar_si_es(generacion, conexion));
        assert!(!ordenado(&mut ordenes), "la conexión nueva no se toca");
        // Tampoco si la suya se cayó sola y ya se está reconectando.
        servicio.presencia.lock().unwrap().desconectar(0);
        assert!(!servicio.cortar_si_es(generacion, conexion + 1));
        assert!(!ordenado(&mut ordenes));
    }

    #[test]
    fn volver_sin_conexion_ordena_reconectar_y_con_un_rechazo_solo_el_boton() {
        let (servicio, mut ordenes) = servicio();
        // Sin conexión abierta no hay nada que comprobar: se intenta ya.
        assert!(servicio.decidir_al_volver(false).is_none());
        assert!(ordenado(&mut ordenes));
        // Conectada pero sin latido que mirar: tampoco se puede comprobar.
        conectar(&servicio);
        assert!(servicio.decidir_al_volver(false).is_none());
        assert!(ordenado(&mut ordenes));
        // Un rechazo no se reintenta por volver a primer plano…
        assert!(servicio.presencia.lock().unwrap().rechazar(ErrorCode::DeviceRevoked));
        assert!(servicio.decidir_al_volver(false).is_none());
        assert!(!ordenado(&mut ordenes));
        // …pero sí con el botón.
        assert!(servicio.decidir_al_volver(true).is_none());
        assert!(ordenado(&mut ordenes));
    }

    /// SEC-SESION (9.14): con el enlace caducado, la presencia pasa a «rechazada por el enlace» y el
    /// socket vivo se corta una vez, no en cada petición rechazada. Volver a primer plano no lo
    /// reintenta; «Reintentar» sí (y la nube volverá a rechazar el ticket hasta que lo vinculen).
    #[test]
    fn un_enlace_caducado_rechaza_la_presencia_y_corta_el_socket_una_vez() {
        let (servicio, mut ordenes) = servicio();
        conectar(&servicio);
        {
            let mut p = servicio.presencia.lock().unwrap();
            assert!(rechazar_por_el_enlace(&mut p), "conectada: hay que cortar");
            assert_eq!(p.foto.estado, ConexionHandy::Rechazada);
            assert_eq!(p.foto.rechazo, Some(RechazoHandy::Enlace));
            assert_eq!(p.foto.main_online, None);
            assert!(!rechazar_por_el_enlace(&mut p), "ya rechazada por el enlace: no se vuelve a cortar");
        }
        assert!(!ordenado(&mut ordenes));
        assert!(servicio.decidir_al_volver(false).is_none());
        assert!(!ordenado(&mut ordenes), "volver a primer plano no reintenta un rechazo");
        assert!(servicio.decidir_al_volver(true).is_none());
        assert!(ordenado(&mut ordenes));
        // Rechazada por otra cosa, el enlace sí corta.
        let mut p = PresenciaHandy::default();
        p.activar(Some("negocio-a".into()), true);
        p.rechazar(ErrorCode::DeviceRevoked);
        assert!(rechazar_por_el_enlace(&mut p));
    }

    /// Una petición del vínculo de antes, que tardaba, trae `enlace_caducado` cuando el equipo ya está
    /// vinculado de nuevo y conectado: no rechaza la presencia del vínculo nuevo ni le corta el socket.
    /// La del vínculo de ahora, sí (y una sola vez).
    #[test]
    fn un_enlace_caducado_tardio_del_vinculo_de_antes_no_toca_el_nuevo() {
        let (servicio, mut ordenes) = servicio();
        let (de_antes, _) = conectar(&servicio);
        // Lo vinculan de nuevo (`contexto_cambiado` cambia la generación) y conecta.
        let (de_ahora, conexion) = conectar(&servicio);
        assert_ne!(de_antes, de_ahora);
        assert_eq!(servicio.generacion(), de_ahora);
        ordenado(&mut ordenes);

        {
            let mut p = servicio.presencia.lock().unwrap();
            assert!(!servicio.rechazar_el_enlace(&mut p, de_antes));
            assert!(p.es_la_conexion(de_ahora, conexion), "sigue conectado");
            assert_eq!(p.foto.rechazo, None);
        }
        assert!(!ordenado(&mut ordenes), "su socket no se corta");

        {
            let mut p = servicio.presencia.lock().unwrap();
            assert!(servicio.rechazar_el_enlace(&mut p, de_ahora));
            assert_eq!(p.foto.rechazo, Some(RechazoHandy::Enlace));
        }
        assert!(ordenado(&mut ordenes), "el del vínculo de ahora sí se corta");
        let mut p = servicio.presencia.lock().unwrap();
        assert!(!servicio.rechazar_el_enlace(&mut p, de_ahora), "y una vez: ya estaba rechazado");
        drop(p);
        assert!(!ordenado(&mut ordenes));
    }

    /// `enlace_caducado` rechaza con el vínculo con el que salió la petición, no con el de ahora.
    #[test]
    fn el_enlace_caducado_publica_con_el_vinculo_de_la_peticion() {
        let fuente = include_str!("socket_handy.rs");
        let cuerpo = fuente.split("pub fn enlace_caducado(&self, app: &AppHandle, vinculo: u64)").nth(1).unwrap().split("\n    }").next().unwrap();
        assert!(cuerpo.contains("self.publicar(app, vinculo, |p| cortar = self.rechazar_el_enlace(p, vinculo))"), "{cuerpo}");
        assert!(!cuerpo.contains("estado().generacion"), "nunca con la generación de ahora: {cuerpo}");
    }

    /// Y la nube lo dice también al pedir el ticket: el bucle lo clasifica igual (`rechazar`).
    #[test]
    fn el_ticket_rechazado_por_el_enlace_deja_la_presencia_rechazada() {
        let (servicio, _) = servicio();
        let mut p = servicio.presencia.lock().unwrap();
        p.activar(Some("negocio-a".into()), true);
        assert!(p.rechazar(ErrorCode::EnlaceCaducado), "es un rechazo, no un fallo de red: espera larga");
        assert_eq!(p.foto.rechazo, Some(RechazoHandy::Enlace));
    }

    #[test]
    fn volver_y_recuperar_el_foco_a_la_vez_no_cortan_el_intento_en_marcha() {
        let (servicio, mut ordenes) = servicio();
        servicio.presencia.lock().unwrap().activar(Some("negocio-a".into()), true);
        // Android manda los dos avisos juntos: ninguno de los dos corta el intento que hay.
        for _ in 0..2 {
            assert!(servicio.decidir_al_volver(false).is_none());
            assert!(!ordenado(&mut ordenes), "un aviso automático no cancela el intento en marcha");
        }
        // «Reintentar» sí: lo corta y empieza otro.
        assert!(servicio.decidir_al_volver(true).is_none());
        assert!(ordenado(&mut ordenes));
    }
}
