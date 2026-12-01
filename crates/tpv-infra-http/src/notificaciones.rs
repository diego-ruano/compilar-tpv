//! Adaptador HTTP de **notificaciones** (dominio `/v1/notificaciones` del worker). Implementa el
//! puerto de lectura/gestión (`NotificacionesRepository`) y el de emisión (`Notifier`) para el
//! modo Handy: sin BD local, todo va por REST a la nube y se propaga por WebSocket.
//!
//! SEC-SESION: las notificaciones son las de la persona de la sesión personal con la que sale la
//! petición (`X-Sesion-Personal`), y es la nube quien la saca de ahí. El `id_usuario` que pasa el
//! puerto (lo necesita la Main, que filtra en su SQLite) no viaja: ni en la query (`?usuario=`) ni
//! en el cuerpo. Con él, cualquier aparato leía y tocaba las de otra persona cambiando el id.

use std::sync::Arc;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{json, Value as JsonValue};

use tpv_application::error::AppResult;
use tpv_application::ports::notificaciones::{NotificacionesRepository, Notifier};
use tpv_contracts::notificaciones::{NoLeidasDto, NotificacionRow};
use tpv_domain::notificaciones::NuevaNotificacion;

use crate::CloudClient;

pub struct HttpNotificacionesRepository {
    client: Arc<CloudClient>,
}

impl HttpNotificacionesRepository {
    pub fn new(client: Arc<CloudClient>) -> Self {
        Self { client }
    }
}

#[derive(Deserialize)]
struct CountResp {
    #[serde(default)]
    count: i64,
    /// Un worker anterior no la manda: sin ella, el aviso de una nueva no sale (no se sabe si lo es).
    #[serde(default)]
    ultima_creada_en: Option<String>,
    /// Ídem: sin él, el aviso decide sólo por la fecha.
    #[serde(default)]
    total: i64,
}

#[derive(Deserialize)]
struct CrearResp {
    id_notificacion: String,
}

#[derive(Deserialize)]
struct MarcarTodasResp {
    #[serde(default)]
    marcadas: i64,
}

#[async_trait]
impl NotificacionesRepository for HttpNotificacionesRepository {
    // SEC-SESION: `_id_usuario` lo pone la sesión personal en la nube (ver el comentario del módulo).
    async fn listar(
        &self,
        _id_usuario: &str,
        solo_no_leidas: bool,
    ) -> AppResult<Vec<NotificacionRow>> {
        self.client
            .get_query(
                "/v1/notificaciones",
                &[("solo_no_leidas", solo_no_leidas.to_string())],
            )
            .await
    }

    async fn contar_no_leidas(&self, _id_usuario: &str) -> AppResult<NoLeidasDto> {
        let r: CountResp = self.client.get_json("/v1/notificaciones/count").await?;
        Ok(NoLeidasDto { count: r.count, total: r.total, ultima_creada_en: r.ultima_creada_en })
    }

    async fn marcar_leida(&self, id_notificacion: &str, _id_usuario: &str) -> AppResult<bool> {
        let _: JsonValue = self
            .client
            .post_json(&format!("/v1/notificaciones/{id_notificacion}/leer"), &json!({}))
            .await?;
        Ok(true)
    }

    async fn marcar_todas_leidas(&self, _id_usuario: &str) -> AppResult<i64> {
        let r: MarcarTodasResp = self
            .client
            .post_json("/v1/notificaciones/leer-todas", &json!({}))
            .await?;
        Ok(r.marcadas)
    }

    // AUD-26 · SEC-SESION: el worker sólo escribe si la notificación va dirigida a la persona de la
    // sesión personal y está en el estado que toca (si no, 404 y `not_found`).
    async fn descartar(&self, id_notificacion: &str, _id_usuario: &str) -> AppResult<bool> {
        let _: JsonValue = self
            .client
            .post_json(&format!("/v1/notificaciones/{id_notificacion}/descartar"), &json!({}))
            .await?;
        Ok(true)
    }

    async fn listar_descartadas(&self, _id_usuario: &str) -> AppResult<Vec<NotificacionRow>> {
        self.client.get_json("/v1/notificaciones/papelera").await
    }

    async fn restaurar(&self, id_notificacion: &str, _id_usuario: &str) -> AppResult<bool> {
        let _: JsonValue = self
            .client
            .post_json(&format!("/v1/notificaciones/{id_notificacion}/restaurar"), &json!({}))
            .await?;
        Ok(true)
    }

    async fn eliminar(&self, id_notificacion: &str, _id_usuario: &str) -> AppResult<bool> {
        let _: JsonValue = self
            .client
            .post_json(&format!("/v1/notificaciones/{id_notificacion}/eliminar"), &json!({}))
            .await?;
        Ok(true)
    }
}

#[async_trait]
impl Notifier for HttpNotificacionesRepository {
    async fn emitir(&self, nueva: NuevaNotificacion) -> AppResult<String> {
        let (destino_tipo, destino_valor) = nueva.destino.to_columns();
        let body = json!({
            "tipo": nueva.tipo,
            "severidad": nueva.severidad.as_str(),
            "titulo": nueva.titulo,
            "cuerpo": nueva.cuerpo,
            "destino_tipo": destino_tipo,
            "destino_valor": destino_valor,
            "accion": nueva.accion,
            "payload": nueva.payload,
            "clave_dedupe": nueva.clave_dedupe,
            "expira_en": nueva.expira_en,
        });
        let r: CrearResp = self.client.post_json("/v1/notificaciones", &body).await?;
        Ok(r.id_notificacion)
    }

    async fn resolver_por_clave(&self, clave_dedupe: &str) -> AppResult<bool> {
        let body = json!({ "clave_dedupe": clave_dedupe });
        let _: JsonValue = self
            .client
            .post_json("/v1/notificaciones/resolver", &body)
            .await?;
        Ok(true)
    }
}
