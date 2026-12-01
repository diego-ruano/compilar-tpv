//! Adaptador HTTP del repositorio de login/auth/fichaje (dominio `/v1/login` del worker).
//!
//! El PIN viaja al worker, que lo verifica server-side (nunca expone el hash). Por eso las
//! operaciones gruesas del puerto encajan 1:1 con los endpoints del worker.

use std::sync::Arc;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::json;

use tpv_application::error::AppResult;
use tpv_application::ports::login::{LoginConcedido, LoginRepository, TokenSesionPersonal};
use tpv_contracts::login::{LoginOk, PunchStatus, SetupPendiente, UserListItem};

use crate::CloudClient;

/// SEC-SESION · La respuesta de `POST /v1/login/login`: los datos de la sesión (`LoginOk`, que ve la
/// pantalla) y, aparte, la sesión personal que la nube acaba de abrir. Es una estructura propia, y
/// no un campo de `LoginOk`, porque el token no puede llegar a un DTO que cruza a la webview.
///
/// Sin `Debug`: lleva el token.
#[derive(Deserialize)]
struct RespuestaLogin {
    #[serde(flatten)]
    ok: LoginOk,
    #[serde(default)]
    sesion_personal: Option<SesionPersonalDeLaNube>,
}

#[derive(Deserialize)]
struct SesionPersonalDeLaNube {
    token: String,
}

impl RespuestaLogin {
    fn concedido(self) -> LoginConcedido {
        LoginConcedido {
            ok: self.ok,
            // Un token vacío no es una sesión: sin él, la nube contestará `sesion_caducada`.
            sesion_personal: self
                .sesion_personal
                .map(|s| s.token)
                .filter(|t| !t.is_empty())
                .map(TokenSesionPersonal::new),
        }
    }
}

pub struct HttpLoginRepository {
    client: Arc<CloudClient>,
}

impl HttpLoginRepository {
    pub fn new(client: Arc<CloudClient>) -> Self {
        Self { client }
    }
}

#[async_trait]
impl LoginRepository for HttpLoginRepository {
    async fn list_login_users(&self) -> AppResult<Vec<UserListItem>> {
        self.client.get_json("/v1/login/users").await
    }

    /// El Handy nunca hace el setup inicial: es cosa de la Main, que es donde vive el admin del
    /// negocio. Para el arranque del Handy la respuesta es siempre "no hay nada pendiente", y así
    /// la primera pantalla es el login sin preguntar a la nube.
    async fn setup_pendiente(&self) -> AppResult<SetupPendiente> {
        Ok(SetupPendiente {
            pendiente: false,
            // El Handy no tiene BD que perder: su recuperación es que la Main recupere la suya.
            requiere_recuperacion: false,
            id_usuario: None,
            nombre: None,
        })
    }

    async fn get_today_punch_status(&self, id_usuario: &str) -> AppResult<PunchStatus> {
        self.client
            .get_json(&format!("/v1/login/{id_usuario}/punch-status"))
            .await
    }

    /// SEC-SESION: la nube abre aquí la sesión personal y la devuelve con el login. No se guarda en
    /// el cliente: la pone el comando con la sesión, y sólo si el login termina bien (RI-83).
    async fn login(&self, id_usuario: &str, pin: &str) -> AppResult<LoginConcedido> {
        let respuesta: RespuestaLogin = self
            .client
            .post_json("/v1/login/login", &json!({ "id_usuario": id_usuario, "pin": pin }))
            .await?;
        Ok(respuesta.concedido())
    }

    async fn cerrar_sesion_personal(&self, token: &TokenSesionPersonal) -> AppResult<()> {
        self.client.cerrar_sesion_personal(token).await
    }

    // REV-06: `complete_initial_setup` NO se implementa aquí, y su ausencia es la corrección.
    // Mandaba el PIN a `/v1/login/complete-initial-setup`, que lo verificaba sin el bloqueo por
    // intentos de LOGIN-01 y sin mirar `Requiere_Setup`: un PIN de cuatro cifras, diez mil
    // combinaciones y ningún freno, y al acertar se le cambiaban PIN y correo a cualquier usuario
    // activo, administrador incluido. No tapaba ningún hueco real —la pantalla nunca rellenaba el
    // `pin_actual` que la ruta exigía, así que devolvía un 400— y no puede taparlo: una Handy no
    // llega a este flujo, porque una Main con el setup pendiente no pasa de su propia pantalla de
    // setup y por tanto no puede vincular ninguna Handy. Hereda el rechazo del puerto.

