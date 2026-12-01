-- SEC-SESION · El enlace para trabajar de cada Handy: N horas desde que se vincula.
--
-- `devices.enlace_hasta_ms`: hasta cuándo puede trabajar esa Handy. Lo escribe el alta de la Handy
-- al recoger su token (vincular, y volver a vincular, lo renueva); ni el alta de la Main ni la
-- renovación del token lo tocan. NULL: sin enlace, y una Handy así no trabaja hasta que la vuelvan a
-- vincular (las vinculadas antes de esta columna quedan así). En la Main (rol `tpv`) no se mira.
-- `pair_requests.horas_enlace`: las horas que manda la Main al crear el código (el ajuste
-- `Horas_Enlace_Handy` de su negocio). NULL: las de siempre, 8.
ALTER TABLE devices ADD COLUMN enlace_hasta_ms INTEGER;
ALTER TABLE pair_requests ADD COLUMN horas_enlace INTEGER;
