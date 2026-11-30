import type { PoolClient } from "pg";
import { pool } from "./db";
import type { Especie, Estado as EstadoCita, Servicio } from "./citas";
import {
  accionesAuditoria,
  estadosLote,
  estadosMovimiento,
  tiposMovimiento,
  type AccionAuditoria,
  type EstadoLote,
  type EstadoMovimiento,
  type TipoMovimiento,
} from "./lotes-catalogo";

export {
  accionesAuditoria,
  estadosLote,
  estadosMovimiento,
  tiposMovimiento,
  type AccionAuditoria,
  type EstadoLote,
  type EstadoMovimiento,
  type TipoMovimiento,
};

export type LoteResumen = {
  id: string;
  producto_id: string;
  producto: string;
  categoria: string;
  unidad: string;
  proveedor_id: string;
  proveedor: string;
  proveedor_rfc: string | null;
  proveedor_contacto: string | null;
  proveedor_telefono: string | null;
  codigo_lote: string;
  folio_entrega: string;
  fecha_recepcion: string;
  fecha_caducidad: string | null;
  cantidad_inicial: number;
  cantidad_disponible: number;
  dispensado: number;
  clientes_afectados: number;
  estado: EstadoLote;
  recibido_por_id: string;
  recibido_por: string;
  recibido_por_puesto: string | null;
  notas: string | null;
  anulado_por: string | null;
  motivo_anulacion: string | null;
  anulado_en: string | null;
  creado_en: string;
};

export type ClienteAfectadoLote = {
  movimiento_id: string;
  lote_id: string;
  codigo_lote: string;
  folio_entrega: string;
  producto: string;
  unidad: string;
  cliente_id: string;
  cliente: string;
  correo: string;
  telefono: string | null;
  mascota_id: string;
  mascota: string;
  especie: Especie;
  cita_id: string;
  cita_fecha: string;
  cita_hora: string;
  cita_servicio: Servicio;
  cantidad: number;
  empleado_id: string;
  empleado: string;
  empleado_puesto: string | null;
  estado: EstadoMovimiento;
  motivo: string;
  creado_en: string;
};

export type OrigenClienteItem = {
  movimiento_id: string;
  movimiento_origen_id: string | null;
  cantidad: number;
  estado: EstadoMovimiento;
  motivo: string;
  creado_en: string;
  cita_id: string;
  cita_fecha: string;
  cita_hora: string;
  cita_servicio: Servicio;
  cita_estado: EstadoCita;
  mascota_id: string;
  mascota: string;
  especie: Especie;
  lote_id: string;
  codigo_lote: string;
  folio_entrega: string;
  fecha_recepcion: string;
  fecha_caducidad: string | null;
  lote_estado: EstadoLote;
  producto_id: string;
  producto: string;
  categoria: string;
  unidad: string;
  proveedor_id: string;
  proveedor: string;
  proveedor_rfc: string | null;
  proveedor_contacto: string | null;
  recibido_por: string;
  recibido_por_puesto: string | null;
  aplicado_por: string;
  aplicado_por_puesto: string | null;
};

export type EntradaAuditoria = {
  id: string;
  entidad: "lote" | "movimiento";
  entidad_id: string;
  accion: AccionAuditoria;
  empleado: string;
  empleado_puesto: string | null;
  motivo: string;
  datos_anteriores: Record<string, unknown> | null;
  datos_nuevos: Record<string, unknown> | null;
  creado_en: string;
};

export const estadoLoteSegunSaldo = (disponible: number, actual: EstadoLote): EstadoLote => {
  if (actual === "cuarentena" || actual === "anulado") return actual;
  return disponible === 0 ? "agotado" : "activo";
};