    /// SEC-SESION (9.8): el turno partido va en el mismo `POST /v1/login/punch`, con el PIN; sin
    /// `tipo`, sólo cambia la casilla. Ya no hay `/v1/login/turno-partido`.
    async fn punch(
        &self,
        id_usuario: &str,
        pin: &str,
        tipo: Option<&str>,
        turno_partido: Option<bool>,
    ) -> AppResult<PunchStatus> {
        self.client
            .post_json("/v1/login/punch", &cuerpo_del_fichaje(id_usuario, pin, tipo, turno_partido))
            .await
    }
}

/// El cuerpo de `POST /v1/login/punch`. Sin fecha ni hora: las pone el worker con el reloj de este
/// equipo (`X-Client-Now`, que el transporte pone en todas las peticiones). Viajaron aquí y nadie
/// las leía.
fn cuerpo_del_fichaje(
    id_usuario: &str,
    pin: &str,
    tipo: Option<&str>,
    turno_partido: Option<bool>,
) -> serde_json::Value {
    json!({
        "id_usuario": id_usuario,
        "pin": pin,
        "tipo": tipo,
        "turno_partido": turno_partido,
    })
}

#[cfg(test)]
mod tests {
    //! REV-06: la Handy no elige el PIN inicial de nadie.

    use super::*;
    use tpv_application::ports::login::LoginRepository;

    #[tokio::test]
    async fn la_handy_no_completa_el_setup_inicial() {
        // La base apunta a un host que no existe: si esto saliera a la red, el error sería de red y
        // no el del puerto. Que falle sin moverse es justamente lo que se comprueba.
        let cliente = CloudClient::new("http://127.0.0.1:1", std::env::temp_dir(), Default::default()).unwrap();
        let repo = HttpLoginRepository::new(Arc::new(cliente));

        let e = repo
            .complete_initial_setup("admin", "4321")
            .await
            .expect_err("tiene que rechazarlo");

        let texto = format!("{e:?}");
        assert!(texto.contains("TPV principal"), "mensaje inesperado: {texto}");
    }

    /// SEC-SESION: el token de la sesión personal se lee aparte de `LoginOk`, que es lo que cruza a
    /// la webview; sin él (un worker que no lo manda), el login entra sin sesión personal.
    #[test]
    fn la_sesion_personal_se_lee_aparte_de_lo_que_ve_la_pantalla() {
        let ok = r#""id_usuario":"u1","id_trabajador":null,"nombre":"Ana","apellido":null,"rol":"Camarero","email":"","requiere_setup":0,"enlace_hasta_ms":1764590400000"#;

        let r: RespuestaLogin = serde_json::from_str(&format!(r#"{{{ok},"sesion_personal":{{"token":"abc"}}}}"#)).unwrap();
        let concedido = r.concedido();
        assert_eq!(concedido.ok.id_usuario, "u1");
        assert_eq!(concedido.ok.enlace_hasta_ms, Some(1_764_590_400_000));
        assert_eq!(concedido.sesion_personal, Some(TokenSesionPersonal::new("abc")));
        let a_la_pantalla = serde_json::to_string(&concedido.ok).unwrap();
        assert!(!a_la_pantalla.contains("abc") && !a_la_pantalla.contains("sesion_personal"), "{a_la_pantalla}");

        let r: RespuestaLogin = serde_json::from_str(&format!("{{{ok}}}")).unwrap();
        assert_eq!(r.concedido().sesion_personal, None);
        let r: RespuestaLogin = serde_json::from_str(&format!(r#"{{{ok},"sesion_personal":{{"token":""}}}}"#)).unwrap();
        assert_eq!(r.concedido().sesion_personal, None, "un token vacío no es una sesión");
    }

    /// SEC-SESION (9.8): el turno partido va en el cuerpo del fichaje, con el PIN; sin fichaje, el
    /// `tipo` va vacío y la nube sólo cambia la casilla.
    #[test]
    fn el_turno_partido_viaja_en_el_fichaje() {
        assert_eq!(
            cuerpo_del_fichaje("u1", "1234", Some("entrada"), Some(true)),
            json!({ "id_usuario": "u1", "pin": "1234", "tipo": "entrada", "turno_partido": true })
        );
        assert_eq!(
            cuerpo_del_fichaje("u1", "1234", None, Some(false)),
            json!({ "id_usuario": "u1", "pin": "1234", "tipo": null, "turno_partido": false })
        );
        assert_eq!(
            cuerpo_del_fichaje("u1", "", Some("salida"), None),
            json!({ "id_usuario": "u1", "pin": "", "tipo": "salida", "turno_partido": null })
        );
    }
}
