//! Casos de uso de **pairing / identidad de dispositivo**. Validan/normalizan la entrada
//! e invocan el `PairingService`.

use serde_json::Value as JsonValue;

use tpv_contracts::licensing::{
    DesfaseReloj, DeviceIdentity, DeviceFirmarEmparejamientoArgs, HandySetTokenArgs, PairCreateResult,
    FirmaDispositivo, TpvServerPostJsonArgs,
};

use crate::error::{AppError, AppResult};
use crate::ports::configuracion::ConfiguracionRepository;
use crate::ports::licensing::{PairingService, ResultadoSubidaImagen};

fn requerido(input: &str, mensaje: &str) -> AppResult<String> {
    let out = input.trim().to_string();
    if out.is_empty() {
        return Err(AppError::validation(mensaje));
    }
    Ok(out)
}

fn normalize_mode(mode: &str) -> AppResult<String> {
    let m = requerido(mode, "Falta el modo del dispositivo.")?.to_lowercase();
    match m.as_str() {
        "anon" | "tpv" | "handy" => Ok(m),
        _ => Err(AppError::validation("Modo de dispositivo inválido.")),
    }
}

fn normalize_path(path: &str) -> AppResult<String> {
    let out = requerido(path, "Falta la ruta de la petición.")?;
    if !out.starts_with('/') {
        return Err(AppError::validation("La ruta de la petición tiene que empezar por «/»."));
    }
    Ok(out)
}

pub fn device_identity(svc: &dyn PairingService) -> AppResult<DeviceIdentity> {
    svc.device_identity()
}

pub fn firmar_emparejamiento(svc: &dyn PairingService, args: DeviceFirmarEmparejamientoArgs) -> AppResult<FirmaDispositivo> {
    if args.pair_code.len() != 6 || !args.pair_code.bytes().all(|b| b.is_ascii_digit()) {
        return Err(AppError::validation("El código debe tener seis cifras"));
    }
    svc.firmar_emparejamiento(args)
}

/// RELOJ-01: el desfase medido del reloj, para el aviso de la pantalla.
pub fn desfase_del_reloj(svc: &dyn PairingService) -> DesfaseReloj {
    DesfaseReloj { desfase_ms: svc.desfase_del_reloj_ms() }
}

pub fn handy_set_token(svc: &dyn PairingService, args: HandySetTokenArgs) -> AppResult<()> {
    let token = requerido(&args.token, "Falta el token de la Handy.")?;
    let tenant_id = requerido(&args.tenant_id, "Falta el negocio de la Handy.")?;
    svc.handy_set_token(&token, &tenant_id)
}

pub fn handy_get_tenant(svc: &dyn PairingService) -> AppResult<Option<String>> {
    svc.handy_get_tenant()
}

pub async fn tpv_server_post_json(
    svc: &dyn PairingService,
    args: TpvServerPostJsonArgs,
) -> AppResult<JsonValue> {
    let mode = normalize_mode(&args.mode)?;
    let path = normalize_path(&args.path)?;
    svc.tpv_server_post_json(&mode, &path, args.body).await
}

/// Genera (pide al worker) un nuevo código de emparejamiento para mostrarlo en el Main.
/// El dispositivo debe estar en modo TPV con licencia activa (lo exige el worker).
///
/// SEC-SESION: con las horas del enlace que el negocio tiene puestas (`Horas_Enlace_Handy`), que
/// son las que trabajará la Handy que se vincule con este código. Si no se pueden leer, no se
/// reparte ningún código: uno con otras horas no lo ha decidido nadie.
pub async fn pair_create(
    svc: &dyn PairingService,
    configuracion: &dyn ConfiguracionRepository,
) -> AppResult<PairCreateResult> {
    let horas = configuracion.get_business().await?.horas_enlace_handy;
    let horas = tpv_domain::configuracion::horas_enlace_validas(horas).map_err(AppError::validation)?;
    svc.pair_create(horas).await
}

