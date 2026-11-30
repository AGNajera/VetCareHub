-- Unifica los roles internos a un solo rol 'admin' (manteniendo 'cliente') e integra el
-- módulo de Control de lotes: recepción por lote y entrega del proveedor, kardex inmutable
-- de movimientos ligados a citas/mascotas/clientes/empleados, y bitácora de auditoría.

update "user"
set role = 'admin', "updatedAt" = now()
where role is distinct from 'cliente';

-- Lotes recibidos de proveedores para productos del inventario
create table lotes (
  id uuid primary key default gen_random_uuid(),
  producto_id uuid not null references inventario (id) on delete restrict,
  proveedor_id uuid not null references proveedores (id) on delete restrict,
  codigo_lote text not null check (length(trim(codigo_lote)) > 0),
  folio_entrega text not null check (length(trim(folio_entrega)) > 0),
  fecha_recepcion date not null default current_date,
  fecha_caducidad date,
  cantidad_inicial integer not null check (cantidad_inicial > 0),
  cantidad_disponible integer not null check (cantidad_disponible >= 0),
  estado text not null default 'activo'
    check (estado in ('activo', 'agotado', 'cuarentena', 'anulado')),
  recibido_por_id text not null references "user" (id) on delete restrict,
  notas text,
  anulado_por_id text references "user" (id) on delete restrict,
  motivo_anulacion text,
  anulado_en timestamptz,
  creado_en timestamptz not null default now(),
  actualizado_en timestamptz not null default now()
);

create index lotes_codigo_idx on lotes (lower(codigo_lote));
create index lotes_folio_idx on lotes (lower(folio_entrega));
create index lotes_producto_caducidad_idx on lotes (producto_id, fecha_caducidad nulls last);
create index lotes_proveedor_idx on lotes (proveedor_id);
create index lotes_recibido_por_idx on lotes (recibido_por_id);

-- Movimientos inmutables del ciclo de vida de cada lote (entradas, dispensaciones, mermas,
-- ajustes, correcciones y anulaciones). Ningún registro puede eliminarse físicamente.
create table movimientos_lotes (
  id uuid primary key default gen_random_uuid(),
  lote_id uuid not null references lotes (id) on delete restrict,
  tipo text not null
    check (tipo in ('entrada', 'dispensacion', 'merma', 'ajuste', 'correccion', 'anulacion')),
  cantidad integer not null check (cantidad <> 0),
  saldo_lote integer not null check (saldo_lote >= 0),
  cita_id uuid references citas (id) on delete restrict,
  mascota_id uuid references mascotas (id) on delete restrict,
  cliente_id text references "user" (id) on delete restrict,
  empleado_id text not null references "user" (id) on delete restrict,
  estado text not null default 'vigente'
    check (estado in ('vigente', 'corregido', 'anulado')),
  movimiento_origen_id uuid references movimientos_lotes (id) on delete restrict,
  motivo text not null check (length(trim(motivo)) > 0),
  creado_en timestamptz not null default now(),
  constraint movimientos_dispensacion_requiere_servicio check (
    tipo <> 'dispensacion'
    or (cita_id is not null and mascota_id is not null and cliente_id is not null and cantidad < 0)
  )
);

create index movimientos_lotes_lote_idx on movimientos_lotes (lote_id, creado_en desc);
create index movimientos_lotes_cliente_idx
  on movimientos_lotes (cliente_id, creado_en desc)
  where cliente_id is not null;
create index movimientos_lotes_cita_idx
  on movimientos_lotes (cita_id)
  where cita_id is not null;
create index movimientos_lotes_empleado_idx on movimientos_lotes (empleado_id);
create index movimientos_lotes_origen_idx
  on movimientos_lotes (movimiento_origen_id)
  where movimiento_origen_id is not null;

-- Bitácora de auditoría: toda creación, edición, cuarentena, corrección o anulación
-- conserva los valores anteriores y nuevos junto con el empleado y el motivo.
create table auditoria_lotes (
  id uuid primary key default gen_random_uuid(),
  entidad text not null check (entidad in ('lote', 'movimiento')),
  entidad_id uuid not null,
  accion text not null
    check (accion in ('crear', 'editar', 'cuarentena', 'reactivar', 'corregir', 'anular')),
  empleado_id text not null references "user" (id) on delete restrict,
  motivo text not null check (length(trim(motivo)) > 0),
  datos_anteriores jsonb,
  datos_nuevos jsonb,
  creado_en timestamptz not null default now()
);

create index auditoria_lotes_entidad_idx
  on auditoria_lotes (entidad, entidad_id, creado_en desc);

-- Blindaje en PostgreSQL: prohibido borrar historial de lotes, movimientos o auditoría
create or replace function impedir_borrado_control_lotes()
returns trigger
language plpgsql
as $$
begin
  raise exception 'Prohibido eliminar registros de %; usa anulación o corrección con motivo.', tg_table_name;
end;
$$;

create trigger lotes_sin_borrado
  before delete on lotes
  for each row execute function impedir_borrado_control_lotes();

create trigger movimientos_lotes_sin_borrado
  before delete on movimientos_lotes
  for each row execute function impedir_borrado_control_lotes();

create trigger auditoria_lotes_sin_borrado
  before delete on auditoria_lotes
  for each row execute function impedir_borrado_control_lotes();
