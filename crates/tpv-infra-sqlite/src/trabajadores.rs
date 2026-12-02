//! Adaptador SQLite del repositorio de **trabajadores / horarios**. Local-First:
//! sin Applied_Operations, sin Outbox, sin idempotencia por op_id ni rama remota.

use crate::util::new_id;
use crate::consultas::{db_err};
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use async_trait::async_trait;
use chrono::{Datelike, Duration, Local, NaiveDate, Weekday};
use crate::ejecutor::Value;

use tpv_application::error::{AppError, AppResult};
use tpv_application::ports::field_cipher::FieldCipher;
use tpv_application::ports::trabajadores::TrabajadoresRepository;
use tpv_contracts::trabajadores::{
    AsignacionRow, RolRow, TrabajadorDetailRow, TrabajadorRow, TurnoRow,
};
use tpv_domain::login::hash_pin;
use tpv_domain::trabajadores::{
    limpiar_opcional, AsignacionNueva, TrabajadorCambios, TrabajadorNuevo,
    AREA_LIBRE, ID_TURNO_LIBRE,
};

/// Lo que quita el día libre de un trabajador (?1) un día (?2): al guardarle un turno ese día, o al
/// volver a marcarlo libre. Mismo SQL en el worker (`SQL_QUITAR_LIBRE`).
const SQL_QUITAR_LIBRE: &str = "DELETE FROM Asignacion_Turnos WHERE ID_Trabajador = ?1 AND Fecha = ?2 \
     AND ID_Turno = '00000000-0000-7000-8000-000000000101' AND Hora_Inicio IS NULL;";

use crate::db::{Db, Reader, Writer};
use crate::mapping::{v_i64, v_string};

/// Las filas de un trabajador de la plantilla, sin los retirados (`Archivado_En`). «Copiar semana
/// anterior» y «Establecer predeterminado» leen la semana con esto: copiada tal cual, una semana
/// pasada resucitaba los turnos de un retirado, que no se ven ni se pueden borrar. Mismo SQL en el
/// worker (`DE_LA_PLANTILLA` en `trabajadores.queries.ts`).
const DE_LA_PLANTILLA: &str = "ID_Trabajador IN (SELECT t.ID_Trabajador FROM Trabajadores t \
     JOIN Usuarios u ON u.ID_Usuario = t.ID_Usuario WHERE u.Archivado_En IS NULL)";

/// Un turno o un día libre sólo se le pone a alguien de la plantilla: una pantalla vieja podía
/// asignárselo a un retirado. Se mira dentro de la escritura, como la guarda
/// `trabajador_no_encontrado` del worker.
async fn exigir_de_la_plantilla<C: Reader>(conn: &C, id_trabajador: &str) -> AppResult<()> {
    let mut rows = conn
        .query(
            "SELECT 1 FROM Trabajadores t JOIN Usuarios u ON u.ID_Usuario = t.ID_Usuario \
             WHERE t.ID_Trabajador = ?1 AND u.Archivado_En IS NULL;",
            vec![Value::Text(id_trabajador.to_string())],
        )
        .await
        .map_err(db_err)?;
    if rows.next().await.map_err(db_err)?.is_none() {
        return Err(AppError::not_found("Ese trabajador ya no existe. Actualiza la lista."));
    }
    Ok(())
}

/// RI-62: ¿este cambio deja el negocio sin ningún administrador activo? Sí cuando el usuario que se
/// edita es administrador activo, deja de serlo (otro rol, o `Inactivo`) y no queda ningún otro.
/// Con cero administradores se cierran Configuración, Cuentas, los cierres, Fiscal y el alta de
/// personal, y no hay salida desde la aplicación: la recuperación del PIN por correo es para un
/// administrador (LOGIN-07) y la pantalla de recuperación sólo sale con cero usuarios.
///
/// Sólo se mira el paso de «hay» a «no hay»: si ya no había ninguno (una base rara), editar a
/// cualquier otro sigue funcionando. Mismo SQL en el worker (`dejariaSinAdministrador`).
///
/// La expresión, con el usuario editado (`u`), su rol nuevo (`rol`) y su estado nuevo (`estado`)
/// como marcadores o literales. Va en la comprobación de antes de escribir, que da el mensaje, **y
/// dentro de las sentencias replicadas** que desactivan, retiran o borran (`AND NOT …`): dos
/// administradores eliminados a la vez desde dos equipos se veían activos el uno al otro, y cada base
/// aplicaba la sentencia que le llegaba sin volver a mirar. Con la condición dentro, cada base que la
/// aplica lo vuelve a decidir con sus datos, como `SQL_QUITAR_PRODUCTO` con la historia.
fn dejaria_sin_administrador_sql(u: &str, rol: &str, estado: &str) -> String {
    format!(
        "(EXISTS (SELECT 1 FROM Usuarios u JOIN Roles r ON r.ID_Rol = u.ID_Rol \
           WHERE u.ID_Usuario = {u} AND u.Estado = 'Activo' AND r.Nombre_Rol = 'Administrador') \
         AND NOT ({estado} = 'Activo' \
           AND EXISTS (SELECT 1 FROM Roles WHERE ID_Rol = {rol} AND Nombre_Rol = 'Administrador')) \
         AND NOT EXISTS (SELECT 1 FROM Usuarios u JOIN Roles r ON r.ID_Rol = u.ID_Rol \
           WHERE u.ID_Usuario <> {u} AND u.Estado = 'Activo' AND r.Nombre_Rol = 'Administrador'))"
    )
}

/// Retirar o borrar al usuario `u` lo deja sin poder entrar: lo mismo que desactivarlo.
fn quitarlo_dejaria_sin_administrador(u: &str) -> String {
    dejaria_sin_administrador_sql(u, "''", "'Inactivo'")
}

/// Los datos de cuenta de una ficha (Usuarios). `?1` rol, `?2` correo, `?3` nombre, `?4` apellido,
/// `?5` estado, `?6` `Sin_PIN` (sólo si llega: `COALESCE`), y con PIN nuevo `?7` su hash y `?8` el
/// usuario; sin él, `?7` el usuario. Mismo SQL en el worker (`updateTrabajador`).
fn sql_editar_usuario(con_pin: bool) -> String {
    let (pin, u) = if con_pin { (", Password_Hash = ?7", "?8") } else { ("", "?7") };
    format!(
        "UPDATE Usuarios \
            SET ID_Rol = ?1, Email = ?2, Nombre = ?3, Apellido = ?4, Estado = ?5, \
                Sin_PIN = COALESCE(?6, Sin_PIN){pin} \
          WHERE ID_Usuario = {u} AND Archivado_En IS NULL AND NOT {};",
        dejaria_sin_administrador_sql(u, "?1", "?5")
    )
}

const MSG_ULTIMO_ADMINISTRADOR: &str = "No se puede dejar el negocio sin ningún administrador \
     activo. Da antes el rol de Administrador a otra persona.";

async fn dejaria_sin_administrador<C: Reader>(
    conn: &C,
    id_usuario: &str,
    id_rol: &str,
    estado: &str,
) -> AppResult<bool> {
    let mut rows = conn
        .query(
            &format!("SELECT {};", dejaria_sin_administrador_sql("?1", "?2", "?3")),
            vec![
                Value::Text(id_usuario.to_string()),
                Value::Text(id_rol.to_string()),
                Value::Text(estado.to_string()),
            ],
        )
        .await
        .map_err(db_err)?;
    Ok(match rows.next().await.map_err(db_err)? {
        Some(row) => v_i64(row.get_value(0).map_err(db_err)?).unwrap_or(0) != 0,
        None => false,
    })
}

/// ¿Tiene historia el trabajador ?1 (su usuario, ?2)? Lo que firmó o registró y hay que conservar:
/// su registro de jornada (fichajes), cobros, anulaciones y devoluciones, comandas, movimientos de
/// caja y de stock, cierres y sus rectificaciones, aperturas del cajón, lo que preparó en cocina,
/// las tareas que ya hizo y los turnos que ya pasaron (las horas del cuadrante). Lo que sólo es plan
/// (turnos de hoy en adelante, el horario predeterminado, tareas pendientes) no cuenta.
///
/// RI-28-AUD: también las autorías, aunque sean en lo de otro: las comandas que abrió
/// (`Comandas.Abierta_Por`), las líneas que añadió (`Detalle_Comanda.Anadida_Por`) y las tareas que
/// finalizó, propias o ajenas (`Tarea_Asignaciones.Finalizada_Por`).
///
/// FK-FIRMAS: todas estas columnas, salvo las de los turnos pasados y las tareas propias (que
/// cuelgan de `Trabajadores` con FK), van SIN FK, para que una fila escrita en el otro lado sin red
/// entre aunque aquí lo hayan borrado. Por eso el esquema no impide borrarlo aquí teniéndolas: lo
/// impide esta lista, porque borrarlo las dejaría con un id sin nombre. Con cualquiera de ellas se
/// retira, no se borra. El worker tiene la misma lista (`trabajadores.commands.ts`).
const HISTORIA_DEL_TRABAJADOR: &str = "(EXISTS (SELECT 1 FROM Fichajes WHERE ID_Usuario = ?2) \
    OR EXISTS (SELECT 1 FROM Pagos WHERE ID_Usuario_Cobrador = ?2 OR Anulado_Por = ?2 OR ID_Trabajador_Cobrador = ?1) \
    OR EXISTS (SELECT 1 FROM Comandas WHERE ID_Trabajador = ?1 OR Abierta_Por = ?2) \
    OR EXISTS (SELECT 1 FROM Movimientos_Caja WHERE ID_Usuario = ?2 OR ID_Trabajador = ?1) \
    OR EXISTS (SELECT 1 FROM Movimientos_Stock WHERE ID_Usuario = ?2) \
    OR EXISTS (SELECT 1 FROM Cierres_Caja WHERE ID_Usuario = ?2 OR Reabierto_Por = ?2) \
    OR EXISTS (SELECT 1 FROM Cierre_Rectificaciones WHERE ID_Usuario = ?2) \
    OR EXISTS (SELECT 1 FROM Aperturas_Cajon WHERE ID_Usuario = ?2) \
    OR EXISTS (SELECT 1 FROM Detalle_Comanda WHERE ID_Usuario_Cocinero = ?2 OR Anadida_Por = ?2) \
    OR EXISTS (SELECT 1 FROM Tarea_Asignaciones WHERE (ID_Trabajador = ?1 AND Estado <> 'PENDIENTE') OR Finalizada_Por = ?2) \
    OR EXISTS (SELECT 1 FROM Asignacion_Turnos WHERE ID_Trabajador = ?1 AND Fecha < date('now','localtime')))";

/// Eliminar a un trabajador: **se retira si tiene historia y se borra si no**, como un producto
/// (RI-54, `SQL_QUITAR_PRODUCTO`), en una tanda de sentencias que deciden cada una por su cuenta,
/// sin leer antes. La primera lo retira si tiene historia (`Estado = 'Inactivo'` y `Archivado_En`:
/// no puede entrar y sale de las listas, y lo que firmó sigue apuntándole); las tres siguientes
/// quitan lo que sólo era plan, en los dos casos; las últimas borran, sólo si no ha quedado
/// retirado. Lo que viaja a la nube (o llega de ella) son estas sentencias, y quien las aplica
/// vuelve a decidir con sus datos: si allí ya tiene historia, se queda retirado.
///
/// Lo que cuelga del trabajador o de su usuario se quita a mano y en orden, como
/// `SQL_QUITAR_PRODUCTO`: el plan (horario, turnos y tareas pendientes, con FK a `Trabajadores`),
/// la marca de turno partido de `Fichaje_Dia` (sin FK por FK-FIRMAS, pero sin fichajes no es
/// historia y no debe quedarse con un id sin nombre) y la ficha de `Trabajadores` (con FK a
/// `Usuarios`) antes que el usuario. `Intentos_Login` cae con `ON DELETE CASCADE`. El worker manda exactamente estas (`SQL_QUITAR_TRABAJADOR` en
/// `trabajadores.commands.ts`). Cada sentencia lleva sus argumentos: el trabajador (`T`) o su
/// usuario (`U`).
///
/// RI-62: ninguna deja el negocio sin administrador activo (`AND NOT …` en cada una). Quien las
/// aplica después lo vuelve a decidir: si allí el otro administrador ya no está, no hace nada. La
/// primera, al retirarlo, lo deja `Inactivo`, y las siguientes ya no lo ven como administrador.
pub(crate) enum ArgQuitar {
    T,
    U,
}

