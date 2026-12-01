//! La Handy consulta las concesiones vigentes; su edición sólo existe en la Main.
use std::sync::Arc;
use async_trait::async_trait;
use tpv_application::{error::{AppError, AppResult}, ports::permisos::PermisosRepository};
use tpv_contracts::errors::ErrorCode;
use tpv_contracts::permisos::{AutorizacionUsuario, RolPermisos};
use crate::CloudClient;
pub struct HttpPermisosRepository { client: Arc<CloudClient> }
impl HttpPermisosRepository { pub fn new(client: Arc<CloudClient>) -> Self { Self { client } } }
#[async_trait]
impl PermisosRepository for HttpPermisosRepository {
    /// PERM-CACHE · SEC-SESION: la nube contesta por la persona de la sesión personal con la que sale
    /// la petición (`GET /v1/trabajadores/permisos`), no por un id del camino. El `id_usuario` sólo
    /// sirve para no dar por suyos los permisos de otra: si la credencial puesta es de otra persona,
    /// la sesión ha cambiado entretanto.
    async fn usuario(&self, id: &str) -> AppResult<Option<AutorizacionUsuario>> {
        if self.client.id_usuario_de_la_sesion().is_some_and(|de_la_sesion| de_la_sesion != id) {
            return Err(AppError::coded(ErrorCode::PermisoDenegado, "La sesión ha cambiado"));
        }
        self.client.get_json("/v1/trabajadores/permisos").await
    }
    async fn roles(&self) -> AppResult<Vec<RolPermisos>> {
        Err(AppError::coded(ErrorCode::PermisoDenegado, "Los permisos se administran en el TPV principal"))
    }
}
