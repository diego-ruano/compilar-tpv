//! Dominio de **tareas**: validaciones y value objects puros.

/// Texto obligatorio: recorta y exige no vacío.
pub use crate::texto::requerido;

/// Texto opcional normalizado: recorta y descarta vacíos.
pub use crate::texto::limpiar_opcional;

/// Normaliza una lista de IDs: recorta, descarta vacíos, ordena y deduplica.
pub use crate::texto::normalizar_ids;

/// Datos de una tarea (sin id de creación; el id lo gestiona la persistencia).
#[derive(Debug, Clone)]
pub struct TareaData {
    pub titulo: String,
    pub descripcion: Option<String>,
    pub fecha_limite: Option<String>,
}

/// Lo que se dice si falta la tarea que se finaliza.
pub const MSG_FALTA_LA_TAREA: &str = "Falta la tarea.";
/// Lo que se dice si falta el trabajador de la asignación. Mismo texto en el worker
/// (`finalizarAsignacionSchema`), con sus casos en `validacion_casos.json` (dominio
/// `finalizar_asignacion`).
pub const MSG_FALTA_EL_TRABAJADOR: &str = "Falta el trabajador.";
/// Lo que se dice si falta quién la finaliza (el usuario de la sesión, RI-28-AUD).
pub const MSG_FALTA_QUIEN_FINALIZA: &str = "Falta quién la finaliza.";

/// Una finalización que ha pasado la validación: los tres identificadores, recortados.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Finalizacion<'a> {
    pub id_tarea: &'a str,
    /// El trabajador de la asignación: el propio al finalizar la suya, el destinatario al finalizar
    /// la de otro.
    pub id_trabajador: &'a str,
    /// Quien la finaliza, que queda en `Finalizada_Por` (RI-28-AUD).
    pub id_usuario_actor: &'a str,
}

/// Lo que comparten finalizar la propia y la de otro (RI-28-AUD): la tarea, el trabajador de la
/// asignación y quien la finaliza, ninguno en blanco. Recorta como `str::trim`, igual que `recortar`
/// en el worker.
pub fn validar_finalizacion<'a>(
    id_tarea: &'a str,
    id_trabajador: &'a str,
    id_usuario_actor: &'a str,
) -> Result<Finalizacion<'a>, String> {
    let (id_tarea, id_trabajador, id_usuario_actor) = (id_tarea.trim(), id_trabajador.trim(), id_usuario_actor.trim());
    if id_tarea.is_empty() {
        return Err(MSG_FALTA_LA_TAREA.into());
    }
    if id_trabajador.is_empty() {
        return Err(MSG_FALTA_EL_TRABAJADOR.into());
    }
    if id_usuario_actor.is_empty() {
        return Err(MSG_FALTA_QUIEN_FINALIZA.into());
    }
    Ok(Finalizacion { id_tarea, id_trabajador, id_usuario_actor })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validar_finalizacion_exige_los_tres_y_los_recorta() {
        assert_eq!(validar_finalizacion(" ", "w1", "u1").unwrap_err(), MSG_FALTA_LA_TAREA);
        assert_eq!(validar_finalizacion("t1", "\u{85}", "u1").unwrap_err(), MSG_FALTA_EL_TRABAJADOR);
        assert_eq!(validar_finalizacion("t1", "w1", "").unwrap_err(), MSG_FALTA_QUIEN_FINALIZA);
        // El orden de los mensajes: primero la tarea, después el trabajador.
        assert_eq!(validar_finalizacion("", "", "").unwrap_err(), MSG_FALTA_LA_TAREA);
        assert_eq!(
            validar_finalizacion(" t1 ", " w2 ", " u-jefe ").unwrap(),
            Finalizacion { id_tarea: "t1", id_trabajador: "w2", id_usuario_actor: "u-jefe" }
        );
    }

    #[test]
    fn requerido_recorta_y_exige_no_vacio() {
        assert_eq!(requerido("  hola  ", "titulo").unwrap(), "hola");
        assert!(requerido("   ", "titulo").is_err());
        assert!(requerido("", "titulo").is_err());
        // El mensaje de error nombra el campo que faltó.
        assert_eq!(requerido("", "Escribe el título de la tarea.").unwrap_err(), "Escribe el título de la tarea.");
    }

    #[test]
    fn limpiar_opcional_descarta_vacios_y_recorta() {
        assert_eq!(limpiar_opcional(None), None);
        assert_eq!(limpiar_opcional(Some("   ".into())), None);
        assert_eq!(limpiar_opcional(Some(String::new())), None);
        assert_eq!(limpiar_opcional(Some("  x  ".into())), Some("x".to_string()));
    }

    #[test]
    fn normalizar_ids_recorta_descarta_ordena_y_dedup() {
        let out = normalizar_ids(vec![
            " b ".into(),
            "a".into(),
            "b".into(),
            String::new(),
            "  ".into(),
            "c".into(),
        ]);
        assert_eq!(out, vec!["a".to_string(), "b".to_string(), "c".to_string()]);
    }

    #[test]
    fn normalizar_ids_todo_vacio_da_lista_vacia() {
        assert!(normalizar_ids(vec![String::new(), "   ".into()]).is_empty());
    }
}