pub(crate) fn sql_quitar_trabajador() -> Vec<(String, &'static [ArgQuitar])> {
    use ArgQuitar::{T, U};
    let retirado = |id: &str| {
        format!("EXISTS (SELECT 1 FROM Usuarios WHERE ID_Usuario = {id} AND Archivado_En IS NOT NULL)")
    };
    let admin = quitarlo_dejaria_sin_administrador;
    vec![
        (
            format!(
                "UPDATE Usuarios SET Estado = 'Inactivo', Archivado_En = datetime('now','localtime') \
                 WHERE ID_Usuario = ?2 AND Archivado_En IS NULL AND {HISTORIA_DEL_TRABAJADOR} \
                 AND NOT {};",
                admin("?2")
            ),
            &[T, U],
        ),
        (
            format!("DELETE FROM Horario_Predeterminado WHERE ID_Trabajador = ?1 AND NOT {};", admin("?2")),
            &[T, U],
        ),
        (
            format!(
                "DELETE FROM Asignacion_Turnos WHERE ID_Trabajador = ?1 \
                 AND Fecha >= date('now','localtime') AND NOT {};",
                admin("?2")
            ),
            &[T, U],
        ),
        (
            format!(
                "DELETE FROM Tarea_Asignaciones WHERE ID_Trabajador = ?1 AND Estado = 'PENDIENTE' \
                 AND NOT {};",
                admin("?2")
            ),
            &[T, U],
        ),
        (
            format!(
                "DELETE FROM Fichaje_Dia WHERE ID_Usuario = ?1 AND NOT {} AND NOT {};",
                retirado("?1"),
                admin("?1")
            ),
            &[U],
        ),
        (
            format!(
                "DELETE FROM Trabajadores WHERE ID_Trabajador = ?1 AND NOT {} AND NOT {};",
                retirado("?2"),
                admin("?2")
            ),
            &[T, U],
        ),
        (
            format!(
                "DELETE FROM Usuarios WHERE ID_Usuario = ?1 AND Archivado_En IS NULL \
                 AND NOT EXISTS (SELECT 1 FROM Trabajadores WHERE ID_Usuario = ?1) AND NOT {};",
                admin("?1")
            ),
            &[U],
        ),
    ]
}

pub struct SqliteTrabajadoresRepository {
    db: Arc<Db>,
    /// TRAB-03: cifra DNI/IBAN/nº de la Seguridad Social antes de que el valor entre en la
    /// sentencia. Como el outbox captura la sentencia YA construida, la replicación a la nube
    /// se lleva el texto cifrado sin enterarse: no hay que tocar el sync.
    ///
    /// `None` = no hay clave en este dispositivo (instalación aún sin activar, o worker
    /// antiguo que no la entrega). En ese caso se opera en claro, como antes: quedarse sin
    /// poder dar de alta a un trabajador sería peor que operar sin cifrado.
    cipher: Option<Arc<dyn FieldCipher>>,
}

impl SqliteTrabajadoresRepository {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db, cipher: None }
    }

    pub fn with_cipher(db: Arc<Db>, cipher: Option<Arc<dyn FieldCipher>>) -> Self {
        Self { db, cipher }
    }

    /// Claro -> guardado. Sin cifrador, pasa de largo.
    fn cifrar(&self, v: Option<String>) -> AppResult<Option<String>> {
        match &self.cipher {
            Some(c) => c.encrypt(v.as_deref()),
            None => Ok(v),
        }
    }

    /// Guardado -> claro. Sin cifrador, pasa de largo (y con cifrador, un valor sin prefijo
    /// también: son las filas que el job de migración todavía no ha convertido).
    fn descifrar(&self, v: Option<String>) -> AppResult<Option<String>> {
        match &self.cipher {
            Some(c) => c.decrypt(v.as_deref()),
            None => Ok(v),
        }
    }

    /// TRAB-03: cifra la PII del personal que todavía está en claro y devuelve cuántas filas
    /// convirtió. Lo llama el job `cifrado_pii`.
    ///
    /// El UPDATE va por el camino normal de escritura (`execute`), no por `raw()`, **a
    /// propósito**: así lo captura el outbox y la nube recibe también el texto cifrado. Si
    /// fuera por `raw()`, el dato quedaría cifrado en local y seguiría legible en la nube, que
    /// es justo lo que se quiere evitar.
    ///
    /// Es idempotente: una fila ya cifrada no entra en la selección, y aunque entrase, cifrar
    /// dos veces devuelve el mismo valor.
    pub async fn cifrar_pii_pendiente(&self) -> AppResult<usize> {
        let Some(cipher) = self.cipher.clone() else {
            // Sin clave no hay nada que hacer: el dispositivo aún no se ha activado.
            return Ok(0);
        };

        // El personal de un negocio son decenas de filas: se leen todas y se filtra en Rust,
        // que evita repetir el prefijo de versión dentro del SQL.
        /// Una fila de PII del personal tal y como sale de la tabla: el id y las tres columnas
        /// cifradas (`DNI`, `IBAN`, `Numero_Seguridad_Social`), cualquiera de ellas ausente.
        type FilaPii = (String, Option<String>, Option<String>, Option<String>);

        let pendientes: Vec<FilaPii> = {
            let db = self.db.read().await;
            let mut rows = db
                .query(
                    r#"
                    SELECT ID_Trabajador, DNI, IBAN, Numero_Seguridad_Social
                    FROM Trabajadores;
                    "#,
                    vec![],
                )
                .await
                .map_err(db_err)?;

            let mut out = Vec::new();
            while let Some(row) = rows.next().await.map_err(db_err)? {
                let id = v_string(row.get_value(0).map_err(db_err)?).unwrap_or_default();
                let dni = v_string(row.get_value(1).map_err(db_err)?);
                let iban = v_string(row.get_value(2).map_err(db_err)?);
                let nss = v_string(row.get_value(3).map_err(db_err)?);

                let falta = [&dni, &iban, &nss].into_iter().flatten().any(|v| {
                    !v.is_empty() && !cipher.is_encrypted(v)
                });

                if falta && !id.is_empty() {
                    out.push((id, dni, iban, nss));
                }
            }
            out
        };

        if pendientes.is_empty() {
            return Ok(0);
        }

        let db = self.db.write().await;
        let mut convertidas = 0usize;

        for (id, dni, iban, nss) in pendientes {
            db.execute(
                r#"
                UPDATE Trabajadores
                   SET DNI = ?1, IBAN = ?2, Numero_Seguridad_Social = ?3
                 WHERE ID_Trabajador = ?4;
                "#,
                vec![
                    opt_text(cipher.encrypt(dni.as_deref())?),
                    opt_text(cipher.encrypt(iban.as_deref())?),
                    opt_text(cipher.encrypt(nss.as_deref())?),
                    Value::Text(id),
                ],
            )
            .await
            .map_err(db_err)?;

            convertidas += 1;
        }

        Ok(convertidas)
    }
}

fn weekday_1_to_7_from_ymd(ymd: &str) -> Option<i64> {
    let d = NaiveDate::parse_from_str(ymd, "%Y-%m-%d").ok()?;
    let n = match d.weekday() {
        Weekday::Mon => 1,
        Weekday::Tue => 2,
        Weekday::Wed => 3,
        Weekday::Thu => 4,
        Weekday::Fri => 5,
        Weekday::Sat => 6,
        Weekday::Sun => 7,
    };
    Some(n)
}

/// ¿Es el día libre de un trabajador? El turno LIBRE sin horas (`ID_TURNO_LIBRE`).
fn es_libre(id_turno: &str, hora_inicio: &Option<String>) -> bool {
    id_turno == ID_TURNO_LIBRE && hora_inicio.is_none()
}

fn hhmm_opt(t: &Option<String>) -> String {
    t.as_deref().unwrap_or("").chars().take(5).collect()
}

fn opt_text(o: Option<String>) -> Value {
    o.map(Value::Text).unwrap_or(Value::Null)
}

#[async_trait]
impl TrabajadoresRepository for SqliteTrabajadoresRepository {
    async fn get_roles(&self) -> AppResult<Vec<RolRow>> {
        let db = self.db.read().await;

        let sql = r#"
          SELECT ID_Rol, Nombre_Rol
          FROM Roles
          ORDER BY Nombre_Rol ASC;
        "#;

        let mut rows = db.query(sql, ()).await.map_err(db_err)?;
        let mut out: Vec<RolRow> = vec![];

        while let Some(row) = rows.next().await.map_err(db_err)? {
            out.push(RolRow {
                id_rol: v_string(row.get_value(0).map_err(db_err)?).unwrap_or_default(),
                nombre_rol: v_string(row.get_value(1).map_err(db_err)?).unwrap_or_default(),
            });
        }

        Ok(out)
    }

    async fn get_all(&self) -> AppResult<Vec<TrabajadorRow>> {
        let db = self.db.read().await;

        let sql = r#"
          SELECT
            t.ID_Trabajador,
            t.ID_Usuario,
            t.Telefono,
            t.Puesto,
            u.Nombre,
            u.Apellido,
            u.Email,
            u.Estado,
            r.Nombre_Rol
          FROM Trabajadores t
          JOIN Usuarios u ON u.ID_Usuario = t.ID_Usuario
          JOIN Roles r ON r.ID_Rol = u.ID_Rol
          WHERE u.Archivado_En IS NULL -- un eliminado con historia ya no es de la plantilla
          ORDER BY u.Nombre ASC;
        "#;

        let mut rows = db.query(sql, ()).await.map_err(db_err)?;
        let mut out: Vec<TrabajadorRow> = vec![];

        while let Some(row) = rows.next().await.map_err(db_err)? {
            out.push(TrabajadorRow {
                id_trabajador: v_string(row.get_value(0).map_err(db_err)?).unwrap_or_default(),
                id_usuario: v_string(row.get_value(1).map_err(db_err)?).unwrap_or_default(),
                telefono: v_string(row.get_value(2).map_err(db_err)?),
                puesto: v_string(row.get_value(3).map_err(db_err)?),
                nombre: v_string(row.get_value(4).map_err(db_err)?).unwrap_or_default(),
                apellido: v_string(row.get_value(5).map_err(db_err)?),
                email: v_string(row.get_value(6).map_err(db_err)?).unwrap_or_default(),
                estado: v_string(row.get_value(7).map_err(db_err)?)
                    .unwrap_or_else(|| "Activo".into()),
                nombre_rol: v_string(row.get_value(8).map_err(db_err)?).unwrap_or_default(),
            });
        }

        Ok(out)
    }

    async fn get_detail(&self, id_trabajador: &str) -> AppResult<Option<TrabajadorDetailRow>> {
        let db = self.db.read().await;

        if id_trabajador.trim().is_empty() {
            return Err(AppError::validation("Falta el trabajador."));
        }

        let mut rows = db
            .query(
                r#"
                SELECT
                  t.ID_Trabajador,
                  t.ID_Usuario,
                  u.ID_Rol,
                  u.Email,
                  u.Nombre,
                  u.Apellido,
                  u.Estado,
                  t.DNI,
                  t.Telefono,
                  t.Puesto,
                  t.IBAN,
                  t.Numero_Seguridad_Social,
                  t.Fecha_Inicio_Contrato,
                  t.Fecha_Fin_Contrato,
                  u.Sin_PIN
                FROM Trabajadores t
                JOIN Usuarios u ON u.ID_Usuario = t.ID_Usuario
                WHERE t.ID_Trabajador = ?1 AND u.Archivado_En IS NULL
                LIMIT 1;
                "#,
                vec![Value::Text(id_trabajador.to_string())],
            )
            .await
            .map_err(db_err)?;

        let Some(row) = rows.next().await.map_err(db_err)? else {
            return Ok(None);
        };

        Ok(Some(TrabajadorDetailRow {
            id_trabajador: v_string(row.get_value(0).map_err(db_err)?).unwrap_or_default(),
            id_usuario: v_string(row.get_value(1).map_err(db_err)?).unwrap_or_default(),
            id_rol: v_string(row.get_value(2).map_err(db_err)?).unwrap_or_default(),
            email: v_string(row.get_value(3).map_err(db_err)?).unwrap_or_default(),
            nombre: v_string(row.get_value(4).map_err(db_err)?).unwrap_or_default(),
            apellido: v_string(row.get_value(5).map_err(db_err)?),
            estado: v_string(row.get_value(6).map_err(db_err)?)
                .unwrap_or_else(|| "Activo".into()),
            // TRAB-03: las tres columnas sensibles vienen cifradas de la BD.
            dni: self.descifrar(v_string(row.get_value(7).map_err(db_err)?))?,
            telefono: v_string(row.get_value(8).map_err(db_err)?),
            puesto: v_string(row.get_value(9).map_err(db_err)?),
            iban: self.descifrar(v_string(row.get_value(10).map_err(db_err)?))?,
            numero_seguridad_social: self
                .descifrar(v_string(row.get_value(11).map_err(db_err)?))?,
            fecha_inicio_contrato: v_string(row.get_value(12).map_err(db_err)?),
            fecha_fin_contrato: v_string(row.get_value(13).map_err(db_err)?),
            sin_pin: v_i64(row.get_value(14).map_err(db_err)?).unwrap_or(0) == 1,
        }))
    }

    async fn get_id_by_usuario(&self, id_usuario: &str) -> AppResult<Option<String>> {
        let db = self.db.read().await;

        if id_usuario.trim().is_empty() {
            return Ok(None);
        }

        let mut rows = db
            .query(
                r#"
                SELECT ID_Trabajador
                FROM Trabajadores
                WHERE ID_Usuario = ?1
                LIMIT 1;
                "#,
                vec![Value::Text(id_usuario.to_string())],
            )
            .await
            .map_err(db_err)?;

        let Some(row) = rows.next().await.map_err(db_err)? else {
            return Ok(None);
        };

        let id_trab = v_string(row.get_value(0).map_err(db_err)?).unwrap_or_default();

        if id_trab.trim().is_empty() {
            Ok(None)
        } else {
            Ok(Some(id_trab))
        }
    }

