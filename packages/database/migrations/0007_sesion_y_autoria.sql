-- SEC-SESION: lo que dura el enlace para trabajar de una Handy, en horas desde que se vincula (8
-- por defecto, de 1 a 720). La Main lo manda a la nube al crear el codigo de vinculacion, y la nube
-- lo apunta en el dispositivo al darlo de alta: cambiarlo no alarga ni acorta lo ya vinculado. Se
-- cambia en Configuracion -> Vincular Handy, solo el administrador.
ALTER TABLE Business_Settings ADD COLUMN Horas_Enlace_Handy INTEGER NOT NULL DEFAULT 8
  CHECK (Horas_Enlace_Handy BETWEEN 1 AND 720);

-- RI-28-AUD: quien hizo cada cosa, como ID de USUARIO (la sesion siempre lo tiene; la ficha de
-- trabajador puede faltar), igual que Pagos.Anulado_Por y Cierres_Caja.Reabierto_Por. Lo pone quien
-- escribe, desde la sesion (en la Main la de Rust, en la nube la sesion personal), nunca desde lo
-- que manda el cliente. NULL en lo de antes de esta migracion.
--
-- Comandas.Abierta_Por: quien abrio la comanda. Solo en el INSERT: no cambia aunque cambie el
-- responsable (ID_Trabajador).
ALTER TABLE Comandas ADD COLUMN Abierta_Por TEXT REFERENCES Usuarios(ID_Usuario) ON DELETE SET NULL;

-- Detalle_Comanda.Anadida_Por: quien anadio la linea. Va en la propia linea y solo en su INSERT:
-- una linea puede pasar a otra comanda (la baja de un cobro la devuelve a la mesa) y la sigue.
ALTER TABLE Detalle_Comanda ADD COLUMN Anadida_Por TEXT REFERENCES Usuarios(ID_Usuario) ON DELETE SET NULL;

-- Tarea_Asignaciones.Finalizada_Por: quien la marco finalizada, el propio asignado o quien gestiona
-- las tareas. Se escribe al pasar de PENDIENTE a finalizada y no se vuelve a tocar.
ALTER TABLE Tarea_Asignaciones ADD COLUMN Finalizada_Por TEXT REFERENCES Usuarios(ID_Usuario) ON DELETE SET NULL;