// Sincroniza existencias (por delta) y próxima caducidad activa del producto en inventario
export const sincronizarInventarioProducto = async (
  client: PoolClient,
  productoId: string,
  deltaCantidad: number,
) => {
  await client.query(
    `update inventario
     set cantidad = greatest(0, cantidad + $2),
         caducidad = coalesce(
           (select min(fecha_caducidad)
            from lotes
            where producto_id = $1
              and estado = 'activo'
              and cantidad_disponible > 0
              and fecha_caducidad is not null),
           caducidad
         ),
         actualizado_en = now()
     where id = $1`,
    [productoId, deltaCantidad],
  );
};

// Pregunta 1: ¿Qué clientes se vieron afectados por un lote específico?
export const consultarAfectadosPorLote = async (busqueda: string) => {
  const limpio = busqueda.trim();
  if (!limpio) return { lotes: [] as LoteResumen[], afectados: [] as ClienteAfectadoLote[] };

  const esUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(limpio);

  const { rows: lotes } = await pool.query<LoteResumen>(
    `select l.id, l.producto_id, i.nombre as producto, i.categoria, i.unidad,
            l.proveedor_id, p.nombre as proveedor, p.rfc as proveedor_rfc,
            p.contacto as proveedor_contacto, p.telefono as proveedor_telefono,
            l.codigo_lote, l.folio_entrega,
            to_char(l.fecha_recepcion, 'YYYY-MM-DD') as fecha_recepcion,
            to_char(l.fecha_caducidad, 'YYYY-MM-DD') as fecha_caducidad,
            l.cantidad_inicial, l.cantidad_disponible,
            coalesce((
              select sum(abs(mv.cantidad))::int
              from movimientos_lotes mv
              where mv.lote_id = l.id and mv.tipo = 'dispensacion' and mv.estado = 'vigente'
            ), 0) as dispensado,
            coalesce((
              select count(distinct mv.cliente_id)::int
              from movimientos_lotes mv
              where mv.lote_id = l.id and mv.tipo = 'dispensacion' and mv.estado = 'vigente'
            ), 0) as clientes_afectados,
            l.estado, l.recibido_por_id,
            rec.name as recibido_por, rec.puesto as recibido_por_puesto,
            l.notas, anu.name as anulado_por, l.motivo_anulacion,
            to_char(l.anulado_en at time zone 'America/Mexico_City', 'YYYY-MM-DD HH24:MI') as anulado_en,
            to_char(l.creado_en at time zone 'America/Mexico_City', 'YYYY-MM-DD HH24:MI') as creado_en
     from lotes l
     join inventario i on i.id = l.producto_id
     join proveedores p on p.id = l.proveedor_id
     join "user" rec on rec.id = l.recibido_por_id
     left join "user" anu on anu.id = l.anulado_por_id
     where ($2::boolean and l.id::text = $1)
        or lower(l.codigo_lote) = lower($1)
        or lower(l.codigo_lote) like '%' || lower($1) || '%'
        or lower(l.folio_entrega) like '%' || lower($1) || '%'
     order by (lower(l.codigo_lote) = lower($1)) desc, l.fecha_recepcion desc, l.creado_en desc
     limit 20`,
    [limpio, esUuid],
  );

  if (lotes.length === 0) return { lotes, afectados: [] as ClienteAfectadoLote[] };

  const loteIds = lotes.map((l) => l.id);
  const { rows: afectados } = await pool.query<ClienteAfectadoLote>(
    `select mv.id as movimiento_id, l.id as lote_id, l.codigo_lote, l.folio_entrega,
            i.nombre as producto, i.unidad,
            cli.id as cliente_id, cli.name as cliente, cli.email as correo, cli.telefono,
            m.id as mascota_id, m.nombre as mascota, m.especie,
            c.id as cita_id, to_char(c.fecha, 'YYYY-MM-DD') as cita_fecha,
            to_char(c.hora, 'HH24:MI') as cita_hora, c.servicio as cita_servicio,
            abs(mv.cantidad)::int as cantidad,
            emp.id as empleado_id, emp.name as empleado, emp.puesto as empleado_puesto,
            mv.estado, mv.motivo,
            to_char(mv.creado_en at time zone 'America/Mexico_City', 'YYYY-MM-DD HH24:MI') as creado_en
     from movimientos_lotes mv
     join lotes l on l.id = mv.lote_id
     join inventario i on i.id = l.producto_id
     join "user" cli on cli.id = mv.cliente_id
     join mascotas m on m.id = mv.mascota_id
     join citas c on c.id = mv.cita_id
     join "user" emp on emp.id = mv.empleado_id
     where mv.lote_id = any($1::uuid[])
       and mv.tipo = 'dispensacion'
     order by (mv.estado = 'vigente') desc, c.fecha desc, c.hora desc, mv.creado_en desc`,
    [loteIds],
  );

  return { lotes, afectados };
};

