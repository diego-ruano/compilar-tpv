//! Puerto de persistencia de tareas.

use async_trait::async_trait;

use tpv_contracts::tareas::{
    MisTareasRow, TareaAdminRow, TareaAsignadoRow, TareaRow, TrabajadorUI,
};
use tpv_domain::tareas::TareaData;

use crate::error::AppResult;

#[async_trait]
pub trait TareasRepository: Send + Sync {
    /* Lecturas */
    async fn get_trabajadores(&self) -> AppResult<Vec<TrabajadorUI>>;
    async fn get_tareas_admin(&self) -> AppResult<Vec<TareaAdminRow>>;
    async fn get_tarea_by_id(&self, id_tarea: &str) -> AppResult<Option<TareaRow>>;
    async fn get_tarea_asignados(&self, id_tarea: &str) -> AppResult<Vec<TareaAsignadoRow>>;
    async fn get_mis_tareas(&self, id_trabajador: &str) -> AppResult<Vec<MisTareasRow>>;

    /* Escrituras (Local-First, sin outbox) */
    /// Crea una tarea y sus asignaciones iniciales. `true` si todo fue bien.
    async fn create_tarea(&self, data: TareaData, ids_trabajadores: Vec<String>)
        -> AppResult<bool>;
    /// Actualiza una tarea existente. Error si no existe.
    async fn update_tarea(&self, id_tarea: &str, data: TareaData) -> AppResult<bool>;
    /// Sustituye el conjunto de asignaciones de la tarea. Error si la tarea no existe.
    async fn set_asignaciones(
        &self,
        id_tarea: &str,
        ids_trabajadores: Vec<String>,
    ) -> AppResult<bool>;
    /// Manda una tarea a la papelera (TAR-05: borrado reversible). Error si no existe.
    async fn delete_tarea(&self, id_tarea: &str) -> AppResult<bool>;
    /// Tareas que están en la papelera.
    async fn get_papelera(&self) -> AppResult<Vec<TareaAdminRow>>;
    /// Devuelve una tarea de la papelera a la lista. Error si no está en la papelera.
    async fn restaurar_tarea(&self, id_tarea: &str) -> AppResult<bool>;
    /// Vacía la papelera: borrado definitivo. Devuelve cuántas tareas se han borrado.
    async fn vaciar_papelera(&self) -> AppResult<i64>;
    /// Marca finalizada la asignación propia (`id_trabajador`, el de la sesión). `not_found` si no
    /// existe; `conflict` si ya estaba finalizada (RI-28-AUD: `Finalizada_Por` no se reescribe).
    /// `id_usuario_actor` es el usuario de la sesión, que queda en `Finalizada_Por`; en la Handy no
    /// viaja (lo pone la nube desde la sesión personal).
    async fn marcar_finalizada(
        &self,
        id_tarea: &str,
        id_trabajador: &str,
        id_usuario_actor: &str,
    ) -> AppResult<bool>;
    /// RI-28-AUD: quien gestiona las tareas marca finalizada la asignación de otro
    /// (`id_trabajador`, el destinatario). Lo mismo que `marcar_finalizada`, con su ruta propia en la
    /// nube (`POST /v1/tareas/{id}/finalizar-asignacion`).
    async fn finalizar_asignacion(
        &self,
        id_tarea: &str,
        id_trabajador: &str,
        id_usuario_actor: &str,
    ) -> AppResult<bool>;
}
