import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements } from "better-auth/plugins/admin/access";

// Lo que se puede hacer en el sistema. El sistema maneja dos roles:
// - admin: gestiona todas las secciones de /dashboard, incluido Control de lotes
// - cliente: solo entra a /cliente y consulta sus propias mascotas, citas, carnet e insumos
const todas = ["ver", "crear", "editar", "eliminar"] as const;

export const ac = createAccessControl({
  ...defaultStatements,
  inventario: todas,
  lotes: todas,
  proveedores: todas,
  clientes: todas,
  citas: todas,
  empleados: todas,
  historial: ["ver"] as const,
});

export const roles = {
  admin: ac.newRole({
    ...adminAc.statements,
    inventario: ["ver", "crear", "editar", "eliminar"],
    lotes: ["ver", "crear", "editar", "eliminar"],
    proveedores: ["ver", "crear", "editar", "eliminar"],
    clientes: ["ver", "crear", "editar", "eliminar"],
    citas: ["ver", "crear", "editar"],
    empleados: ["ver", "crear", "editar", "eliminar"],
    historial: ["ver"],
  }),
  // Los clientes no entran a /dashboard: tienen su panel en /cliente, donde solo ven y
  // cambian sus mascotas, sus citas, su carnet y el respaldo de insumos aplicados
  cliente: ac.newRole({}),
};

export type Rol = keyof typeof roles;
export type RolPersonal = "admin";
export type Seccion =
  | "inventario"
  | "lotes"
  | "proveedores"
  | "clientes"
  | "citas"
  | "empleados"
  | "historial";

export const rolesPersonal: readonly RolPersonal[] = ["admin"];

// Cómo se muestra cada rol en el sidebar y en Mi cuenta
export const nombreRol: Record<Rol, string> = {
  admin: "Admin",
  cliente: "Cliente",
};

export const esCliente = (rol: string | null | undefined) => rol === "cliente";
export const esAdmin = (rol: string | null | undefined) => rol === "admin";

// A dónde va cada quien al entrar: el admin al dashboard y los clientes a su panel
export const inicioDe = (rol: string | null | undefined) => (esCliente(rol) ? "/cliente" : "/dashboard");

// Lo que su rol le deja hacer en una sección, p. ej. acciones(user.role, "lotes")
export const acciones = (rol: string | null | undefined, seccion: Seccion) =>
  (roles[rol as Rol]?.statements[seccion as keyof (typeof roles)[Rol]["statements"]] ??
    []) as readonly string[];
