// Catálogos y tipos compartidos de Control de lotes (seguros para servidor y navegador)

export const estadosLote = {
  activo: "Activo",
  agotado: "Agotado",
  cuarentena: "En cuarentena",
  anulado: "Anulado",
} as const;

export const tiposMovimiento = {
  entrada: "Entrada de lote",
  dispensacion: "Dispensación en servicio",
  merma: "Merma",
  ajuste: "Ajuste de conteo",
  correccion: "Reversión por corrección",
  anulacion: "Anulación / reversión",
} as const;

export const estadosMovimiento = {
  vigente: "Vigente",
  corregido: "Corregido",
  anulado: "Anulado",
} as const;

export const accionesAuditoria = {
  crear: "Registro",
  editar: "Edición",
  cuarentena: "Cuarentena",
  reactivar: "Reactivación",
  corregir: "Corrección",
  anular: "Anulación",
} as const;

export type EstadoLote = keyof typeof estadosLote;
export type TipoMovimiento = keyof typeof tiposMovimiento;
export type EstadoMovimiento = keyof typeof estadosMovimiento;
export type AccionAuditoria = keyof typeof accionesAuditoria;