/// Sube una imagen al bucket R2 vía el worker (PUT firmado). `mode` = `tpv`|`handy`.
///
/// AUD-06 · `negocio` es el del equipo al empezar la subida: el adaptador no la firma con el token
/// de otro negocio (ver el puerto).
pub async fn upload_image(
    svc: &dyn PairingService,
    mode: &str,
    path: &str,
    content_type: &str,
    bytes: Vec<u8>,
    negocio: &str,
) -> AppResult<ResultadoSubidaImagen> {
    let mode = normalize_mode(mode)?;
    let path = normalize_path(path)?;
    let content_type = requerido(content_type, "Falta el tipo de la imagen.")?;
    let negocio = requerido(negocio, "No se sabe de qué negocio es la imagen.")?;
    svc.upload_image(&mode, &path, &content_type, bytes, &negocio).await
}

/// Borra una imagen del bucket R2 vía el worker (DELETE firmado). `mode` = `tpv`|`handy`.
pub async fn delete_image(svc: &dyn PairingService, mode: &str, path: &str) -> AppResult<()> {
    let mode = normalize_mode(mode)?;
    let path = normalize_path(path)?;
    svc.delete_image(&mode, &path).await
}

/// Descarga los bytes de una imagen de R2 (R2 → Main). `mode` = `tpv`|`handy`; `rel_path` es la
/// ruta relativa de BD (`images/{subcarpeta}/{archivo}`). Devuelve `None` si aún no existe (404).
pub async fn download_image(
    svc: &dyn PairingService,
    mode: &str,
    rel_path: &str,
) -> AppResult<Option<Vec<u8>>> {
    let mode = normalize_mode(mode)?;
    let rel_path = requerido(rel_path, "Falta la ruta de la imagen.")?;
    svc.download_image(&mode, &rel_path).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normaliza_modos_admitidos() {
        assert_eq!(normalize_mode(" TPV ").unwrap(), "tpv");
        assert_eq!(normalize_mode("handy").unwrap(), "handy");
        assert!(normalize_mode("admin").is_err());
    }

    #[test]
    fn normaliza_path_y_rechaza_rutas_no_absolutas() {
        assert_eq!(normalize_path(" /v1/images/x ").unwrap(), "/v1/images/x");
        assert!(normalize_path("v1/images/x").is_err());
        assert!(normalize_path("   ").is_err());
    }

    #[test]
    fn requerido_recorta_el_valor() {
        assert_eq!(requerido("  tenant  ", "tenant").unwrap(), "tenant");
        assert!(requerido(" ", "tenant").is_err());
    }

    #[test]
    fn modo_es_insensible_a_mayusculas() {
        assert_eq!(normalize_mode("HaNdY").unwrap(), "handy");
        assert_eq!(normalize_mode("TpV").unwrap(), "tpv");
    }

    #[test]
    fn path_conserva_query_y_subruta_canonica() {
        assert_eq!(normalize_path(" /v1/sync/changes?since=10 ").unwrap(), "/v1/sync/changes?since=10");
    }

    /* ── SEC-SESION: el código de vinculación lleva las horas del enlace ─────────────────────── */

    use async_trait::async_trait;
    use std::sync::Mutex;
    use tpv_contracts::configuracion::{BusinessSettings, ContactSettings, TicketSettings};
    use tpv_contracts::licensing::ApiSignedHeaders;
    use tpv_domain::dinero::Dinero;

    /// Una nube que sólo sabe crear códigos, y anota con cuántas horas se le piden.
    #[derive(Default)]
    struct NubeDeCodigos {
        horas: Mutex<Vec<i64>>,
    }

    #[async_trait]
    impl PairingService for NubeDeCodigos {
        fn device_identity(&self) -> AppResult<DeviceIdentity> { unimplemented!("no usado") }
        fn firmar_hello(&self, _: &str, _: &str) -> AppResult<FirmaDispositivo> { unimplemented!("no usado") }
        fn firmar_emparejamiento(&self, _: DeviceFirmarEmparejamientoArgs) -> AppResult<FirmaDispositivo> { unimplemented!("no usado") }
        fn desfase_del_reloj_ms(&self) -> Option<i64> { None }
        fn handy_set_token(&self, _: &str, _: &str) -> AppResult<()> { unimplemented!("no usado") }
        fn handy_clear_token(&self) -> AppResult<()> { unimplemented!("no usado") }
        fn handy_get_tenant(&self) -> AppResult<Option<String>> { unimplemented!("no usado") }
        fn negocio_de_la_licencia(&self) -> AppResult<Option<String>> { unimplemented!("no usado") }
        fn tpv_server_signed_headers(&self, _: &str, _: &str, _: &str, _: &[u8]) -> AppResult<ApiSignedHeaders> { unimplemented!("no usado") }
        async fn tpv_server_post_json(&self, _: &str, _: &str, _: JsonValue) -> AppResult<JsonValue> { unimplemented!("no usado") }
        async fn pair_create(&self, horas_enlace: i64) -> AppResult<PairCreateResult> {
            self.horas.lock().unwrap().push(horas_enlace);
            Ok(PairCreateResult { ok: true, pair_code: "123456".into(), pair_secret: "s".into(), expires_at_ms: 0 })
        }
        async fn upload_image(&self, _: &str, _: &str, _: &str, _: Vec<u8>, _: &str) -> AppResult<ResultadoSubidaImagen> { unimplemented!("no usado") }
        async fn delete_image(&self, _: &str, _: &str) -> AppResult<()> { unimplemented!("no usado") }
        async fn download_image(&self, _: &str, _: &str) -> AppResult<Option<Vec<u8>>> { unimplemented!("no usado") }
    }

    /// El negocio con las horas del enlace que se le digan.
    struct Negocio(i64);

    #[async_trait]
    impl ConfiguracionRepository for Negocio {
        async fn get_business(&self) -> AppResult<BusinessSettings> {
            Ok(BusinessSettings {
                business_name: "Bar".into(),
                logo_data_url: None,
                direccion: String::new(),
                telefono: String::new(),
                cif: String::new(),
                mensaje_footer: String::new(),
                iva_percent: 10.0,
                umbral_descuadre: Dinero::de_centimos(0),
                razon_social: String::new(),
                descripcion_op: String::new(),
                limite_simplif: Dinero::de_centimos(300_000),
                verifactu_entorno: "produccion".into(),
                reserva_duracion_min: 120,
                reserva_solape: "avisar".into(),
                reserva_no_vino_min: 0,
                zona_horaria: "Europe/Madrid".into(),
                horas_enlace_handy: self.0,
            })
        }
        async fn get_ticket(&self) -> AppResult<TicketSettings> { unimplemented!("no usado") }
        async fn get_contact(&self) -> AppResult<ContactSettings> { unimplemented!("no usado") }
        async fn patch_business(&self, _: &JsonValue) -> AppResult<()> { unimplemented!("no usado") }
        async fn patch_ticket(&self, _: &JsonValue) -> AppResult<()> { unimplemented!("no usado") }
        async fn patch_contact(&self, _: &JsonValue) -> AppResult<()> { unimplemented!("no usado") }
    }

    #[tokio::test]
    async fn el_codigo_de_vinculacion_lleva_las_horas_del_negocio() {
        let nube = NubeDeCodigos::default();
        pair_create(&nube, &Negocio(12)).await.unwrap();
        assert_eq!(*nube.horas.lock().unwrap(), vec![12]);
    }

    /// Unas horas fuera de rango no las ha decidido nadie: no se reparte ningún código.
    #[tokio::test]
    async fn con_unas_horas_que_no_valen_no_se_reparte_ningun_codigo() {
        let nube = NubeDeCodigos::default();
        for horas in [0, 721] {
            let e = pair_create(&nube, &Negocio(horas)).await.expect_err("fuera de rango");
            assert!(matches!(e, AppError::Validation(_)), "{e:?}");
        }
        assert!(nube.horas.lock().unwrap().is_empty());
    }
}