    async fn turnos_get_all(&self) -> AppResult<Vec<TurnoRow>> {
        let db = self.db.read().await;

        let sql = r#"
          SELECT ID_Turno, Nombre_Turno
          FROM Turnos
          ORDER BY
            CASE WHEN Nombre_Turno='LIBRE' THEN 0 ELSE 1 END,
            Nombre_Turno ASC;
        "#;

        let mut rows = db.query(sql, ()).await.map_err(db_err)?;
        let mut out: Vec<TurnoRow> = vec![];

        while let Some(row) = rows.next().await.map_err(db_err)? {
            out.push(TurnoRow {
                id_turno: v_string(row.get_value(0).map_err(db_err)?).unwrap_or_default(),
                nombre_turno: v_string(row.get_value(1).map_err(db_err)?).unwrap_or_default(),
            });
        }

        Ok(out)
    }

    async fn get_asignaciones_semana(&self, fecha_lunes: String) -> AppResult<Vec<AsignacionRow>> {
        let db = self.db.read().await;

        let sql = r#"
          SELECT
            a.ID_Asignacion,
            a.ID_Trabajador,
            a.Fecha,
            a.ID_Turno,
            a.Area,
            a.Hora_Inicio,
            a.Hora_Fin,
            a.Notas,
            t.Nombre_Turno,
            a.ID_Grupo
          FROM Asignacion_Turnos a
          JOIN Turnos t ON t.ID_Turno = a.ID_Turno
          WHERE a.Fecha >= date(?1)
            AND a.Fecha < date(?1, '+7 day')
          ORDER BY a.Fecha ASC, a.ID_Trabajador ASC, a.Hora_Inicio ASC;
        "#;

        let mut rows = db
            .query(sql, vec![Value::Text(fecha_lunes.clone())])
            .await
            .map_err(db_err)?;

        let mut out: Vec<AsignacionRow> = vec![];

        while let Some(row) = rows.next().await.map_err(db_err)? {
            out.push(AsignacionRow {
                id_grupo: v_string(row.get_value(9).map_err(db_err)?),
                id_asignacion: v_string(row.get_value(0).map_err(db_err)?).unwrap_or_default(),
                id_trabajador: v_string(row.get_value(1).map_err(db_err)?).unwrap_or_default(),
                fecha: v_string(row.get_value(2).map_err(db_err)?).unwrap_or_default(),
                id_turno: v_string(row.get_value(3).map_err(db_err)?).unwrap_or_default(),
                area: v_string(row.get_value(4).map_err(db_err)?).unwrap_or_else(|| "Sala".into()),
                hora_inicio: v_string(row.get_value(5).map_err(db_err)?),
                hora_fin: v_string(row.get_value(6).map_err(db_err)?),
                notas: v_string(row.get_value(7).map_err(db_err)?),
                nombre_turno: v_string(row.get_value(8).map_err(db_err)?).unwrap_or_default(),
                libre: false,
            });
        }
        // El día libre (el turno LIBRE sin horas): es una celda real, así que tapa la plantilla.
        for a in out.iter_mut() {
            a.libre = es_libre(&a.id_turno, &a.hora_inicio);
        }

        let req_monday = NaiveDate::parse_from_str(&fecha_lunes, "%Y-%m-%d")
            .map_err(|_| AppError::validation(tpv_domain::trabajadores::MSG_SEMANA))?;

        let today = Local::now().date_naive();
        let weekday_today = today.weekday().number_from_monday() as i64;
        let current_monday = today - Duration::days(weekday_today - 1);

        let should_fill_defaults = req_monday >= current_monday;

        if should_fill_defaults {
            let mut real_cells: HashSet<(String, String)> = HashSet::new();

            for a in out.iter() {
                real_cells.insert((a.id_trabajador.clone(), a.fecha.clone()));
            }

            let mut drows = db
                .query(
                    r#"
                    SELECT
                      h.ID_Trabajador,
                      h.Weekday,
                      h.Orden,
                      h.ID_Turno,
                      h.Area,
                      h.Hora_Inicio,
                      h.Hora_Fin,
                      h.Notas,
                      t.Nombre_Turno
                    FROM Horario_Predeterminado h
                    JOIN Turnos t ON t.ID_Turno = h.ID_Turno
                    ORDER BY h.ID_Trabajador, h.Weekday, h.Orden;
                    "#,
                    (),
                )
                .await
                .map_err(db_err)?;

            #[derive(Clone)]
            struct DefItem {
                id_turno: String,
                area: String,
                hora_inicio: Option<String>,
                hora_fin: Option<String>,
                notas: Option<String>,
                nombre_turno: String,
            }

            let mut defs: BTreeMap<(String, i64), Vec<DefItem>> = BTreeMap::new();

            while let Some(r) = drows.next().await.map_err(db_err)? {
                let id_trab = v_string(r.get_value(0).map_err(db_err)?).unwrap_or_default();
                let weekday = v_i64(r.get_value(1).map_err(db_err)?).unwrap_or(0);

                let id_turno = v_string(r.get_value(3).map_err(db_err)?).unwrap_or_default();
                let area =
                    v_string(r.get_value(4).map_err(db_err)?).unwrap_or_else(|| "Sala".into());
                let hora_inicio = v_string(r.get_value(5).map_err(db_err)?);
                let hora_fin = v_string(r.get_value(6).map_err(db_err)?);
                let notas = v_string(r.get_value(7).map_err(db_err)?);
                let nombre_turno =
                    v_string(r.get_value(8).map_err(db_err)?).unwrap_or_default();

                if id_trab.is_empty() || !(1..=7).contains(&weekday) || id_turno.is_empty() {
                    continue;
                }

                defs.entry((id_trab, weekday)).or_default().push(DefItem {
                    id_turno,
                    area,
                    hora_inicio,
                    hora_fin,
                    notas,
                    nombre_turno,
                });
            }

            for day_offset in 0..7 {
                let date = req_monday + Duration::days(day_offset);
                let ymd = date.format("%Y-%m-%d").to_string();
                let wd = day_offset + 1;

                for ((id_trab, weekday), list) in defs.iter() {
                    if *weekday != wd {
                        continue;
                    }

                    if real_cells.contains(&(id_trab.clone(), ymd.clone())) {
                        continue;
                    }

                    for it in list.iter() {
                        out.push(AsignacionRow {
                            id_grupo: None,
                            // Cadena vacía = fila de horario predeterminado (no es una
                            // asignación real persistida). Antes era id 0.
                            id_asignacion: String::new(),
                            id_trabajador: id_trab.clone(),
                            fecha: ymd.clone(),
                            id_turno: it.id_turno.clone(),
                            area: it.area.clone(),
                            hora_inicio: it.hora_inicio.clone(),
                            hora_fin: it.hora_fin.clone(),
                            notas: it.notas.clone(),
                            nombre_turno: it.nombre_turno.clone(),
                            libre: es_libre(&it.id_turno, &it.hora_inicio),
                        });
                    }
                }
            }

            out.sort_by(|a, b| {
                a.fecha
                    .cmp(&b.fecha)
                    .then(a.id_trabajador.cmp(&b.id_trabajador))
                    .then(hhmm_opt(&a.hora_inicio).cmp(&hhmm_opt(&b.hora_inicio)))
            });
        }

        Ok(out)
    }

    async fn create_trabajador(&self, data: TrabajadorNuevo) -> AppResult<bool> {
        // RI-63: el PIN llega en claro y el hash se hace aquí, así que no se guarda un hash que
        // venga de fuera (con las iteraciones que sea). Antes de coger el cerrojo: PBKDF2 tarda.
        let password_hash = hash_pin(&data.pin).map_err(AppError::validation)?;
        let db = self.db.write().await;

        let res: AppResult<bool> = db.transaccion(async {
            // UUIDv7 explícitos (la BD ya no autoincrementa).
            let id_usuario = new_id();
            db.execute(
                r#"
                INSERT INTO Usuarios (
                  ID_Usuario, ID_Rol, Email, Password_Hash, Nombre, Apellido, Estado, Sin_PIN
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8);
                "#,
                vec![
                    Value::Text(id_usuario.clone()),
                    Value::Text(data.id_rol.clone()),
                    Value::Text(data.email.clone()),
                    Value::Text(password_hash),
                    Value::Text(data.nombre.clone()),
                    opt_text(data.apellido.clone()),
                    Value::Text(data.estado.clone()),
                    Value::Integer(i64::from(data.sin_pin)),
                ],
            )
            .await
            .map_err(db_err)?;

            db.execute(
                r#"
                INSERT INTO Trabajadores (
                  ID_Trabajador, ID_Usuario, DNI, Telefono, Puesto, IBAN,
                  Numero_Seguridad_Social, Fecha_Inicio_Contrato, Fecha_Fin_Contrato
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9);
                "#,
                vec![
                    Value::Text(new_id()),
                    Value::Text(id_usuario.clone()),
                    opt_text(self.cifrar(data.dni.clone())?),
                    opt_text(data.telefono.clone()),
                    opt_text(data.puesto.clone()),
                    opt_text(self.cifrar(data.iban.clone())?),
                    opt_text(self.cifrar(data.numero_seguridad_social.clone())?),
                    opt_text(data.fecha_inicio_contrato.clone()),
                    opt_text(data.fecha_fin_contrato.clone()),
                ],
            )
            .await
            .map_err(db_err)?;

            Ok(true)
        }).await;

        res
    }

    async fn update_trabajador(
        &self,
        id_trabajador: &str,
        cambios: TrabajadorCambios,
    ) -> AppResult<bool> {
        // RI-63: como en el alta, el hash del PIN nuevo se hace aquí y antes del cerrojo.
        let password_hash = match cambios.pin.as_deref() {
            Some(pin) => Some(hash_pin(pin).map_err(AppError::validation)?),
            None => None,
        };
        let db = self.db.write().await;

        let res: AppResult<bool> = db.transaccion(async {
            // RI-62: dentro de la transacción y con el cerrojo de escritura, así que nadie puede
            // degradar al otro administrador entre la comprobación y el UPDATE.
            if dejaria_sin_administrador(&db, &cambios.id_usuario, &cambios.id_rol, &cambios.estado).await? {
                return Err(AppError::conflict(MSG_ULTIMO_ADMINISTRADOR));
            }

            // RI-63: un id que no existe era un `Ok(true)` sin tocar nada. Uno eliminado con historia
            // (`Archivado_En`) tampoco se edita: volver a ponerlo «Activo» lo devolvería al login.
            let sin_fila = || AppError::not_found("Ese trabajador ya no existe. Actualiza la lista.");

            // Datos de cuenta (Usuarios). El PIN sólo se actualiza si llega uno nuevo, y `Sin_PIN`
            // sólo si llega (`COALESCE`: sin valor se queda el que tenga). Mismo SQL en el worker.
            let sin_pin = cambios
                .sin_pin
                .map(|s| Value::Integer(i64::from(s)))
                .unwrap_or(Value::Null);
            // RI-62 también dentro de la sentencia, que es lo que se replica: quien la aplica después
            // vuelve a mirar si deja el negocio sin administrador con sus datos.
            let usuarios = if let Some(hash) = password_hash {
                db.execute(
                    &sql_editar_usuario(true),
                    vec![
                        Value::Text(cambios.id_rol.clone()),
                        Value::Text(cambios.email.clone()),
                        Value::Text(cambios.nombre.clone()),
                        opt_text(cambios.apellido.clone()),
                        Value::Text(cambios.estado.clone()),
                        sin_pin,
                        Value::Text(hash),
                        Value::Text(cambios.id_usuario.clone()),
                    ],
                )
                .await
                .map_err(db_err)?
            } else {
                db.execute(
                    &sql_editar_usuario(false),
                    vec![
                        Value::Text(cambios.id_rol.clone()),
                        Value::Text(cambios.email.clone()),
                        Value::Text(cambios.nombre.clone()),
                        opt_text(cambios.apellido.clone()),
                        Value::Text(cambios.estado.clone()),
                        sin_pin,
                        Value::Text(cambios.id_usuario.clone()),
                    ],
                )
                .await
                .map_err(db_err)?
            };
            if usuarios == 0 {
                return Err(sin_fila());
            }

            // Datos laborales (Trabajadores).
            let trabajadores = db.execute(
                r#"
                UPDATE Trabajadores
                   SET DNI = ?1, Telefono = ?2, Puesto = ?3, IBAN = ?4,
                       Numero_Seguridad_Social = ?5,
                       Fecha_Inicio_Contrato = ?6, Fecha_Fin_Contrato = ?7
                 WHERE ID_Trabajador = ?8;
                "#,
                vec![
                    opt_text(self.cifrar(cambios.dni.clone())?),
                    opt_text(cambios.telefono.clone()),
                    opt_text(cambios.puesto.clone()),
                    opt_text(self.cifrar(cambios.iban.clone())?),
                    opt_text(self.cifrar(cambios.numero_seguridad_social.clone())?),
                    opt_text(cambios.fecha_inicio_contrato.clone()),
                    opt_text(cambios.fecha_fin_contrato.clone()),
                    Value::Text(id_trabajador.to_string()),
                ],
            )
            .await
            .map_err(db_err)?;
            if trabajadores == 0 {
                return Err(sin_fila());
            }

            Ok(true)
        }).await;

        res
    }