// Pregunta 2: ¿De qué proveedor y entrega salió lo que se usó con un cliente puntual?
// También respalda la vista de solo lectura del cliente (/cliente/insumos).
export const consultarOrigenPorCliente = async (clienteId: string) => {
  const [{ rows: clientes }, { rows: registros }] = await Promise.all([
    pool.query<{ id: string; nombre: string; correo: string; telefono: string | null }>(
      `select id, name as nombre, email as correo, telefono
       from "user"
       where id = $1 and role = 'cliente'`,
      [clienteId],
    ),
    pool.query<OrigenClienteItem>(
      `select mv.id as movimiento_id, mv.movimiento_origen_id,
              abs(mv.cantidad)::int as cantidad, mv.estado, mv.motivo,
              to_char(mv.creado_en at time zone 'America/Mexico_City', 'YYYY-MM-DD HH24:MI') as creado_en,
              c.id as cita_id, to_char(c.fecha, 'YYYY-MM-DD') as cita_fecha,
              to_char(c.hora, 'HH24:MI') as cita_hora, c.servicio as cita_servicio,
              c.estado as cita_estado,
              m.id as mascota_id, m.nombre as mascota, m.especie,
              l.id as lote_id, l.codigo_lote, l.folio_entrega,
              to_char(l.fecha_recepcion, 'YYYY-MM-DD') as fecha_recepcion,
              to_char(l.fecha_caducidad, 'YYYY-MM-DD') as fecha_caducidad,
              l.estado as lote_estado,
              i.id as producto_id, i.nombre as producto, i.categoria, i.unidad,
              p.id as proveedor_id, p.nombre as proveedor, p.rfc as proveedor_rfc,
              p.contacto as proveedor_contacto,
              rec.name as recibido_por, rec.puesto as recibido_por_puesto,
              emp.name as aplicado_por, emp.puesto as aplicado_por_puesto
       from movimientos_lotes mv
       join citas c on c.id = mv.cita_id
       join mascotas m on m.id = mv.mascota_id
       join lotes l on l.id = mv.lote_id
       join inventario i on i.id = l.producto_id
       join proveedores p on p.id = l.proveedor_id
       join "user" rec on rec.id = l.recibido_por_id
       join "user" emp on emp.id = mv.empleado_id
       where mv.cliente_id = $1
         and mv.tipo = 'dispensacion'
       order by (mv.estado = 'vigente') desc, c.fecha desc, c.hora desc, mv.creado_en desc`,
      [clienteId],
    ),
  ]);

  return { cliente: clientes[0] ?? null, registros };
};

// Bitácora de auditoría para un lote o un movimiento específico
export const consultarAuditoriaLotes = async (entidad: "lote" | "movimiento", entidadId: string) => {
  const { rows } = await pool.query<EntradaAuditoria>(
    `select a.id, a.entidad, a.entidad_id, a.accion,
            u.name as empleado, u.puesto as empleado_puesto,
            a.motivo, a.datos_anteriores, a.datos_nuevos,
            to_char(a.creado_en at time zone 'America/Mexico_City', 'YYYY-MM-DD HH24:MI') as creado_en
     from auditoria_lotes a
     join "user" u on u.id = a.empleado_id
     where a.entidad = $1 and a.entidad_id = $2
     order by a.creado_en desc`,
    [entidad, entidadId],
  );
  return rows;
};