    async fn eliminar_trabajador(&self, id_trabajador: &str) -> AppResult<bool> {
        let db = self.db.write().await;
        db.transaccion(async {
            // Su usuario y su rol, si sigue en la plantilla.
            let (id_usuario, id_rol) = {
                let mut rows = db
                    .query(
                        "SELECT u.ID_Usuario, u.ID_Rol FROM Trabajadores t                          JOIN Usuarios u ON u.ID_Usuario = t.ID_Usuario                          WHERE t.ID_Trabajador = ?1 AND u.Archivado_En IS NULL;",
                        vec![Value::Text(id_trabajador.to_string())],
                    )
                    .await
                    .map_err(db_err)?;
                let Some(row) = rows.next().await.map_err(db_err)? else {
                    return Err(AppError::not_found("Ese trabajador ya no existe. Actualiza la lista."));
                };
                (
                    v_string(row.get_value(0).map_err(db_err)?).unwrap_or_default(),
                    v_string(row.get_value(1).map_err(db_err)?).unwrap_or_default(),
                )
            };

            // RI-62: dentro de la transacción, como la edición. Eliminarlo es dejarlo sin poder
            // entrar: lo mismo que desactivarlo con el rol que tiene.
            if dejaria_sin_administrador(&db, &id_usuario, &id_rol, "Inactivo").await? {
                return Err(AppError::conflict(MSG_ULTIMO_ADMINISTRADOR));
            }

            for (sql, args) in sql_quitar_trabajador() {
                let valores = args
                    .iter()
                    .map(|a| match a {
                        ArgQuitar::T => Value::Text(id_trabajador.to_string()),
                        ArgQuitar::U => Value::Text(id_usuario.clone()),
                    })
                    .collect::<Vec<_>>();
                db.execute(&sql, valores).await.map_err(db_err)?;
            }

            // Si su usuario sigue ahí es que tenía historia: se ha retirado.
            let mut rows = db
                .query(
                    "SELECT 1 FROM Usuarios WHERE ID_Usuario = ?1;",
                    vec![Value::Text(id_usuario.clone())],
                )
                .await
                .map_err(db_err)?;
            Ok(rows.next().await.map_err(db_err)?.is_some())
        })
        .await
    }

    async fn guardar_asignacion(&self, id_asignacion: Option<String>, tramos: Vec<AsignacionNueva>) -> AppResult<bool> {
        use tpv_domain::trabajadores::{intervalo_horario, validar_tramos};
        validar_tramos(&tramos).map_err(AppError::validation)?;
        let db = self.db.write().await;
        let primero = &tramos[0];
        exigir_de_la_plantilla(&db, &primero.id_trabajador).await?;
        let mut ids = Vec::new();
        let grupo = if let Some(id) = id_asignacion {
            let mut rows = db.query("SELECT COALESCE(ID_Grupo, ID_Asignacion), ID_Trabajador, Fecha FROM Asignacion_Turnos WHERE ID_Asignacion = ?1;", vec![Value::Text(id)]).await.map_err(db_err)?;
            let fila = rows.next().await.map_err(db_err)?.ok_or_else(|| AppError::not_found("Asignación no encontrada"))?;
            if v_string(fila.get_value(1).map_err(db_err)?).as_deref() != Some(&primero.id_trabajador)
                || v_string(fila.get_value(2).map_err(db_err)?).as_deref() != Some(&primero.fecha) {
                return Err(AppError::validation("No se puede mover un horario a otro trabajador o jornada"));
            }
            let grupo = v_string(fila.get_value(0).map_err(db_err)?).unwrap_or_default();
            let mut miembros = db.query("SELECT ID_Asignacion FROM Asignacion_Turnos WHERE COALESCE(ID_Grupo, ID_Asignacion) = ?1 ORDER BY Hora_Inicio, ID_Asignacion;", vec![Value::Text(grupo.clone())]).await.map_err(db_err)?;
            while let Some(fila) = miembros.next().await.map_err(db_err)? { ids.push(v_string(fila.get_value(0).map_err(db_err)?).unwrap_or_default()); }
            grupo
        } else { new_id() };
        let nuevos: Vec<_> = tramos.iter().filter_map(|t| intervalo_horario(&t.fecha, t.hora_inicio.as_deref(), t.hora_fin.as_deref()).transpose()).collect::<Result<_, _>>().map_err(AppError::validation)?;
        let mut existentes = db.query("SELECT Fecha, Hora_Inicio, Hora_Fin FROM Asignacion_Turnos WHERE ID_Trabajador = ?1 AND Fecha BETWEEN date(?2, '-1 day') AND date(?2, '+1 day') AND COALESCE(ID_Grupo, ID_Asignacion) <> ?3;", vec![Value::Text(primero.id_trabajador.clone()), Value::Text(primero.fecha.clone()), Value::Text(grupo.clone())]).await.map_err(db_err)?;
        while let Some(fila) = existentes.next().await.map_err(db_err)? {
            let fecha = v_string(fila.get_value(0).map_err(db_err)?).unwrap_or_default();
            let inicio = v_string(fila.get_value(1).map_err(db_err)?);
            let fin = v_string(fila.get_value(2).map_err(db_err)?);
            if let Some(intervalo) = intervalo_horario(&fecha, inicio.as_deref(), fin.as_deref()).map_err(AppError::validation)? {
                if nuevos.iter().any(|nuevo| nuevo.solapa(&intervalo)) { return Err(AppError::conflict("Ese horario se solapa con otro tramo del trabajador. Corrige las horas antes de guardar.")); }
            }
        }
        let dia_libre = vec![Value::Text(primero.id_trabajador.clone()), Value::Text(primero.fecha.clone())];
        let resultado: AppResult<bool> = db.transaccion(async {
            // Un turno en un día libre lo deja de ser.
            db.execute(SQL_QUITAR_LIBRE, dia_libre).await.map_err(db_err)?;
            db.execute("DELETE FROM Asignacion_Turnos WHERE COALESCE(ID_Grupo, ID_Asignacion) = ?1;", vec![Value::Text(grupo.clone())]).await.map_err(db_err)?;
            for (indice, tramo) in tramos.into_iter().enumerate() {
                let id = ids.get(indice).cloned().unwrap_or_else(new_id);
                db.execute("INSERT INTO Asignacion_Turnos (ID_Asignacion, ID_Grupo, ID_Trabajador, Fecha, ID_Turno, Area, Hora_Inicio, Hora_Fin, Notas) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9);", vec![Value::Text(id), Value::Text(grupo.clone()), Value::Text(tramo.id_trabajador), Value::Text(tramo.fecha), Value::Text(tramo.id_turno), Value::Text(tramo.area), opt_text(tramo.hora_inicio), opt_text(tramo.hora_fin), opt_text(tramo.notas)]).await.map_err(db_err)?;
            }
            Ok(true)
        }).await;

        resultado
    }

    async fn delete_asignacion(&self, id_asignacion: &str) -> AppResult<bool> {
        let db = self.db.write().await;

        let affected = db
            .execute(
                "DELETE FROM Asignacion_Turnos WHERE COALESCE(ID_Grupo, ID_Asignacion) = (SELECT COALESCE(ID_Grupo, ID_Asignacion) FROM Asignacion_Turnos WHERE ID_Asignacion = ?1);",
                vec![Value::Text(id_asignacion.to_string())],
            )
            .await
            .map_err(db_err)?;

        if affected == 0 {
            return Err(AppError::not_found("Asignación no encontrada"));
        }

        Ok(true)
    }

    async fn marcar_libre(&self, id_trabajador: &str, fecha: String) -> AppResult<bool> {
        let db = self.db.write().await;
        db.transaccion(async {
            // De la plantilla (un eliminado con historia ya no).
            exigir_de_la_plantilla(&db, id_trabajador).await?;
            // Lo que tuviera ese día deja de estar: el libre lo sustituye.
            db.execute(
                "DELETE FROM Asignacion_Turnos WHERE ID_Trabajador = ?1 AND Fecha = ?2;",
                vec![Value::Text(id_trabajador.to_string()), Value::Text(fecha.clone())],
            )
            .await
            .map_err(db_err)?;
            db.execute(
                "INSERT INTO Asignacion_Turnos (ID_Asignacion, ID_Trabajador, Fecha, ID_Turno, Area, Hora_Inicio, Hora_Fin, Notas, ID_Grupo) \
                 VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, NULL, NULL);",
                vec![
                    Value::Text(new_id()),
                    Value::Text(id_trabajador.to_string()),
                    Value::Text(fecha),
                    Value::Text(ID_TURNO_LIBRE.into()),
                    Value::Text(AREA_LIBRE.into()),
                ],
            )
            .await
            .map_err(db_err)?;
            Ok(true)
        })
        .await
    }

    async fn copy_semana(
        &self,
        from_monday: String,
        to_monday: String,
        overwrite: bool,
    ) -> AppResult<bool> {
        let db = self.db.write().await;

        // Desplazamiento en días entre la semana origen y la destino.
        let from_d = NaiveDate::parse_from_str(&from_monday, "%Y-%m-%d")
            .map_err(|_| AppError::validation(tpv_domain::trabajadores::MSG_SEMANA_ORIGEN))?;
        let to_d = NaiveDate::parse_from_str(&to_monday, "%Y-%m-%d")
            .map_err(|_| AppError::validation(tpv_domain::trabajadores::MSG_SEMANA_DESTINO))?;
        let shift = (to_d - from_d).num_days();

        // Leemos las asignaciones origen en Rust para poder asignar a cada copia un UUIDv7
        // propio (un INSERT…SELECT no puede generar ids deterministas que sincronicen).
        struct SrcRow {
            id_grupo: Option<String>,
            id_trabajador: String,
            fecha: String,
            id_turno: String,
            area: String,
            hora_inicio: Option<String>,
            hora_fin: Option<String>,
            notas: Option<String>,
        }
        let mut srows = db
            .query(
                &format!(
                    "SELECT ID_Trabajador, Fecha, ID_Turno, Area, Hora_Inicio, Hora_Fin, Notas, ID_Grupo \
                     FROM Asignacion_Turnos \
                     WHERE Fecha >= date(?1) AND Fecha < date(?1, '+7 day') AND {DE_LA_PLANTILLA};"
                ),
                vec![Value::Text(from_monday.clone())],
            )
            .await
            .map_err(db_err)?;
        let mut origen: Vec<SrcRow> = Vec::new();
        while let Some(r) = srows.next().await.map_err(db_err)? {
            origen.push(SrcRow {
                id_grupo: v_string(r.get_value(7).map_err(db_err)?),
                id_trabajador: v_string(r.get_value(0).map_err(db_err)?).unwrap_or_default(),
                fecha: v_string(r.get_value(1).map_err(db_err)?).unwrap_or_default(),
                id_turno: v_string(r.get_value(2).map_err(db_err)?).unwrap_or_default(),
                area: v_string(r.get_value(3).map_err(db_err)?).unwrap_or_else(|| "Sala".into()),
                hora_inicio: v_string(r.get_value(4).map_err(db_err)?),
                hora_fin: v_string(r.get_value(5).map_err(db_err)?),
                notas: v_string(r.get_value(6).map_err(db_err)?),
            });
        }

        let res: AppResult<bool> = db.transaccion(async {
            if overwrite {
                db.execute(
                    r#"
                    DELETE FROM Asignacion_Turnos
                    WHERE Fecha >= date(?1)
                      AND Fecha < date(?1, '+7 day');
                    "#,
                    vec![Value::Text(to_monday.clone())],
                )
                .await
                .map_err(db_err)?;
            }

            let mut inserted = 0u64;
            let mut grupos: BTreeMap<String, String> = BTreeMap::new();
            for s in origen.iter() {
                let src_date = match NaiveDate::parse_from_str(&s.fecha, "%Y-%m-%d") {
                    Ok(d) => d,
                    Err(_) => continue,
                };
                let dst = (src_date + Duration::days(shift)).format("%Y-%m-%d").to_string();
                db.execute(
                    r#"
                    INSERT INTO Asignacion_Turnos (
                      ID_Asignacion, ID_Trabajador, Fecha, ID_Turno, Area, Hora_Inicio, Hora_Fin, Notas, ID_Grupo
                    )
                    VALUES (?1, ?2, date(?3), ?4, ?5, ?6, ?7, ?8, ?9);
                    "#,
                    vec![
                        Value::Text(new_id()),
                        Value::Text(s.id_trabajador.clone()),
                        Value::Text(dst),
                        Value::Text(s.id_turno.clone()),
                        Value::Text(s.area.clone()),
                        opt_text(s.hora_inicio.clone()),
                        opt_text(s.hora_fin.clone()),
                        opt_text(s.notas.clone()),
                        opt_text(s.id_grupo.as_ref().map(|g| grupos.entry(g.clone()).or_insert_with(new_id).clone())),
                    ],
                )
                .await
                .map_err(db_err)?;
                inserted += 1;
            }

            Ok(inserted > 0 || overwrite)
        }).await;

        res
    }

    async fn set_predeterminado_desde_semana(&self, fecha_lunes: String) -> AppResult<bool> {
        let db = self.db.write().await;

        // 1) Recolectar el mapa (id_trabajador, weekday) -> items, leyendo la semana.
        let sql = format!(
            r#"
          SELECT
            a.ID_Trabajador,
            a.Fecha,
            a.ID_Turno,
            a.Area,
            a.Hora_Inicio,
            a.Hora_Fin,
            a.Notas
          FROM Asignacion_Turnos a
          WHERE a.Fecha >= date(?1)
            AND a.Fecha < date(?1, '+7 day')
            AND a.{DE_LA_PLANTILLA}
          ORDER BY a.ID_Trabajador ASC, a.Fecha ASC, a.Hora_Inicio ASC;
        "#
        );

        let mut rows = db
            .query(&sql, vec![Value::Text(fecha_lunes.clone())])
            .await
            .map_err(db_err)?;

        struct PredItem {
            id_turno: String,
            area: String,
            hora_inicio: Option<String>,
            hora_fin: Option<String>,
            notas: Option<String>,
        }

        let mut map: BTreeMap<(String, i64), Vec<PredItem>> = BTreeMap::new();

        while let Some(row) = rows.next().await.map_err(db_err)? {
            let id_trab = v_string(row.get_value(0).map_err(db_err)?).unwrap_or_default();
            let fecha = v_string(row.get_value(1).map_err(db_err)?).unwrap_or_default();
            let id_turno = v_string(row.get_value(2).map_err(db_err)?).unwrap_or_default();
            let area =
                v_string(row.get_value(3).map_err(db_err)?).unwrap_or_else(|| "Sala".into());
            let hora_inicio = v_string(row.get_value(4).map_err(db_err)?);
            let hora_fin = v_string(row.get_value(5).map_err(db_err)?);
            let notas = v_string(row.get_value(6).map_err(db_err)?);

            if id_trab.is_empty() || id_turno.is_empty() || fecha.trim().is_empty() {
                continue;
            }

            let Some(weekday) = weekday_1_to_7_from_ymd(&fecha) else {
                continue;
            };

            map.entry((id_trab, weekday)).or_default().push(PredItem {
                id_turno,
                area,
                hora_inicio,
                hora_fin,
                notas,
            });
        }

        if map.is_empty() {
            return Ok(false);
        }

        // 2) Aplicar el mapa: borra el predeterminado de cada trabajador implicado e inserta.
        let res: AppResult<bool> = db.transaccion(async {
            let mut trabajadores: Vec<String> = map.keys().map(|(t, _)| t.clone()).collect();
            trabajadores.sort_unstable();
            trabajadores.dedup();

            for id_trab in trabajadores.iter() {
                db.execute(
                    "DELETE FROM Horario_Predeterminado WHERE ID_Trabajador = ?1;",
                    vec![Value::Text(id_trab.clone())],
                )
                .await
                .map_err(db_err)?;
            }

            for ((id_trab, weekday), list) in map.into_iter() {
                for (idx, it) in list.into_iter().enumerate() {
                    let orden = (idx as i64) + 1;

                    db.execute(
                        r#"
                        INSERT INTO Horario_Predeterminado (
                          ID_Default,
                          ID_Trabajador,
                          Weekday,
                          Orden,
                          ID_Turno,
                          Area,
                          Hora_Inicio,
                          Hora_Fin,
                          Notas
                        )
                        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9);
                        "#,
                        vec![
                            Value::Text(new_id()),
                            Value::Text(id_trab.clone()),
                            Value::Integer(weekday),
                            Value::Integer(orden),
                            Value::Text(it.id_turno),
                            Value::Text(it.area),
                            opt_text(limpiar_opcional(it.hora_inicio)),
                            opt_text(limpiar_opcional(it.hora_fin)),
                            opt_text(limpiar_opcional(it.notas)),
                        ],
                    )
                    .await
                    .map_err(db_err)?;
                }
            }

            Ok(true)
        }).await;

        res
    }
}

#[cfg(test)]
mod tests_horarios_agrupados {
    use super::*;
    use tpv_contracts::trabajadores::{AsignacionGuardarInput, TramoHorarioInput};
    use tpv_application::use_cases::trabajadores::guardar_asignacion;

    async fn preparar() -> (Arc<Db>, SqliteTrabajadoresRepository) {
        let dir = crate::test_temp::dir_temporal("horarios_agrupados");
        let db = Db::open(dir.join("data.db").to_str().unwrap()).await.unwrap();
        db.write().await.raw().execute_batch("INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre, Estado) SELECT 'u', ID_Rol, 'u@bar.test', 'h', 'Ana', 'Activo' FROM Roles WHERE Nombre_Rol = 'Administrador'; INSERT INTO Trabajadores (ID_Trabajador, ID_Usuario) VALUES ('t', 'u');").await.unwrap();
        let repo = SqliteTrabajadoresRepository::new(db.clone());
        (db, repo)
    }

    fn entrada(horas: &[(&str, &str)]) -> AsignacionGuardarInput {
        AsignacionGuardarInput { id_asignacion: None, id_trabajador: "t".into(), fecha: "2026-10-09".into(), id_turno: "00000000-0000-7000-8000-000000000102".into(), area: "Sala".into(), notas: None, tramos: horas.iter().map(|(i, f)| TramoHorarioInput { hora_inicio: (*i).into(), hora_fin: (*f).into() }).collect() }
    }

    #[tokio::test]
    async fn crear_editar_copiar_y_borrar_conserva_el_conjunto() {
        let (_db, repo) = preparar().await;
        guardar_asignacion(&repo, entrada(&[("09:00", "14:00"), ("17:00", "22:00")])).await.unwrap();
        let filas = repo.get_asignaciones_semana("2026-10-05".into()).await.unwrap();
        assert_eq!(filas.len(), 2);
        assert!(filas[0].id_grupo.is_some());
        assert_eq!(filas[0].id_grupo, filas[1].id_grupo);
        let mut cambio = entrada(&[("10:00", "15:00"), ("18:00", "23:00")]);
        cambio.id_asignacion = Some(filas[0].id_asignacion.clone());
        guardar_asignacion(&repo, cambio).await.unwrap();
        repo.copy_semana("2026-10-05".into(), "2026-10-12".into(), false).await.unwrap();
        let copia = repo.get_asignaciones_semana("2026-10-12".into()).await.unwrap();
        assert_eq!(copia.len(), 2);
        assert_eq!(copia[0].id_grupo, copia[1].id_grupo);
        assert_ne!(copia[0].id_grupo, filas[0].id_grupo);
        repo.delete_asignacion(&filas[0].id_asignacion).await.unwrap();
        assert!(repo.get_asignaciones_semana("2026-10-05".into()).await.unwrap().is_empty());
    }

    /// RI-78: la fecha de un horario la valida el caso de uso, que es lo que corre igual en la Main
    /// y en la Handy. Antes sólo exigía que no viniera vacía, y el `date()` del SQL convertía un 31
    /// de febrero en 3 de marzo sin decir nada. El día libre la lee con la misma regla y la misma
    /// frase que tenía el alta de un turno suelto.
    #[tokio::test]
    async fn una_fecha_que_no_existe_se_rechaza_en_vez_de_pasar_al_mes_siguiente() {
        use tpv_application::use_cases::trabajadores as uc;
        use tpv_contracts::trabajadores::{
            CopySemanaInput, HorarioLibreInput, HorariosSemanaArgs, SetPredeterminadoInput,
        };
        let (_db, repo) = preparar().await;
        let libre = |fecha: &str| HorarioLibreInput { id_trabajador: "t".into(), fecha: fecha.into() };
        let copia = |desde: &str, hasta: &str| CopySemanaInput {
            from_monday: desde.into(),
            to_monday: hasta.into(),
            overwrite: Some(true),
        };
        let es_validacion = |r: AppResult<_>| matches!(r, Err(AppError::Validation(_)));

        assert!(es_validacion(uc::marcar_libre(&repo, libre("2026-02-31")).await));
        assert!(
            repo.get_asignaciones_semana("2026-03-02".into()).await.unwrap().is_empty(),
            "el 31 de febrero no puede acabar guardado como 3 de marzo"
        );
        assert!(es_validacion(uc::copy_semana_asignaciones(&repo, copia("2026-02-31", "2026-03-09")).await));
        assert!(es_validacion(uc::copy_semana_asignaciones(&repo, copia("2026-03-02", "09/03/2026")).await));
        assert!(es_validacion(
            uc::set_predeterminado_desde_semana(&repo, SetPredeterminadoInput { fecha_lunes: "lunes".into() }).await
        ));
        assert!(uc::get_asignaciones_semana(&repo, HorariosSemanaArgs { fecha_lunes: "2026-13-01".into() }).await.is_err());

        // Y una fecha real sigue entrando, también con una hora detrás.
        uc::marcar_libre(&repo, libre("2026-03-03T00:00:00")).await.unwrap();
        let semana = uc::get_asignaciones_semana(&repo, HorariosSemanaArgs { fecha_lunes: " 2026-03-02 ".into() })
            .await
            .unwrap();
        assert_eq!(semana.len(), 1);
        assert_eq!(semana[0].fecha, "2026-03-03");
    }

    #[tokio::test]
    async fn fallo_del_segundo_tramo_revierte_las_filas_y_el_outbox() {
        let (db, repo) = preparar().await;
        guardar_asignacion(&repo, entrada(&[("09:00", "14:00"), ("17:00", "22:00")])).await.unwrap();
        let antes = repo.get_asignaciones_semana("2026-10-05".into()).await.unwrap();
        let outbox = async || {
            let guardia = db.read().await;
            let mut filas = guardia.query("SELECT COUNT(*) FROM _Sync_Outbox;", ()).await.unwrap();
            v_i64(filas.next().await.unwrap().unwrap().get_value(0).unwrap()).unwrap()
        };
        let cuenta = outbox().await;
        db.write().await.raw().execute_batch("CREATE TRIGGER fallo_segundo BEFORE INSERT ON Asignacion_Turnos WHEN NEW.Hora_Inicio = '18:00' BEGIN SELECT RAISE(ABORT, 'fallo_segundo'); END;").await.unwrap();
        let mut cambio = entrada(&[("10:00", "15:00"), ("18:00", "23:00")]);
        cambio.id_asignacion = Some(antes[0].id_asignacion.clone());
        assert!(guardar_asignacion(&repo, cambio).await.is_err());
        assert_eq!(serde_json::to_value(repo.get_asignaciones_semana("2026-10-05".into()).await.unwrap()).unwrap(), serde_json::to_value(antes).unwrap());
        assert_eq!(outbox().await, cuenta);
    }

    #[tokio::test]
    async fn impide_solapes_de_otras_asignaciones_incluido_el_dia_siguiente() {
        let (_db, repo) = preparar().await;
        guardar_asignacion(&repo, entrada(&[("22:00", "02:00")])).await.unwrap();
        let mut siguiente = entrada(&[("01:00", "03:00")]);
        siguiente.fecha = "2026-10-10".into();
        assert!(guardar_asignacion(&repo, siguiente).await.is_err());
        let mut siguiente = entrada(&[("02:00", "03:00")]);
        siguiente.fecha = "2026-10-10".into();
        guardar_asignacion(&repo, siguiente).await.unwrap();
    }

    /// Borrar el turno de un día de una semana con plantilla hacía volver el de la plantilla: no
    /// había forma de dejar un día libre. El libre es una celda real (el turno LIBRE, sin horas).
    #[tokio::test]
    async fn el_dia_libre_tapa_la_plantilla_y_al_quitarlo_vuelve() {
        use tpv_application::use_cases::trabajadores::marcar_libre;
        use tpv_contracts::trabajadores::HorarioLibreInput;

        let (db, repo) = preparar().await;
        let hoy = Local::now().date_naive();
        let lunes = hoy - Duration::days(i64::from(hoy.weekday().num_days_from_monday())) + Duration::days(7);
        let lunes_s = lunes.format("%Y-%m-%d").to_string();
        let martes = (lunes + Duration::days(1)).format("%Y-%m-%d").to_string();
        db.write()
            .await
            .raw()
            .execute(
                "INSERT INTO Horario_Predeterminado (ID_Default, ID_Trabajador, Weekday, Orden, ID_Turno, Area, Hora_Inicio, Hora_Fin) \
                 VALUES ('d', 't', 2, 1, '00000000-0000-7000-8000-000000000103', 'Sala', '09:00', '14:00');",
                Vec::<Value>::new(),
            )
            .await
            .unwrap();
        let del_martes = |v: Vec<AsignacionRow>| v.into_iter().filter(|a| a.fecha == martes).collect::<Vec<_>>();

        let plantilla = del_martes(repo.get_asignaciones_semana(lunes_s.clone()).await.unwrap());
        assert_eq!(plantilla.len(), 1);
        assert!(plantilla[0].id_asignacion.is_empty() && !plantilla[0].libre, "sale la plantilla");

        let libre = HorarioLibreInput { id_trabajador: "t".into(), fecha: martes.clone() };
        marcar_libre(&repo, libre.clone()).await.unwrap();
        let dia = del_martes(repo.get_asignaciones_semana(lunes_s.clone()).await.unwrap());
        assert_eq!(dia.len(), 1, "el libre tapa la plantilla: {dia:?}");
        assert!(dia[0].libre && !dia[0].id_asignacion.is_empty());
        assert_eq!((dia[0].hora_inicio.as_deref(), dia[0].hora_fin.as_deref()), (None, None), "0 horas");

        // Quitarlo devuelve el día a la plantilla.
        repo.delete_asignacion(&dia[0].id_asignacion).await.unwrap();
        let dia = del_martes(repo.get_asignaciones_semana(lunes_s.clone()).await.unwrap());
        assert!(dia.len() == 1 && dia[0].id_asignacion.is_empty() && !dia[0].libre);

        // Un turno en un día libre lo deja de ser.
        marcar_libre(&repo, libre).await.unwrap();
        let mut turno = entrada(&[("16:00", "20:00")]);
        turno.fecha = martes.clone();
        guardar_asignacion(&repo, turno).await.unwrap();
        let dia = del_martes(repo.get_asignaciones_semana(lunes_s).await.unwrap());
        assert!(dia.len() == 1 && !dia[0].libre, "{dia:?}");

        // Y el esquema no admite un libre con horas.
        let con_horas = db
            .write()
            .await
            .raw()
            .execute(
                "INSERT INTO Asignacion_Turnos (ID_Asignacion, ID_Trabajador, Fecha, ID_Turno, Area, Hora_Inicio, Hora_Fin) \
                 VALUES ('x', 't', '2026-10-20', '00000000-0000-7000-8000-000000000101', 'Libre', '09:00', '10:00');",
                Vec::<Value>::new(),
            )
            .await;
        assert!(con_horas.is_err());
    }

    /// Un retirado (`Archivado_En`) conserva sus turnos pasados, que no se ven en el cuadrante ni se
    /// pueden borrar desde él. Copiar esa semana o hacerla predeterminada no se los devuelve, y una
    /// pantalla vieja no puede ponerle un turno nuevo ni un día libre.
    #[tokio::test]
    async fn copiar_o_hacer_predeterminada_una_semana_no_resucita_a_un_retirado() {
        let (db, repo) = preparar().await;
        db.write()
            .await
            .raw()
            .execute_batch(
                "INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre, Estado, Archivado_En) \
                 SELECT 'ur', ID_Rol, 'r@bar.test', 'h', 'Rita', 'Inactivo', '2026-10-08 12:00:00' FROM Roles WHERE Nombre_Rol = 'Camarero'; \
                 INSERT INTO Trabajadores (ID_Trabajador, ID_Usuario) VALUES ('tr', 'ur'); \
                 INSERT INTO Asignacion_Turnos (ID_Asignacion, ID_Trabajador, Fecha, ID_Turno, Area, Hora_Inicio, Hora_Fin) \
                 VALUES ('a-t', 't', '2026-10-06', '00000000-0000-7000-8000-000000000103', 'Sala', '09:00', '14:00'), \
                        ('a-r', 'tr', '2026-10-07', '00000000-0000-7000-8000-000000000103', 'Sala', '09:00', '14:00');",
            )
            .await
            .unwrap();
        let de = |sql: &'static str| {
            let db = db.clone();
            async move {
                let g = db.read().await;
                let mut rows = g.query(sql, Vec::<Value>::new()).await.unwrap();
                let mut out = Vec::new();
                while let Some(r) = rows.next().await.unwrap() {
                    out.push(v_string(r.get_value(0).unwrap()).unwrap_or_default());
                }
                out
            }
        };

        repo.copy_semana("2026-10-05".into(), "2026-10-12".into(), false).await.unwrap();
        assert_eq!(
            de("SELECT ID_Trabajador FROM Asignacion_Turnos WHERE Fecha >= '2026-10-12' ORDER BY 1;").await,
            vec!["t".to_string()],
            "la copia lleva sólo a los de la plantilla"
        );

        repo.set_predeterminado_desde_semana("2026-10-05".into()).await.unwrap();
        assert_eq!(
            de("SELECT DISTINCT ID_Trabajador FROM Horario_Predeterminado ORDER BY 1;").await,
            vec!["t".to_string()],
            "el predeterminado lleva sólo a los de la plantilla"
        );

        let mut turno = entrada(&[("16:00", "20:00")]);
        turno.id_trabajador = "tr".into();
        let r = guardar_asignacion(&repo, turno).await;
        assert!(matches!(r, Err(AppError::NotFound(_))), "{r:?}");
        let r = repo.marcar_libre("tr", "2026-10-20".into()).await;
        assert!(matches!(r, Err(AppError::NotFound(_))), "{r:?}");
        assert_eq!(
            de("SELECT ID_Asignacion FROM Asignacion_Turnos WHERE ID_Trabajador = 'tr';").await,
            vec!["a-r".to_string()],
            "al retirado no se le ha puesto nada"
        );
    }
}

#[cfg(test)]
mod tests_edicion {
    //! El alta y la edición de una ficha: no pueden dejar el negocio sin ningún administrador
    //! activo (RI-62), y el PIN llega en claro y lo hashea el repositorio (RI-63).

    use std::sync::Arc;

    use crate::ejecutor::Value;
    use tpv_application::error::AppError;
    use tpv_application::ports::trabajadores::TrabajadoresRepository;
    use tpv_domain::trabajadores::{TrabajadorCambios, TrabajadorNuevo};

    use super::SqliteTrabajadoresRepository;
    use crate::db::{Db, Reader};

    const ADMIN: &str = "00000000-0000-7000-8000-000000000001";
    const CAMARERO: &str = "00000000-0000-7000-8000-000000000002";

    struct Ficha {
        id_trabajador: String,
        id_usuario: String,
        email: String,
    }

    async fn abrir() -> (Arc<Db>, SqliteTrabajadoresRepository, std::path::PathBuf) {
        let dir = crate::test_temp::dir_temporal("ultimo_admin");
        std::fs::create_dir_all(&dir).unwrap();
        let db = Db::open(dir.join("data.db").to_str().unwrap()).await.unwrap();
        let repo = SqliteTrabajadoresRepository::new(db.clone());
        (db, repo, dir)
    }

    async fn alta(db: &Arc<Db>, repo: &SqliteTrabajadoresRepository, email: &str, rol: &str, estado: &str) -> Ficha {
        repo.create_trabajador(TrabajadorNuevo {
            id_rol: rol.to_string(),
            email: email.to_string(),
            pin: "1234".to_string(),
            nombre: "Nombre".to_string(),
            apellido: None,
            estado: estado.to_string(),
            dni: None,
            telefono: None,
            puesto: None,
            iban: None,
            numero_seguridad_social: None,
            fecha_inicio_contrato: None,
            fecha_fin_contrato: None,
            sin_pin: false,
        })
        .await
        .unwrap();

        let conn = db.read().await;
        let mut rows = conn
            .query(
                "SELECT t.ID_Trabajador, u.ID_Usuario FROM Trabajadores t \
                 JOIN Usuarios u ON u.ID_Usuario = t.ID_Usuario WHERE u.Email = ?1;",
                vec![Value::Text(email.to_string())],
            )
            .await
            .unwrap();
        let row = rows.next().await.unwrap().unwrap();
        let txt = |i: i32| match row.get_value(i).unwrap() {
            Value::Text(t) => t,
            otro => panic!("se esperaba texto, había {otro:?}"),
        };
        Ficha { id_trabajador: txt(0), id_usuario: txt(1), email: email.to_string() }
    }

    async fn editar(
        repo: &SqliteTrabajadoresRepository,
        f: &Ficha,
        rol: &str,
        estado: &str,
    ) -> Result<bool, AppError> {
        editar_con_pin(repo, f, rol, estado, None).await
    }

    async fn editar_con_pin(
        repo: &SqliteTrabajadoresRepository,
        f: &Ficha,
        rol: &str,
        estado: &str,
        pin: Option<&str>,
    ) -> Result<bool, AppError> {
        editar_completo(repo, f, rol, estado, pin, None).await
    }

    async fn editar_completo(
        repo: &SqliteTrabajadoresRepository,
        f: &Ficha,
        rol: &str,
        estado: &str,
        pin: Option<&str>,
        sin_pin: Option<bool>,
    ) -> Result<bool, AppError> {
        repo.update_trabajador(
            &f.id_trabajador,
            TrabajadorCambios {
                id_usuario: f.id_usuario.clone(),
                id_rol: rol.to_string(),
                email: f.email.clone(),
                nombre: "Nombre editado".to_string(),
                apellido: None,
                estado: estado.to_string(),
                dni: None,
                telefono: None,
                puesto: None,
                iban: None,
                numero_seguridad_social: None,
                fecha_inicio_contrato: None,
                fecha_fin_contrato: None,
                pin: pin.map(str::to_string),
                sin_pin,
            },
        )
        .await
    }

    async fn sin_pin_guardado(db: &Arc<Db>, f: &Ficha) -> i64 {
        let conn = db.read().await;
        let mut rows = conn
            .query(
                "SELECT Sin_PIN FROM Usuarios WHERE ID_Usuario = ?1;",
                vec![Value::Text(f.id_usuario.clone())],
            )
            .await
            .unwrap();
        match rows.next().await.unwrap().unwrap().get_value(0).unwrap() {
            Value::Integer(n) => n,
            otro => panic!("se esperaba un entero, había {otro:?}"),
        }
    }

    async fn hash_guardado(db: &Arc<Db>, f: &Ficha) -> String {
        let conn = db.read().await;
        let mut rows = conn
            .query(
                "SELECT Password_Hash FROM Usuarios WHERE ID_Usuario = ?1;",
                vec![Value::Text(f.id_usuario.clone())],
            )
            .await
            .unwrap();
        match rows.next().await.unwrap().unwrap().get_value(0).unwrap() {
            Value::Text(t) => t,
            otro => panic!("se esperaba texto, había {otro:?}"),
        }
    }

    async fn rol_y_estado(db: &Arc<Db>, f: &Ficha) -> (String, String) {
        let conn = db.read().await;
        let mut rows = conn
            .query(
                "SELECT ID_Rol, Estado FROM Usuarios WHERE ID_Usuario = ?1;",
                vec![Value::Text(f.id_usuario.clone())],
            )
            .await
            .unwrap();
        let row = rows.next().await.unwrap().unwrap();
        let txt = |i: i32| match row.get_value(i).unwrap() {
            Value::Text(t) => t,
            otro => panic!("se esperaba texto, había {otro:?}"),
        };
        (txt(0), txt(1))
    }

    #[tokio::test]
    async fn el_unico_administrador_no_puede_quitarse_el_rol_ni_desactivarse() {
        let (db, repo, _dir) = abrir().await;
        let ana = alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;

        let r = editar(&repo, &ana, CAMARERO, "Activo").await;
        assert!(matches!(r, Err(AppError::Conflict(_))), "{r:?}");
        let r = editar(&repo, &ana, ADMIN, "Inactivo").await;
        assert!(matches!(r, Err(AppError::Conflict(_))), "{r:?}");

        // Rechazado entero: ni el rol, ni el estado, ni el resto de la ficha.
        assert_eq!(rol_y_estado(&db, &ana).await, (ADMIN.into(), "Activo".into()));
    }

    #[tokio::test]
    async fn editar_al_unico_administrador_sin_quitarle_nada_funciona() {
        let (db, repo, _dir) = abrir().await;
        let ana = alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;

        assert!(editar(&repo, &ana, ADMIN, "Activo").await.unwrap());
    }

    #[tokio::test]
    async fn con_otro_administrador_activo_si_se_puede() {
        let (db, repo, _dir) = abrir().await;
        let ana = alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;
        alta(&db, &repo, "luis@bar.test", ADMIN, "Activo").await;

        assert!(editar(&repo, &ana, CAMARERO, "Activo").await.unwrap());
        assert_eq!(rol_y_estado(&db, &ana).await, (CAMARERO.into(), "Activo".into()));
    }

    #[tokio::test]
    async fn un_administrador_inactivo_no_cuenta_como_el_otro() {
        let (db, repo, _dir) = abrir().await;
        let ana = alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;
        alta(&db, &repo, "luis@bar.test", ADMIN, "Inactivo").await;

        let r = editar(&repo, &ana, ADMIN, "Inactivo").await;
        assert!(matches!(r, Err(AppError::Conflict(_))), "{r:?}");
    }

    #[tokio::test]
    async fn sin_administradores_de_partida_editar_a_otro_no_se_bloquea() {
        // La regla mira el paso de «hay» a «no hay»: una base que ya no tenía ninguno no deja a
        // nadie sin poder editar al resto.
        let (db, repo, _dir) = abrir().await;
        let pepe = alta(&db, &repo, "pepe@bar.test", CAMARERO, "Activo").await;

        assert!(editar(&repo, &pepe, CAMARERO, "Inactivo").await.unwrap());
    }

    /* RI-63: el PIN llega en claro y el hash lo hace el repositorio. */

    #[tokio::test]
    async fn el_alta_guarda_el_hash_del_pin_y_no_el_pin() {
        let (db, repo, _dir) = abrir().await;
        let ana = alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;

        let hash = hash_guardado(&db, &ana).await;
        assert_ne!(hash, "1234");
        assert!(tpv_domain::login::verify_pin("1234", &hash).is_ok());
    }

    #[tokio::test]
    async fn editar_con_pin_lo_cambia_y_sin_pin_no_lo_toca() {
        let (db, repo, _dir) = abrir().await;
        let ana = alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;

        assert!(editar(&repo, &ana, ADMIN, "Activo").await.unwrap());
        assert!(tpv_domain::login::verify_pin("1234", &hash_guardado(&db, &ana).await).is_ok());

        assert!(editar_con_pin(&repo, &ana, ADMIN, "Activo", Some("987654")).await.unwrap());
        let hash = hash_guardado(&db, &ana).await;
        assert!(tpv_domain::login::verify_pin("987654", &hash).is_ok());
        assert!(tpv_domain::login::verify_pin("1234", &hash).is_err());
    }

    /// `Sin_PIN` se cambia sólo cuando la edición lo dice: una pantalla que no lo manda no lo pisa,
    /// y quitarlo o ponerlo no toca el PIN guardado.
    #[tokio::test]
    async fn sin_pin_se_cambia_solo_cuando_llega_y_no_toca_el_pin() {
        let (db, repo, _dir) = abrir().await;
        let ana = alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;
        let pepe = alta(&db, &repo, "pepe@bar.test", CAMARERO, "Activo").await;
        assert_eq!(sin_pin_guardado(&db, &pepe).await, 0);

        assert!(editar_completo(&repo, &pepe, CAMARERO, "Activo", None, Some(true)).await.unwrap());
        assert_eq!(sin_pin_guardado(&db, &pepe).await, 1);
        assert!(tpv_domain::login::verify_pin("1234", &hash_guardado(&db, &pepe).await).is_ok());

        assert!(editar(&repo, &pepe, CAMARERO, "Activo").await.unwrap());
        assert_eq!(sin_pin_guardado(&db, &pepe).await, 1, "sin decirlo, se queda como estaba");

        assert!(editar_completo(&repo, &pepe, CAMARERO, "Activo", Some("5678"), Some(false)).await.unwrap());
        assert_eq!(sin_pin_guardado(&db, &pepe).await, 0);
        assert!(tpv_domain::login::verify_pin("5678", &hash_guardado(&db, &pepe).await).is_ok());

        // Y la ficha lo devuelve.
        assert!(editar_completo(&repo, &ana, ADMIN, "Activo", None, Some(true)).await.unwrap());
        let ficha = repo.get_detail(&ana.id_trabajador).await.unwrap().unwrap();
        assert!(ficha.sin_pin);
    }

    #[tokio::test]
    async fn editar_una_ficha_que_no_existe_es_un_error() {
        // RI-63: era un `Ok(true)` sin haber tocado nada.
        let (db, repo, _dir) = abrir().await;
        alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;
        let fantasma = Ficha {
            id_trabajador: "no-existe".into(),
            id_usuario: "tampoco".into(),
            email: "x@bar.test".into(),
        };

        let r = editar(&repo, &fantasma, CAMARERO, "Activo").await;
        assert!(matches!(r, Err(AppError::NotFound(_))), "{r:?}");
    }

    /* Eliminar a un trabajador: se borra sin historia y se retira con ella. */

    async fn contar(db: &Arc<Db>, sql: &str, id: &str) -> i64 {
        let conn = db.read().await;
        let mut rows = conn.query(sql, vec![Value::Text(id.to_string())]).await.unwrap();
        crate::mapping::v_i64(rows.next().await.unwrap().unwrap().get_value(0).unwrap()).unwrap_or(0)
    }

    async fn sembrar(db: &Arc<Db>, sql: &str, args: Vec<Value>) {
        let w = db.write().await;
        w.raw().execute(sql, args).await.unwrap();
    }

    #[tokio::test]
    async fn sin_historia_se_borra_con_su_plan_y_sube_a_la_nube() {
        let (db, repo, _dir) = abrir().await;
        alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;
        let pepe = alta(&db, &repo, "pepe@bar.test", CAMARERO, "Activo").await;
        // Sólo plan: un turno de mañana, su horario predeterminado y una tarea pendiente.
        sembrar(&db, "INSERT INTO Turnos (ID_Turno, Nombre_Turno) VALUES ('m', 'Mañana');", vec![]).await;
        sembrar(
            &db,
            "INSERT INTO Asignacion_Turnos (ID_Asignacion, ID_Trabajador, Fecha, ID_Turno, Area) \
             VALUES ('a1', ?1, date('now','localtime','+1 day'), 'm', 'Sala');",
            vec![Value::Text(pepe.id_trabajador.clone())],
        )
        .await;
        sembrar(
            &db,
            "INSERT INTO Horario_Predeterminado (ID_Default, ID_Trabajador, Weekday, ID_Turno, Area) \
             VALUES ('d1', ?1, 1, 'm', 'Sala');",
            vec![Value::Text(pepe.id_trabajador.clone())],
        )
        .await;
        sembrar(
            &db,
            "INSERT INTO Tareas (ID_Tarea, Titulo, Fecha_Creacion) VALUES ('t1', 'Barrer', '2026-01-01 10:00:00');",
            vec![],
        )
        .await;
        sembrar(
            &db,
            "INSERT INTO Tarea_Asignaciones (ID_Tarea, ID_Trabajador, Asignada_At) VALUES ('t1', ?1, '2026-01-01 10:00:00');",
            vec![Value::Text(pepe.id_trabajador.clone())],
        )
        .await;
        let antes = contar(&db, "SELECT COUNT(*) FROM _Sync_Outbox WHERE Command_Name <> ?1;", "").await;

        assert!(!repo.eliminar_trabajador(&pepe.id_trabajador).await.unwrap(), "no tenía historia: se borra");
        assert_eq!(contar(&db, "SELECT COUNT(*) FROM Usuarios WHERE ID_Usuario = ?1;", &pepe.id_usuario).await, 0);
        assert_eq!(contar(&db, "SELECT COUNT(*) FROM Trabajadores WHERE ID_Trabajador = ?1;", &pepe.id_trabajador).await, 0);
        assert_eq!(contar(&db, "SELECT COUNT(*) FROM Asignacion_Turnos WHERE ID_Trabajador = ?1;", &pepe.id_trabajador).await, 0);
        assert_eq!(contar(&db, "SELECT COUNT(*) FROM Tarea_Asignaciones WHERE ID_Trabajador = ?1;", &pepe.id_trabajador).await, 0);
        // Lo borrado se replica: va por el outbox, en una operación.
        assert_eq!(contar(&db, "SELECT COUNT(*) FROM _Sync_Outbox WHERE Command_Name <> ?1;", "").await, antes + 1);
    }

    #[tokio::test]
    async fn con_historia_se_retira_conservando_lo_que_firmo() {
        let (db, repo, _dir) = abrir().await;
        alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;
        let pepe = alta(&db, &repo, "pepe@bar.test", CAMARERO, "Activo").await;
        sembrar(
            &db,
            "INSERT INTO Fichajes (ID_Fichaje, ID_Usuario, Fecha, Parte, Hora_Entrada, Hora_Salida, Estado) \
             VALUES ('f1', ?1, '2026-01-01', 1, '2026-01-01 09:00:00', '2026-01-01 17:00:00', 'CERRADO');",
            vec![Value::Text(pepe.id_usuario.clone())],
        )
        .await;

        assert!(repo.eliminar_trabajador(&pepe.id_trabajador).await.unwrap(), "tenía fichajes: se retira");
        // Sigue en la base, sin poder entrar y fuera de las listas.
        assert_eq!(
            contar(
                &db,
                "SELECT COUNT(*) FROM Usuarios WHERE ID_Usuario = ?1 AND Estado = 'Inactivo' AND Archivado_En IS NOT NULL;",
                &pepe.id_usuario
            )
            .await,
            1
        );
        assert_eq!(contar(&db, "SELECT COUNT(*) FROM Fichajes WHERE ID_Usuario = ?1;", &pepe.id_usuario).await, 1);
        assert!(repo.get_all().await.unwrap().iter().all(|t| t.id_trabajador != pepe.id_trabajador));
        assert!(repo.get_detail(&pepe.id_trabajador).await.unwrap().is_none());

        // Ni se edita (volver a ponerlo «Activo» lo devolvería al login) ni se elimina otra vez.
        let r = editar(&repo, &pepe, CAMARERO, "Activo").await;
        assert!(matches!(r, Err(AppError::NotFound(_))), "{r:?}");
        let r = repo.eliminar_trabajador(&pepe.id_trabajador).await;
        assert!(matches!(r, Err(AppError::NotFound(_))), "{r:?}");
    }

    /// RI-28-AUD (9.13): quien sólo tiene una autoría en lo de otro —una línea que añadió a la
    /// comanda de Ana, una comanda que abrió para ella o la tarea de Ana que finalizó— se retira, no
    /// se borra: borrarlo dejaría la autoría apuntando a un usuario que ya no existe (las tres columnas
    /// van sin FK, para que una carrera entre los dos lados no bloquee la réplica).
    #[tokio::test]
    async fn una_autoria_en_lo_de_otro_es_historia_y_se_retira() {
        for autoria in [
            "INSERT INTO Detalle_Comanda (ID_Detalle, ID_Comanda, Nombre_Producto, Cantidad, Precio_Unitario, Anadida_Por) \
             VALUES ('d1', 'c-ana', 'Caña', 1, 250, ?1);",
            "UPDATE Comandas SET Abierta_Por = ?1 WHERE ID_Comanda = 'c-ana';",
            "INSERT INTO Tarea_Asignaciones (ID_Tarea, ID_Trabajador, Asignada_At, Estado, Finalizada_At, Finalizada_Por) \
             SELECT 't1', ID_Trabajador, '2026-01-01 10:00:00', 'FINALIZADA', '2026-01-01 12:00:00', ?1 FROM Trabajadores \
             WHERE ID_Usuario = (SELECT ID_Usuario FROM Usuarios WHERE Email = 'ana@bar.test');",
        ] {
            let (db, repo, _dir) = abrir().await;
            let ana = alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;
            let pepe = alta(&db, &repo, "pepe@bar.test", CAMARERO, "Activo").await;
            // La comanda y la tarea son de Ana (su trabajador); Pepe no tiene nada propio.
            sembrar(
                &db,
                "INSERT INTO Comandas (ID_Comanda, Canal, Fecha_Hora_Apertura, Estado, ID_Trabajador) \
                 VALUES ('c-ana', 'BARRA', '2026-01-01 10:00:00', 'Pagada', ?1);",
                vec![Value::Text(ana.id_trabajador.clone())],
            )
            .await;
            sembrar(&db, "INSERT INTO Tareas (ID_Tarea, Titulo, Fecha_Creacion) VALUES ('t1', 'Barrer', '2026-01-01 09:00:00');", vec![]).await;
            sembrar(&db, autoria, vec![Value::Text(pepe.id_usuario.clone())]).await;

            assert!(repo.eliminar_trabajador(&pepe.id_trabajador).await.unwrap(), "con {autoria}: se retira");
            assert_eq!(
                contar(&db, "SELECT COUNT(*) FROM Usuarios WHERE ID_Usuario = ?1 AND Archivado_En IS NOT NULL;", &pepe.id_usuario).await,
                1,
                "{autoria}"
            );
            // Y la autoría sigue apuntándole.
            let sigue = contar(
                &db,
                "SELECT (SELECT COUNT(*) FROM Comandas WHERE Abierta_Por = ?1) \
                      + (SELECT COUNT(*) FROM Detalle_Comanda WHERE Anadida_Por = ?1) \
                      + (SELECT COUNT(*) FROM Tarea_Asignaciones WHERE Finalizada_Por = ?1);",
                &pepe.id_usuario,
            )
            .await;
            assert_eq!(sigue, 1, "{autoria}");
        }
    }

    /// RI-28-AUD: las autorías de otro no le cuentan: sin nada suyo, se sigue borrando.
    #[tokio::test]
    async fn sin_autorias_ni_historia_se_sigue_borrando() {
        let (db, repo, _dir) = abrir().await;
        let ana = alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;
        let pepe = alta(&db, &repo, "pepe@bar.test", CAMARERO, "Activo").await;
        // Autorías de Ana, no de Pepe: a Pepe no le cuentan.
        sembrar(
            &db,
            "INSERT INTO Comandas (ID_Comanda, Canal, Fecha_Hora_Apertura, Estado, Abierta_Por) \
             VALUES ('c-ana', 'BARRA', '2026-01-01 10:00:00', 'Pagada', ?1);",
            vec![Value::Text(ana.id_usuario.clone())],
        )
        .await;
        assert!(!repo.eliminar_trabajador(&pepe.id_trabajador).await.unwrap(), "no tenía historia: se borra");
        assert_eq!(contar(&db, "SELECT COUNT(*) FROM Usuarios WHERE ID_Usuario = ?1;", &pepe.id_usuario).await, 0);
    }

    #[tokio::test]
    async fn no_se_elimina_al_ultimo_administrador() {
        let (db, repo, _dir) = abrir().await;
        let ana = alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;
        let r = repo.eliminar_trabajador(&ana.id_trabajador).await;
        assert!(matches!(r, Err(AppError::Conflict(_))), "{r:?}");
        assert_eq!(
            contar(&db, "SELECT COUNT(*) FROM Usuarios WHERE ID_Usuario = ?1 AND Archivado_En IS NULL;", &ana.id_usuario).await,
            1
        );

        // Con otro administrador activo, sí.
        alta(&db, &repo, "luis@bar.test", ADMIN, "Activo").await;
        assert!(!repo.eliminar_trabajador(&ana.id_trabajador).await.unwrap());
    }

    /// Dos administradores eliminados a la vez desde dos equipos: cada uno veía al otro activo y su
    /// sentencia se aplicaba en la otra base sin volver a mirar, y el negocio se quedaba sin ninguno.
    /// Las sentencias replicadas llevan la condición: en una base donde el otro ya no está, aplicar
    /// lo que decidió el otro equipo (eliminar a Ana, desactivarla o quitarle el rol) no hace nada.
    #[tokio::test]
    async fn la_sentencia_replicada_no_deja_sin_administrador_la_base_que_la_aplica() {
        use super::{sql_editar_usuario, sql_quitar_trabajador, ArgQuitar};

        let (db, repo, _dir) = abrir().await;
        let ana = alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;
        let luis = alta(&db, &repo, "luis@bar.test", ADMIN, "Activo").await;
        // Aquí ya se eliminó a Luis (con historia: queda retirado).
        sembrar(
            &db,
            "UPDATE Usuarios SET Estado = 'Inactivo', Archivado_En = '2026-01-01 10:00:00' WHERE ID_Usuario = ?1;",
            vec![Value::Text(luis.id_usuario.clone())],
        )
        .await;

        // Llega la eliminación de Ana que decidió el otro equipo, cuando aún veía a Luis activo.
        for (sql, args) in sql_quitar_trabajador() {
            let valores = args
                .iter()
                .map(|a| match a {
                    ArgQuitar::T => Value::Text(ana.id_trabajador.clone()),
                    ArgQuitar::U => Value::Text(ana.id_usuario.clone()),
                })
                .collect::<Vec<_>>();
            sembrar(&db, &sql, valores).await;
        }
        let ana_activa = "SELECT COUNT(*) FROM Usuarios u JOIN Trabajadores t ON t.ID_Usuario = u.ID_Usuario \
             WHERE u.ID_Usuario = ?1 AND u.Estado = 'Activo' AND u.Archivado_En IS NULL \
             AND u.ID_Rol = '00000000-0000-7000-8000-000000000001';";
        assert_eq!(contar(&db, ana_activa, &ana.id_usuario).await, 1, "Ana sigue de administradora");

        // Ni desactivarla ni quitarle el rol desde la edición.
        let editar = |rol: &str, estado: &str| {
            vec![
                Value::Text(rol.to_string()),
                Value::Text(ana.email.clone()),
                Value::Text("Ana".into()),
                Value::Null,
                Value::Text(estado.to_string()),
                Value::Null,
                Value::Text(ana.id_usuario.clone()),
            ]
        };
        sembrar(&db, &sql_editar_usuario(false), editar(ADMIN, "Inactivo")).await;
        sembrar(&db, &sql_editar_usuario(false), editar(CAMARERO, "Activo")).await;
        assert_eq!(contar(&db, ana_activa, &ana.id_usuario).await, 1, "Ana sigue de administradora");

        // Con otro administrador activo, la misma edición sí se aplica.
        sembrar(
            &db,
            "UPDATE Usuarios SET Estado = 'Activo', Archivado_En = NULL WHERE ID_Usuario = ?1;",
            vec![Value::Text(luis.id_usuario.clone())],
        )
        .await;
        sembrar(&db, &sql_editar_usuario(false), editar(CAMARERO, "Activo")).await;
        assert_eq!(contar(&db, ana_activa, &ana.id_usuario).await, 0, "con Luis activo, Ana deja de serlo");
    }

    #[tokio::test]
    async fn nadie_se_elimina_a_si_mismo() {
        let (db, repo, _dir) = abrir().await;
        let ana = alta(&db, &repo, "ana@bar.test", ADMIN, "Activo").await;
        alta(&db, &repo, "luis@bar.test", ADMIN, "Activo").await;
        let r = tpv_application::use_cases::trabajadores::eliminar_trabajador(
            &repo,
            tpv_contracts::trabajadores::TrabajadorEliminarInput { id_trabajador: ana.id_trabajador.clone() },
            &ana.id_usuario,
        )
        .await;
        match r {
            Err(AppError::Conflict(m)) => {
                assert_eq!(m, tpv_application::use_cases::trabajadores::MSG_ELIMINAR_PROPIA_FICHA)
            }
            otro => panic!("{otro:?}"),
        }
    }
}

#[cfg(test)]
mod tests_cifrado {
    //! TRAB-03 — verificación de extremo a extremo sobre una BD real.
    //!
    //! Lo que se comprueba aquí no es la criptografía (eso está en
    //! `tpv-infra-licensing::field_crypto`), sino lo que de verdad puede salir mal al
    //! integrarla: que el texto cifrado llegue **a la columna** y **al outbox**. Si el
    //! cifrado se hiciera después de construir la sentencia, la BD local quedaría cifrada
    //! y la nube seguiría recibiendo el DNI en claro; ese fallo sólo se ve mirando el outbox.

    use std::sync::Arc;

    use crate::ejecutor::Value;
    use tpv_application::error::AppResult;
    use tpv_application::ports::field_cipher::FieldCipher;
    use tpv_application::ports::trabajadores::TrabajadoresRepository;
    use tpv_domain::trabajadores::TrabajadorNuevo;

    use super::SqliteTrabajadoresRepository;
    use crate::db::{Db, Reader};

    const ROL_ADMIN: &str = "00000000-0000-7000-8000-000000000001";
    const DNI: &str = "12345678Z";
    const IBAN: &str = "ES9121000418450200051332";
    const NSS: &str = "281234567840";
    const PREFIJO: &str = "FAKE:";

    /// Cifrador de juguete: invierte el texto y le pone un prefijo. No se usa el real a
    /// propósito —eso ya tiene sus tests— sino uno cuyo resultado se puede predecir en las
    /// aserciones, para que este test hable sólo del cableado.
    struct CipherFalso;

    impl FieldCipher for CipherFalso {
        fn encrypt(&self, plain: Option<&str>) -> AppResult<Option<String>> {
            Ok(plain.map(|v| {
                if v.is_empty() || v.starts_with(PREFIJO) {
                    v.to_string()
                } else {
                    format!("{PREFIJO}{}", v.chars().rev().collect::<String>())
                }
            }))
        }

        fn decrypt(&self, stored: Option<&str>) -> AppResult<Option<String>> {
            Ok(stored.map(|v| match v.strip_prefix(PREFIJO) {
                Some(resto) => resto.chars().rev().collect::<String>(),
                None => v.to_string(),
            }))
        }

        fn is_encrypted(&self, stored: &str) -> bool {
            stored.starts_with(PREFIJO)
        }
    }

    async fn abrir_db() -> (Arc<Db>, std::path::PathBuf) {
        let dir = crate::test_temp::dir_temporal("pii");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("data.db");
        let db = Db::open(path.to_str().unwrap()).await.unwrap();
        (db, dir)
    }

    fn nuevo(email: &str) -> TrabajadorNuevo {
        TrabajadorNuevo {
            id_rol: ROL_ADMIN.to_string(),
            email: email.to_string(),
            pin: "1234".to_string(),
            nombre: "Ada".to_string(),
            apellido: Some("Lovelace".to_string()),
            estado: "Activo".to_string(),
            dni: Some(DNI.to_string()),
            telefono: Some("600000000".to_string()),
            puesto: Some("Camarera".to_string()),
            iban: Some(IBAN.to_string()),
            numero_seguridad_social: Some(NSS.to_string()),
            fecha_inicio_contrato: None,
            fecha_fin_contrato: None,
            sin_pin: false,
        }
    }

    /// Columnas tal y como están guardadas, sin pasar por el repositorio.
    async fn columnas_crudas(db: &Arc<Db>) -> (String, String, String, String) {
        let conn = db.read().await;
        let mut rows = conn
            .query(
                "SELECT DNI, IBAN, Numero_Seguridad_Social, Telefono FROM Trabajadores LIMIT 1;",
                Vec::<Value>::new(),
            )
            .await
            .unwrap();
        let row = rows.next().await.unwrap().unwrap();
        let txt = |i: i32| match row.get_value(i).unwrap() {
            Value::Text(t) => t,
            otro => panic!("se esperaba texto, había {otro:?}"),
        };
        (txt(0), txt(1), txt(2), txt(3))
    }

    async fn primer_id(db: &Arc<Db>) -> String {
        let conn = db.read().await;
        let mut rows = conn
            .query(
                "SELECT ID_Trabajador FROM Trabajadores LIMIT 1;",
                Vec::<Value>::new(),
            )
            .await
            .unwrap();
        match rows.next().await.unwrap().unwrap().get_value(0).unwrap() {
            Value::Text(t) => t,
            otro => panic!("se esperaba texto, había {otro:?}"),
        }
    }

    #[tokio::test]
    async fn la_pii_se_guarda_cifrada_y_se_lee_en_claro() {
        let (db, _dir) = abrir_db().await;
        let repo =
            SqliteTrabajadoresRepository::with_cipher(db.clone(), Some(Arc::new(CipherFalso)));

        repo.create_trabajador(nuevo("ada@test.local")).await.unwrap();

        let (dni, iban, nss, telefono) = columnas_crudas(&db).await;

        assert!(dni.starts_with(PREFIJO), "DNI sin cifrar: {dni}");
        assert!(iban.starts_with(PREFIJO), "IBAN sin cifrar: {iban}");
        assert!(nss.starts_with(PREFIJO), "NSS sin cifrar: {nss}");
        assert!(!dni.contains(DNI));
        assert!(!iban.contains(IBAN));

        // El resto de columnas, intactas: sólo se cifra lo sensible.
        assert_eq!(telefono, "600000000");

        let detalle = repo.get_detail(&primer_id(&db).await).await.unwrap().unwrap();
        assert_eq!(detalle.dni.as_deref(), Some(DNI));
        assert_eq!(detalle.iban.as_deref(), Some(IBAN));
        assert_eq!(detalle.numero_seguridad_social.as_deref(), Some(NSS));
    }

    /// El test que justifica el diseño entero: si el cifrado ocurriera después de construir la
    /// sentencia, el outbox replicaría el DNI en claro y el cifrado no serviría de nada.
    #[tokio::test]
    async fn el_outbox_replica_texto_cifrado_no_el_dni_en_claro() {
        let (db, _dir) = abrir_db().await;
        let repo =
            SqliteTrabajadoresRepository::with_cipher(db.clone(), Some(Arc::new(CipherFalso)));

        repo.create_trabajador(nuevo("grace@test.local")).await.unwrap();

        let conn = db.read().await;
        let mut rows = conn
            .query("SELECT Statements_Json FROM _Sync_Outbox;", Vec::<Value>::new())
            .await
            .unwrap();

        let mut visto_cifrado = false;
        let mut filas = 0;

        while let Some(row) = rows.next().await.unwrap() {
            let payload = match row.get_value(0).unwrap() {
                Value::Text(t) => t,
                _ => continue,
            };
            filas += 1;
            assert!(!payload.contains(DNI), "el outbox lleva el DNI en claro: {payload}");
            assert!(!payload.contains(IBAN), "el outbox lleva el IBAN en claro: {payload}");
            assert!(!payload.contains(NSS), "el outbox lleva el nº SS en claro: {payload}");
            if payload.contains(PREFIJO) {
                visto_cifrado = true;
            }
        }

        assert!(filas > 0, "la escritura debería haber dejado algo en el outbox");
        assert!(visto_cifrado, "el outbox debería contener los valores cifrados");
    }

    #[tokio::test]
    async fn sin_cifrador_todo_sigue_como_antes() {
        let (db, _dir) = abrir_db().await;
        let repo = SqliteTrabajadoresRepository::new(db.clone());

        repo.create_trabajador(nuevo("sin@test.local")).await.unwrap();

        let (dni, iban, nss, _) = columnas_crudas(&db).await;
        assert_eq!(dni, DNI);
        assert_eq!(iban, IBAN);
        assert_eq!(nss, NSS);
    }

    /// Filas dadas de alta antes de activar el cifrado: el job las convierte, y es idempotente.
    #[tokio::test]
    async fn el_job_convierte_las_filas_antiguas_y_no_repite() {
        let (db, _dir) = abrir_db().await;

        SqliteTrabajadoresRepository::new(db.clone())
            .create_trabajador(nuevo("vieja@test.local"))
            .await
            .unwrap();

        let (dni_antes, _, _, _) = columnas_crudas(&db).await;
        assert_eq!(dni_antes, DNI, "de partida debe estar en claro");

        let repo =
            SqliteTrabajadoresRepository::with_cipher(db.clone(), Some(Arc::new(CipherFalso)));

        assert_eq!(repo.cifrar_pii_pendiente().await.unwrap(), 1);

        let (dni, iban, nss, _) = columnas_crudas(&db).await;
        assert!(dni.starts_with(PREFIJO));
        assert!(iban.starts_with(PREFIJO));
        assert!(nss.starts_with(PREFIJO));

        // Segunda pasada: no queda nada pendiente y el valor no se cifra dos veces.
        assert_eq!(repo.cifrar_pii_pendiente().await.unwrap(), 0);
        let (dni_final, _, _, _) = columnas_crudas(&db).await;
        assert_eq!(dni_final, dni);
    }

    /// Lo que se perdería con un nonce aleatorio: el UNIQUE dejaría de ver los duplicados.
    #[tokio::test]
    async fn el_unique_del_dni_sigue_detectando_duplicados() {
        let (db, _dir) = abrir_db().await;
        let repo =
            SqliteTrabajadoresRepository::with_cipher(db.clone(), Some(Arc::new(CipherFalso)));

        repo.create_trabajador(nuevo("uno@test.local")).await.unwrap();

        let segundo = repo.create_trabajador(nuevo("dos@test.local")).await;
        assert!(segundo.is_err(), "un DNI repetido debe seguir siendo un error");
    }
}

