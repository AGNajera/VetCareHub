import { ActionError, defineAction, type ActionAPIContext } from "astro:actions";
import { z } from "astro/zod";
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { APIError } from "better-auth/api";
import { auth } from "../lib/auth";
import { pool } from "../lib/db";
import { acciones, esCliente, type Seccion } from "../lib/permisos";
import { ahoraEnClinica, claves, especies, estados, horarios, servicios } from "../lib/citas";
import {
  consultarAfectadosPorLote,
  consultarAuditoriaLotes,
  consultarOrigenPorCliente,
  estadoLoteSegunSaldo,
  sincronizarInventarioProducto,
  type EstadoLote,
} from "../lib/lotes";

// Lo que cambia el inventario, los proveedores, los clientes y las citas. Cada acción
// revisa en el servidor que el rol de quien la pide tenga el permiso (src/lib/permisos.ts);
// los botones que se ocultan en la página son solo para no ofrecer lo que no se puede hacer

const exigir = ({ locals }: ActionAPIContext, seccion: Seccion, accion: string) => {
  if (!locals.user) throw new ActionError({ code: "UNAUTHORIZED" });
  if (!acciones(locals.user.role, seccion).includes(accion)) {
    throw new ActionError({ code: "FORBIDDEN", message: "Tu rol no puede hacer esto." });
  }
};

// Las acciones de mascotas y citas las usan el personal y los clientes. Devuelve el id del
// cliente que la pide, o null si es del personal (y entonces revisa su permiso)
const clienteOPermiso = (context: ActionAPIContext, seccion: Seccion, accion: string) => {
  const { user } = context.locals;
  if (!user) throw new ActionError({ code: "UNAUTHORIZED" });
  if (esCliente(user.role)) return user.id;
  exigir(context, seccion, accion);
  return null;
};

// Contraseña al azar para las cuentas de clientes: 12 caracteres de letras, números, - y _
const passwordAlAzar = () => randomBytes(9).toString("base64url");

// En local también anota el correo y la contraseña en cuentas.local.txt
const guardarEnArchivoLocal = (correo: string, password: string) => {
  if (process.env.VERCEL) return;
  try {
    appendFileSync("cuentas.local.txt", `${correo}\t${password}\n`, "utf8");
  } catch {
    // En entornos de solo lectura se ignora sin interrumpir la acción
  }
};

// 23505: se repitió un valor único; 23503: referencia protegida por historial (on delete restrict)
const esRepetido = (error: unknown) => (error as { code?: string }).code === "23505";
const esReferenciado = (error: unknown) => (error as { code?: string }).code === "23503";

const horarioOcupado = () =>
  new ActionError({ code: "CONFLICT", message: "Ese horario ya está ocupado. Elige otro." });

// Los mensajes que no se escriben a mano, también en español
z.config(z.locales.es());

// Astro manda los campos vacíos de un formulario como null; uno con solo espacios llega
// como "". En la base los dos van como null
const opcional = z
  .string()
  .trim()
  .nullish()
  .transform((valor) => valor || null);

const categorias = ["medicamento", "vacuna", "material", "alimento", "higiene"] as const;

export const server = {
  inventario: {
    crear: defineAction({
      accept: "form",
      input: z.object({
        nombre: z.string().trim().min(1, "Escribe el nombre del producto."),
        categoria: z.enum(categorias, "Elige una categoría."),
        unidad: z.string().trim().min(1, "Escribe cómo se cuenta: pieza, caja, frasco…"),
        cantidad: z.coerce.number().int().min(0, "La cantidad no puede ser negativa."),
        stock_minimo: z.coerce.number().int().min(0, "El mínimo no puede ser negativo."),
        precio: z.coerce.number().min(0, "El precio no puede ser negativo."),
        caducidad: opcional,
        proveedor_id: opcional.pipe(z.uuid().nullable()),
      }),
      handler: async (producto, context) => {
        exigir(context, "inventario", "crear");
        await pool.query(
          `insert into inventario
             (nombre, categoria, unidad, cantidad, stock_minimo, precio, caducidad, proveedor_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            producto.nombre,
            producto.categoria,
            producto.unidad,
            producto.cantidad,
            producto.stock_minimo,
            producto.precio,
            producto.caducidad,
            producto.proveedor_id,
          ],
        );
      },
    }),

    // Suma o resta una pieza. Se hace en la base (cantidad + 1) y no con el número que
    // tiene la página, por si dos personas lo cambian al mismo tiempo
    ajustar: defineAction({
      input: z.object({ id: z.uuid(), cambio: z.union([z.literal(1), z.literal(-1)]) }),
      handler: async ({ id, cambio }, context) => {
        exigir(context, "inventario", "editar");
        const { rows } = await pool.query<{ cantidad: number; stock_minimo: number }>(
          `update inventario
           set cantidad = cantidad + $2, actualizado_en = now()
           where id = $1 and activo and cantidad + $2 >= 0
           returning cantidad, stock_minimo`,
          [id, cambio],
        );
        if (!rows[0]) {
          throw new ActionError({ code: "BAD_REQUEST", message: "Ya no quedan existencias." });
        }
        return rows[0];
      },
    }),

    activar: defineAction({
      input: z.object({ id: z.uuid(), activo: z.boolean() }),
      handler: async ({ id, activo }, context) => {
        exigir(context, "inventario", "editar");
        await pool.query(
          "update inventario set activo = $2, actualizado_en = now() where id = $1",
          [id, activo],
        );
      },
    }),
  },

  proveedores: {
    // Crea uno nuevo o, si trae id, edita ese
    guardar: defineAction({
      accept: "form",
      input: z.object({
        id: opcional.pipe(z.uuid().nullable()),
        nombre: z.string().trim().min(1, "Escribe el nombre del proveedor."),
        razon_social: opcional,
        rfc: opcional
          .transform((rfc) => rfc?.toUpperCase() ?? null)
          .pipe(
            z
              .string()
              .regex(/^[A-ZÑ&]{3,4}[0-9]{6}[A-Z0-9]{3}$/, "El RFC no tiene el formato correcto.")
              .nullable(),
          ),
        contacto: opcional,
        telefono: opcional,
        correo: opcional.pipe(z.email("El correo no es válido.").nullable()),
        direccion: opcional,
        ciudad: opcional,
        estado: opcional,
        codigo_postal: opcional.pipe(
          z.string().regex(/^[0-9]{5}$/, "El código postal lleva 5 números.").nullable(),
        ),
        dias_credito: z.coerce.number().int().min(0, "Los días de crédito no pueden ser negativos."),
        sitio_web: opcional,
      }),
      handler: async ({ id, ...p }, context) => {
        exigir(context, "proveedores", id ? "editar" : "crear");
        const valores = [
          p.nombre,
          p.razon_social,
          p.rfc,
          p.contacto,
          p.telefono,
          p.correo,
          p.direccion,
          p.ciudad,
          p.estado,
          p.codigo_postal,
          p.dias_credito,
          p.sitio_web,
        ];
        try {
          if (id) {
            await pool.query(
              `update proveedores set
                 nombre = $2, razon_social = $3, rfc = $4, contacto = $5, telefono = $6,
                 correo = $7, direccion = $8, ciudad = $9, estado = $10, codigo_postal = $11,
                 dias_credito = $12, sitio_web = $13, actualizado_en = now()
               where id = $1`,
              [id, ...valores],
            );
          } else {
            await pool.query(
              `insert into proveedores
                 (nombre, razon_social, rfc, contacto, telefono, correo, direccion, ciudad,
                  estado, codigo_postal, dias_credito, sitio_web)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
              valores,
            );
          }
        } catch (error) {
          // 23505: ya hay otro proveedor con ese nombre (la columna es unique)
          if (esRepetido(error)) {
            throw new ActionError({
              code: "CONFLICT",
              message: `Ya hay un proveedor que se llama ${p.nombre}.`,
            });
          }
          throw error;
        }
      },
    }),

    // Sus productos se quedan en el inventario, sin proveedor (on delete set null), salvo si
    // ya tiene lotes registrados en Control de lotes (on delete restrict para no perder historial)
    borrar: defineAction({
      input: z.object({ id: z.uuid() }),
      handler: async ({ id }, context) => {
        exigir(context, "proveedores", "eliminar");
        try {
          await pool.query("delete from proveedores where id = $1", [id]);
        } catch (error) {
          if (esReferenciado(error)) {
            throw new ActionError({
              code: "CONFLICT",
              message:
                "No se puede eliminar este proveedor porque tiene lotes registrados en el historial.",
            });
          }
          throw error;
        }
      },
    }),
  },

  clientes: {
    // Crea la cuenta de un cliente o, si trae id, corrige sus datos. Al crearla se le da
    // una contraseña al azar, que se devuelve una sola vez para que se la pasen; luego él
    // la cambia en Mi cuenta
    guardar: defineAction({
      accept: "form",
      input: z.object({
        id: opcional,
        nombre: z.string().trim().min(1, "Escribe el nombre del cliente."),
        correo: z.string().trim().toLowerCase().pipe(z.email("El correo no es válido.")),
        telefono: opcional,
      }),
      handler: async ({ id, nombre, correo, telefono }, context) => {
        exigir(context, "clientes", id ? "editar" : "crear");
        const repetido = new ActionError({
          code: "CONFLICT",
          message: `Ya hay una cuenta con el correo ${correo}.`,
        });

        if (id) {
          try {
            const { rowCount } = await pool.query(
              `update "user" set name = $2, email = $3, telefono = $4, "updatedAt" = now()
               where id = $1 and role = 'cliente'`,
              [id, nombre, correo, telefono],
            );
            if (!rowCount) throw new ActionError({ code: "NOT_FOUND", message: "Ese cliente ya no existe." });
          } catch (error) {
            if (esRepetido(error)) throw repetido;
            throw error;
          }
          return { password: null };
        }

        const password = passwordAlAzar();
        try {
          // Sin headers: lo crea el servidor, ya revisado el permiso arriba
          await auth.api.createUser({
            body: { email: correo, password, name: nombre, role: "cliente", data: { telefono } },
          });
        } catch (error) {
          if (error instanceof APIError && error.status === "BAD_REQUEST") throw repetido;
          throw error;
        }
        guardarEnArchivoLocal(correo, password);
        return { password };
      },
    }),

    // Para cuando el cliente olvidó la suya: le da otra al azar y cierra sus sesiones
    nuevaPassword: defineAction({
      input: z.object({ id: z.string().min(1) }),
      handler: async ({ id }, context) => {
        exigir(context, "clientes", "editar");
        const { rows } = await pool.query<{ email: string }>(
          `select email from "user" where id = $1 and role = 'cliente'`,
          [id],
        );
        if (!rows[0]) throw new ActionError({ code: "NOT_FOUND", message: "Ese cliente ya no existe." });

        const password = passwordAlAzar();
        const ctx = await auth.$context;
        const hash = await ctx.password.hash(password);
        const { rowCount: actualizadas } = await pool.query(
          `update account set password = $2, "updatedAt" = now()
           where "userId" = $1 and "providerId" = 'credential'`,
          [id, hash],
        );
        if (!actualizadas) {
          throw new ActionError({
            code: "NOT_FOUND",
            message: "No se encontró el acceso con contraseña de ese cliente.",
          });
        }
        await pool.query(`delete from session where "userId" = $1`, [id]);
        guardarEnArchivoLocal(rows[0].email, password);
        return { password };
      },
    }),

    // Da de baja la cuenta del cliente salvo si ya tiene insumos registrados en Control de lotes
    borrar: defineAction({
      input: z.object({ id: z.string().min(1) }),
      handler: async ({ id }, context) => {
        exigir(context, "clientes", "eliminar");
        try {
          const { rowCount } = await pool.query(
            `delete from "user" where id = $1 and role = 'cliente'`,
            [id],
          );
          if (!rowCount) throw new ActionError({ code: "NOT_FOUND", message: "Ese cliente ya no existe." });
        } catch (error) {
          if (esReferenciado(error)) {
            throw new ActionError({
              code: "CONFLICT",
              message:
                "No se puede eliminar este cliente porque cuenta con historial de insumos y lotes aplicados.",
            });
          }
          throw error;
        }
      },
    }),

    // Guarda que el cliente aceptó los términos y condiciones al entrar por primera vez
    aceptarTerminos: defineAction({
      accept: "form",
      input: z.object({
        acepto: z.literal("on", "Debes aceptar los términos y condiciones para continuar."),
      }),
      handler: async (_, context) => {
        const { user } = context.locals;
        if (!user || !esCliente(user.role)) throw new ActionError({ code: "UNAUTHORIZED" });
        await pool.query(
          `update "user"
           set terminos_aceptados_en = coalesce(terminos_aceptados_en, now()), "updatedAt" = now()
           where id = $1 and role = 'cliente'`,
          [user.id],
        );
        // Borra el caché de la sesión para que la siguiente página ya traiga la fecha
        context.cookies.delete("better-auth.session_data", { path: "/" });
        context.cookies.delete("__Secure-better-auth.session_data", { path: "/" });
      },
    }),
  },

  mascotas: {
    // Crea una nueva o, si trae id, edita esa. El cliente solo las suyas; el personal elige
    // de qué cliente es
    guardar: defineAction({
      accept: "form",
      input: z.object({
        id: opcional.pipe(z.uuid().nullable()),
        cliente_id: opcional,
        nombre: z.string().trim().min(1, "Escribe el nombre de la mascota."),
        especie: z.enum(claves(especies), "Elige la especie."),
        raza: opcional,
        nacimiento: opcional.pipe(z.iso.date("La fecha de nacimiento no es válida.").nullable()),
        notas: opcional,
      }),
      handler: async (m, context) => {
        const cliente = clienteOPermiso(context, "clientes", m.id ? "editar" : "crear");
        const duenio = cliente ?? m.cliente_id;
        if (!duenio) {
          throw new ActionError({ code: "BAD_REQUEST", message: "Elige de quién es la mascota." });
        }
        if (m.nacimiento && m.nacimiento > ahoraEnClinica().fecha) {
          throw new ActionError({ code: "BAD_REQUEST", message: "La fecha de nacimiento no puede ser futura." });
        }
        if (!cliente) {
          const { rowCount } = await pool.query(
            `select 1 from "user" where id = $1 and role = 'cliente'`,
            [duenio],
          );
          if (!rowCount) throw new ActionError({ code: "BAD_REQUEST", message: "Ese cliente ya no existe." });
        }

        const valores = [duenio, m.nombre, m.especie, m.raza, m.nacimiento, m.notas];
        if (m.id) {
          // Un cliente solo encuentra las suyas; el personal puede cambiarla de dueño
          const { rowCount } = await pool.query(
            `update mascotas set
               cliente_id = $2, nombre = $3, especie = $4, raza = $5, nacimiento = $6,
               notas = $7, actualizado_en = now()
             where id = $1 and ($8::text is null or cliente_id = $8)`,
            [m.id, ...valores, cliente],
          );
          if (!rowCount) throw new ActionError({ code: "NOT_FOUND", message: "Esa mascota ya no existe." });
        } else {
          await pool.query(
            `insert into mascotas (cliente_id, nombre, especie, raza, nacimiento, notas)
             values ($1, $2, $3, $4, $5, $6)`,
            valores,
          );
        }
      },
    }),
  },

  citas: {
    // Los horarios ya apartados de un día, para no ofrecerlos en el formulario. Solo las
    // horas: no dice de quién son. Al editar se excluye la cita que se está cambiando
    ocupadas: defineAction({
      input: z.object({ fecha: z.iso.date(), excluir: z.uuid().nullish() }),
      handler: async ({ fecha, excluir }, context) => {
        clienteOPermiso(context, "citas", "ver");
        const { rows } = await pool.query<{ hora: string }>(
          `select to_char(hora, 'HH24:MI') as hora from citas
           where fecha = $1 and estado <> 'cancelada' and ($2::uuid is null or id <> $2)`,
          [fecha, excluir ?? null],
        );
        return rows.map(({ hora }) => hora);
      },
    }),

    // Agenda una cita o, si trae id, la cambia. El personal puede corregir cualquier dato
    // (también el estado y fechas pasadas, por si se anotó mal). El cliente solo agenda para
    // sus mascotas, en horarios que no han pasado, y si cambia una cita vuelve a quedar
    // pendiente para que la clínica la confirme
    guardar: defineAction({
      accept: "form",
      input: z.object({
        id: opcional.pipe(z.uuid().nullable()),
        mascota_id: z.uuid("Elige la mascota."),
        fecha: z.iso.date("Elige la fecha."),
        hora: z.enum(horarios, "Elige un horario entre 9:00 y 18:30."),
        servicio: z.enum(claves(servicios), "Elige el servicio."),
        motivo: opcional,
        estado: opcional.pipe(z.enum(claves(estados)).nullable()),
      }),
      handler: async (c, context) => {
        const cliente = clienteOPermiso(context, "citas", c.id ? "editar" : "crear");

        if (cliente) {
          const ahora = ahoraEnClinica();
          if (`${c.fecha} ${c.hora}` <= `${ahora.fecha} ${ahora.hora}`) {
            throw new ActionError({ code: "BAD_REQUEST", message: "Elige un día y una hora que no hayan pasado." });
          }
          const { rowCount } = await pool.query(
            "select 1 from mascotas where id = $1 and cliente_id = $2",
            [c.mascota_id, cliente],
          );
          if (!rowCount) throw new ActionError({ code: "BAD_REQUEST", message: "Elige una de tus mascotas." });
        } else {
          const { rowCount } = await pool.query("select 1 from mascotas where id = $1", [c.mascota_id]);
          if (!rowCount) throw new ActionError({ code: "BAD_REQUEST", message: "Esa mascota ya no existe." });
        }

        const estado = cliente ? "pendiente" : (c.estado ?? "pendiente");
        const valores = [c.mascota_id, c.fecha, c.hora, c.servicio, c.motivo, estado];

        try {
          if (c.id) {
            // Un cliente solo cambia las suyas que siguen activas y no han pasado
            const { rowCount } = await pool.query(
              `update citas set
                 mascota_id = $2, fecha = $3, hora = $4, servicio = $5, motivo = $6,
                 estado = $7, actualizado_en = now()
               where id = $1
                 and ($8::text is null or (
                   estado in ('pendiente', 'confirmada')
                   and fecha + hora > (now() at time zone 'America/Mexico_City')
                   and mascota_id in (select id from mascotas where cliente_id = $8)
                 ))`,
              [c.id, ...valores, cliente],
            );
            if (!rowCount) {
              throw new ActionError({ code: "NOT_FOUND", message: "Esa cita ya no se puede cambiar." });
            }
          } else {
            await pool.query(
              `insert into citas (mascota_id, fecha, hora, servicio, motivo, estado)
               values ($1, $2, $3, $4, $5, $6)`,
              valores,
            );
          }
        } catch (error) {
          if (esRepetido(error)) throw horarioOcupado();
          throw error;
        }
      },
    }),

    // El cliente cancela una de sus citas que no ha pasado; su horario queda libre.
    // El personal cancela cambiando el estado al editar
    cancelar: defineAction({
      input: z.object({ id: z.uuid() }),
      handler: async ({ id }, context) => {
        const cliente = clienteOPermiso(context, "citas", "editar");
        const { rowCount } = await pool.query(
          `update citas set estado = 'cancelada', actualizado_en = now()
           where id = $1
             and estado in ('pendiente', 'confirmada')
             and ($2::text is null or (
               fecha + hora > (now() at time zone 'America/Mexico_City')
               and mascota_id in (select id from mascotas where cliente_id = $2)
             ))`,
          [id, cliente],
        );
        if (!rowCount) throw new ActionError({ code: "NOT_FOUND", message: "Esa cita ya no se puede cancelar." });
      },
    }),
  },

  empleados: {
    // Registra un nuevo integrante del personal (con rol único admin) o edita sus datos.
    // Los empleados no se eliminan de la base: se cambia su estatus a baja
    guardar: defineAction({
      accept: "form",
      input: z.object({
        id: opcional,
        nombre: z.string().trim().min(1, "Escribe el nombre del empleado."),
        correo: z.string().trim().toLowerCase().pipe(z.email("El correo no es válido.")),
        puesto: z.string().trim().min(1, "Escribe el puesto del empleado."),
        telefono: opcional,
      }),
      handler: async ({ id, nombre, correo, puesto, telefono }, context) => {
        exigir(context, "empleados", id ? "editar" : "crear");
        const repetido = new ActionError({
          code: "CONFLICT",
          message: `Ya hay una cuenta con el correo ${correo}.`,
        });

        if (id) {
          try {
            const { rowCount } = await pool.query(
              `update "user"
               set name = $2, email = $3, puesto = $4, role = 'admin', telefono = $5, "updatedAt" = now()
               where id = $1 and role <> 'cliente'`,
              [id, nombre, correo, puesto, telefono],
            );
            if (!rowCount) {
              throw new ActionError({ code: "NOT_FOUND", message: "Ese empleado ya no existe." });
            }
          } catch (error) {
            if (esRepetido(error)) throw repetido;
            throw error;
          }
          if (id === context.locals.user?.id) {
            context.cookies.delete("better-auth.session_data", { path: "/" });
            context.cookies.delete("__Secure-better-auth.session_data", { path: "/" });
          }
          return { password: null };
        }

        const password = passwordAlAzar();
        try {
          await auth.api.createUser({
            body: {
              email: correo,
              password,
              name: nombre,
              role: "admin",
              data: { puesto, telefono },
            },
          });
        } catch (error) {
          if (error instanceof APIError && error.status === "BAD_REQUEST") throw repetido;
          throw error;
        }
        guardarEnArchivoLocal(correo, password);
        return { password };
      },
    }),

    // Genera una nueva contraseña al azar para un empleado y cierra sus sesiones activas
    nuevaPassword: defineAction({
      input: z.object({ id: z.string().min(1) }),
      handler: async ({ id }, context) => {
        exigir(context, "empleados", "editar");
        const { rows } = await pool.query<{ email: string }>(
          `select email from "user" where id = $1 and role <> 'cliente'`,
          [id],
        );
        if (!rows[0]) {
          throw new ActionError({ code: "NOT_FOUND", message: "Ese empleado ya no existe." });
        }

        const password = passwordAlAzar();
        const ctx = await auth.$context;
        const hash = await ctx.password.hash(password);
        const { rowCount: actualizadas } = await pool.query(
          `update account set password = $2, "updatedAt" = now()
           where "userId" = $1 and "providerId" = 'credential'`,
          [id, hash],
        );
        if (!actualizadas) {
          throw new ActionError({
            code: "NOT_FOUND",
            message: "No se encontró el acceso con contraseña de ese empleado.",
          });
        }
        await pool.query(`delete from session where "userId" = $1`, [id]);
        guardarEnArchivoLocal(rows[0].email, password);
        return { password };
      },
    }),

    // Cambia el estatus del empleado entre activo y baja sin borrar su registro.
    // Al dar de baja se bloquea su acceso (banned = true) y se cierran sus sesiones
    cambiarEstatus: defineAction({
      input: z.object({ id: z.string().min(1), activo: z.boolean() }),
      handler: async ({ id, activo }, context) => {
        exigir(context, "empleados", "eliminar");
        if (id === context.locals.user?.id && !activo) {
          throw new ActionError({
            code: "BAD_REQUEST",
            message: "No puedes darte de baja a ti mismo.",
          });
        }
        const { rowCount } = await pool.query(
          `update "user"
           set banned = $2, "banReason" = $3, "updatedAt" = now()
           where id = $1 and role <> 'cliente'`,
          [id, !activo, activo ? null : "Baja"],
        );
        if (!rowCount) {
          throw new ActionError({ code: "NOT_FOUND", message: "Ese empleado ya no existe." });
        }
        if (!activo) {
          await pool.query(`delete from session where "userId" = $1`, [id]);
        }
      },
    }),
  },

  lotes: {
    // Registra la llegada de un lote desde un proveedor, genera su entrada inicial en el
    // kardex, guarda bitácora de auditoría y suma las existencias al inventario
    registrarLote: defineAction({
      accept: "form",
      input: z.object({
        producto_id: z.uuid("Elige el producto del inventario."),
        proveedor_id: z.uuid("Elige el proveedor de la entrega."),
        codigo_lote: z.string().trim().min(2, "Escribe el código o número de lote."),
        folio_entrega: z.string().trim().min(2, "Escribe el folio de factura o remisión."),
        fecha_recepcion: z.iso.date("Elige la fecha de recepción."),
        fecha_caducidad: opcional.pipe(z.iso.date("La fecha de caducidad no es válida.").nullable()),
        cantidad_inicial: z.coerce
          .number()
          .int("La cantidad debe ser entera.")
          .min(1, "La cantidad recibida debe ser al menos 1."),
        recibido_por_id: opcional,
        notas: opcional,
        motivo: opcional,
      }),
      handler: async (l, context) => {
        exigir(context, "lotes", "crear");
        const empleadoId = l.recibido_por_id || context.locals.user!.id;
        const motivo = l.motivo || `Recepción de entrega ${l.folio_entrega}`;

        const db = await pool.connect();
        try {
          await db.query("begin");

          const [{ rowCount: prodOk }, { rowCount: provOk }, { rowCount: empOk }] =
            await Promise.all([
              db.query("select 1 from inventario where id = $1", [l.producto_id]),
              db.query("select 1 from proveedores where id = $1", [l.proveedor_id]),
              db.query(`select 1 from "user" where id = $1 and role = 'admin'`, [empleadoId]),
            ]);

          if (!prodOk) {
            throw new ActionError({ code: "BAD_REQUEST", message: "Ese producto ya no existe." });
          }
          if (!provOk) {
            throw new ActionError({ code: "BAD_REQUEST", message: "Ese proveedor ya no existe." });
          }
          if (!empOk) {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: "Elige un empleado responsable válido.",
            });
          }

          const { rows } = await db.query<{ id: string }>(
            `insert into lotes
               (producto_id, proveedor_id, codigo_lote, folio_entrega, fecha_recepcion,
                fecha_caducidad, cantidad_inicial, cantidad_disponible, estado, recibido_por_id, notas)
             values ($1, $2, $3, $4, $5, $6, $7, $7, 'activo', $8, $9)
             returning id`,
            [
              l.producto_id,
              l.proveedor_id,
              l.codigo_lote.toUpperCase(),
              l.folio_entrega.toUpperCase(),
              l.fecha_recepcion,
              l.fecha_caducidad,
              l.cantidad_inicial,
              empleadoId,
              l.notas,
            ],
          );
          const loteId = rows[0].id;

          await db.query(
            `insert into movimientos_lotes
               (lote_id, tipo, cantidad, saldo_lote, empleado_id, estado, motivo)
             values ($1, 'entrada', $2, $2, $3, 'vigente', $4)`,
            [loteId, l.cantidad_inicial, empleadoId, motivo],
          );

          await db.query(
            `insert into auditoria_lotes
               (entidad, entidad_id, accion, empleado_id, motivo, datos_nuevos)
             values ('lote', $1, 'crear', $2, $3, $4::jsonb)`,
            [
              loteId,
              context.locals.user!.id,
              motivo,
              JSON.stringify({
                codigo_lote: l.codigo_lote.toUpperCase(),
                folio_entrega: l.folio_entrega.toUpperCase(),
                fecha_recepcion: l.fecha_recepcion,
                fecha_caducidad: l.fecha_caducidad,
                cantidad_inicial: l.cantidad_inicial,
                recibido_por_id: empleadoId,
                notas: l.notas,
              }),
            ],
          );

          await sincronizarInventarioProducto(db, l.producto_id, l.cantidad_inicial);
          await db.query("commit");
          return { id: loteId };
        } catch (error) {
          await db.query("rollback");
          throw error;
        } finally {
          db.release();
        }
      },
    }),

    // Corrige datos del lote (código, folio, fechas, notas o estado activo/cuarentena)
    // dejando registro completo de antes/después y motivo obligatorio en auditoria_lotes
    editarLote: defineAction({
      accept: "form",
      input: z.object({
        id: z.uuid("Lote no válido."),
        codigo_lote: z.string().trim().min(2, "Escribe el código de lote."),
        folio_entrega: z.string().trim().min(2, "Escribe el folio de entrega."),
        fecha_recepcion: z.iso.date("Elige la fecha de recepción."),
        fecha_caducidad: opcional.pipe(z.iso.date("La fecha de caducidad no es válida.").nullable()),
        estado: z.enum(["activo", "cuarentena"], "Elige un estado válido."),
        notas: opcional,
        motivo: z
          .string()
          .trim()
          .min(4, "Escribe el motivo de la corrección (al menos 4 caracteres)."),
      }),
      handler: async (l, context) => {
        exigir(context, "lotes", "editar");

        const db = await pool.connect();
        try {
          await db.query("begin");

          const { rows } = await db.query<{
            id: string;
            producto_id: string;
            codigo_lote: string;
            folio_entrega: string;
            fecha_recepcion: string;
            fecha_caducidad: string | null;
            cantidad_disponible: number;
            estado: EstadoLote;
            notas: string | null;
          }>(
            `select id, producto_id, codigo_lote, folio_entrega,
                    to_char(fecha_recepcion, 'YYYY-MM-DD') as fecha_recepcion,
                    to_char(fecha_caducidad, 'YYYY-MM-DD') as fecha_caducidad,
                    cantidad_disponible, estado, notas
             from lotes
             where id = $1
             for update`,
            [l.id],
          );
          const actual = rows[0];
          if (!actual) {
            throw new ActionError({ code: "NOT_FOUND", message: "Ese lote no existe." });
          }
          if (actual.estado === "anulado") {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: "Un lote anulado no puede modificarse; su registro permanece en historial.",
            });
          }

          const nuevoEstado: EstadoLote =
            l.estado === "cuarentena"
              ? "cuarentena"
              : actual.cantidad_disponible === 0
                ? "agotado"
                : "activo";

          const accion =
            nuevoEstado === "cuarentena" && actual.estado !== "cuarentena"
              ? "cuarentena"
              : actual.estado === "cuarentena" && nuevoEstado !== "cuarentena"
                ? "reactivar"
                : "editar";

          const codigo = l.codigo_lote.toUpperCase();
          const folio = l.folio_entrega.toUpperCase();

          await db.query(
            `update lotes
             set codigo_lote = $2, folio_entrega = $3, fecha_recepcion = $4,
                 fecha_caducidad = $5, estado = $6, notas = $7, actualizado_en = now()
             where id = $1`,
            [l.id, codigo, folio, l.fecha_recepcion, l.fecha_caducidad, nuevoEstado, l.notas],
          );

          await db.query(
            `insert into auditoria_lotes
               (entidad, entidad_id, accion, empleado_id, motivo, datos_anteriores, datos_nuevos)
             values ('lote', $1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
            [
              l.id,
              accion,
              context.locals.user!.id,
              l.motivo,
              JSON.stringify({
                codigo_lote: actual.codigo_lote,
                folio_entrega: actual.folio_entrega,
                fecha_recepcion: actual.fecha_recepcion,
                fecha_caducidad: actual.fecha_caducidad,
                estado: actual.estado,
                notas: actual.notas,
              }),
              JSON.stringify({
                codigo_lote: codigo,
                folio_entrega: folio,
                fecha_recepcion: l.fecha_recepcion,
                fecha_caducidad: l.fecha_caducidad,
                estado: nuevoEstado,
                notas: l.notas,
              }),
            ],
          );

          await sincronizarInventarioProducto(db, actual.producto_id, 0);
          await db.query("commit");
        } catch (error) {
          await db.query("rollback");
          throw error;
        } finally {
          db.release();
        }
      },
    }),

    // Anula un lote sin borrarlo de la base de datos: exige motivo, revierte el saldo
    // disponible al inventario y deja rastro permanente en movimientos y auditoría
    anularLote: defineAction({
      accept: "form",
      input: z.object({
        id: z.uuid("Lote no válido."),
        motivo: z
          .string()
          .trim()
          .min(4, "Escribe el motivo de la anulación (al menos 4 caracteres)."),
      }),
      handler: async ({ id, motivo }, context) => {
        exigir(context, "lotes", "eliminar");

        const db = await pool.connect();
        try {
          await db.query("begin");

          const { rows } = await db.query<{
            id: string;
            producto_id: string;
            codigo_lote: string;
            cantidad_disponible: number;
            estado: EstadoLote;
          }>(
            `select id, producto_id, codigo_lote, cantidad_disponible, estado
             from lotes
             where id = $1
             for update`,
            [id],
          );
          const actual = rows[0];
          if (!actual) {
            throw new ActionError({ code: "NOT_FOUND", message: "Ese lote no existe." });
          }
          if (actual.estado === "anulado") {
            throw new ActionError({ code: "BAD_REQUEST", message: "Ese lote ya fue anulado." });
          }

          const { rows: dispRows } = await db.query<{ total: number }>(
            `select count(*)::int as total
             from movimientos_lotes
             where lote_id = $1 and tipo = 'dispensacion' and estado = 'vigente'`,
            [id],
          );
          if ((dispRows[0]?.total ?? 0) > 0) {
            throw new ActionError({
              code: "CONFLICT",
              message:
                "Este lote tiene dispensaciones vigentes con clientes. Ponlo en cuarentena para bloquear nuevas salidas o anula primero las dispensaciones erróneas.",
            });
          }

          if (actual.cantidad_disponible > 0) {
            await db.query(
              `insert into movimientos_lotes
                 (lote_id, tipo, cantidad, saldo_lote, empleado_id, estado, motivo)
               values ($1, 'anulacion', $2, 0, $3, 'vigente', $4)`,
              [id, -actual.cantidad_disponible, context.locals.user!.id, `Anulación de lote: ${motivo}`],
            );
          }

          await db.query(
            `update lotes
             set estado = 'anulado', cantidad_disponible = 0,
                 anulado_por_id = $2, motivo_anulacion = $3, anulado_en = now(), actualizado_en = now()
             where id = $1`,
            [id, context.locals.user!.id, motivo],
          );

          await db.query(
            `insert into auditoria_lotes
               (entidad, entidad_id, accion, empleado_id, motivo, datos_anteriores, datos_nuevos)
             values ('lote', $1, 'anular', $2, $3, $4::jsonb, $5::jsonb)`,
            [
              id,
              context.locals.user!.id,
              motivo,
              JSON.stringify({
                estado: actual.estado,
                cantidad_disponible: actual.cantidad_disponible,
              }),
              JSON.stringify({ estado: "anulado", cantidad_disponible: 0 }),
            ],
          );

          await sincronizarInventarioProducto(db, actual.producto_id, -actual.cantidad_disponible);
          await db.query("commit");
        } catch (error) {
          await db.query("rollback");
          throw error;
        } finally {
          db.release();
        }
      },
    }),

    // Registra el uso o entrega de un lote en la cita/servicio de un cliente, identificando
    // siempre al empleado responsable y descontando existencias atómicamente
    registrarDispensacion: defineAction({
      accept: "form",
      input: z.object({
        lote_id: z.uuid("Elige el lote a dispensar."),
        cita_id: z.uuid("Elige la cita o servicio del cliente."),
        cantidad: z.coerce
          .number()
          .int("La cantidad debe ser entera.")
          .min(1, "La cantidad debe ser al menos 1."),
        empleado_id: opcional,
        motivo: z.string().trim().min(3, "Indica el motivo o detalle de la aplicación/entrega."),
      }),
      handler: async (d, context) => {
        exigir(context, "lotes", "crear");
        const empleadoId = d.empleado_id || context.locals.user!.id;

        const db = await pool.connect();
        try {
          await db.query("begin");

          const [{ rows: lotesRows }, { rows: citasRows }, { rowCount: empOk }] = await Promise.all([
            db.query<{
              id: string;
              producto_id: string;
              codigo_lote: string;
              cantidad_disponible: number;
              estado: EstadoLote;
            }>(
              `select id, producto_id, codigo_lote, cantidad_disponible, estado
               from lotes where id = $1 for update`,
              [d.lote_id],
            ),
            db.query<{ id: string; mascota_id: string; cliente_id: string; estado: string }>(
              `select c.id, c.mascota_id, m.cliente_id, c.estado
               from citas c
               join mascotas m on m.id = c.mascota_id
               where c.id = $1`,
              [d.cita_id],
            ),
            db.query(`select 1 from "user" where id = $1 and role = 'admin'`, [empleadoId]),
          ]);

          const lote = lotesRows[0];
          if (!lote) throw new ActionError({ code: "NOT_FOUND", message: "Ese lote no existe." });
          if (lote.estado !== "activo") {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: `El lote ${lote.codigo_lote} no está disponible (${lote.estado}).`,
            });
          }
          if (lote.cantidad_disponible < d.cantidad) {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: `Solo quedan ${lote.cantidad_disponible} unidades disponibles en el lote ${lote.codigo_lote}.`,
            });
          }

          const cita = citasRows[0];
          if (!cita) throw new ActionError({ code: "NOT_FOUND", message: "Esa cita no existe." });
          if (cita.estado === "cancelada") {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: "No se pueden registrar insumos en una cita cancelada.",
            });
          }
          if (!empOk) {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: "Elige un empleado responsable válido.",
            });
          }

          const nuevoSaldo = lote.cantidad_disponible - d.cantidad;
          const nuevoEstado = estadoLoteSegunSaldo(nuevoSaldo, lote.estado);

          await db.query(
            `update lotes
             set cantidad_disponible = $2, estado = $3, actualizado_en = now()
             where id = $1`,
            [lote.id, nuevoSaldo, nuevoEstado],
          );

          const { rows: movRows } = await db.query<{ id: string }>(
            `insert into movimientos_lotes
               (lote_id, tipo, cantidad, saldo_lote, cita_id, mascota_id, cliente_id, empleado_id, estado, motivo)
             values ($1, 'dispensacion', $2, $3, $4, $5, $6, $7, 'vigente', $8)
             returning id`,
            [
              lote.id,
              -d.cantidad,
              nuevoSaldo,
              cita.id,
              cita.mascota_id,
              cita.cliente_id,
              empleadoId,
              d.motivo,
            ],
          );

          await db.query(
            `insert into auditoria_lotes
               (entidad, entidad_id, accion, empleado_id, motivo, datos_nuevos)
             values ('movimiento', $1, 'crear', $2, $3, $4::jsonb)`,
            [
              movRows[0].id,
              context.locals.user!.id,
              d.motivo,
              JSON.stringify({
                tipo: "dispensacion",
                lote_id: lote.id,
                cita_id: cita.id,
                cliente_id: cita.cliente_id,
                cantidad: d.cantidad,
                empleado_id: empleadoId,
              }),
            ],
          );

          await sincronizarInventarioProducto(db, lote.producto_id, -d.cantidad);
          await db.query("commit");
          return { id: movRows[0].id };
        } catch (error) {
          await db.query("rollback");
          throw error;
        } finally {
          db.release();
        }
      },
    }),

    // Registra una merma (rotura/caducidad) o un ajuste de conteo con motivo y empleado
    registrarAjuste: defineAction({
      accept: "form",
      input: z.object({
        lote_id: z.uuid("Elige el lote."),
        tipo: z.enum(["merma", "ajuste"], "Elige el tipo de movimiento."),
        direccion: z.enum(["salida", "entrada"]).default("salida"),
        cantidad: z.coerce
          .number()
          .int("La cantidad debe ser entera.")
          .min(1, "La cantidad debe ser al menos 1."),
        empleado_id: opcional,
        motivo: z.string().trim().min(4, "Describe el motivo del ajuste o merma."),
      }),
      handler: async (a, context) => {
        exigir(context, "lotes", "crear");
        const empleadoId = a.empleado_id || context.locals.user!.id;
        const delta = a.tipo === "merma" || a.direccion === "salida" ? -a.cantidad : a.cantidad;

        const db = await pool.connect();
        try {
          await db.query("begin");

          const [{ rows: lotesRows }, { rowCount: empOk }] = await Promise.all([
            db.query<{
              id: string;
              producto_id: string;
              codigo_lote: string;
              cantidad_disponible: number;
              estado: EstadoLote;
            }>(
              `select id, producto_id, codigo_lote, cantidad_disponible, estado
               from lotes where id = $1 for update`,
              [a.lote_id],
            ),
            db.query(`select 1 from "user" where id = $1 and role = 'admin'`, [empleadoId]),
          ]);

          const lote = lotesRows[0];
          if (!lote) throw new ActionError({ code: "NOT_FOUND", message: "Ese lote no existe." });
          if (lote.estado === "anulado") {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: "No se pueden registrar movimientos sobre un lote anulado.",
            });
          }
          if (!empOk) {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: "Elige un empleado responsable válido.",
            });
          }

          const nuevoSaldo = lote.cantidad_disponible + delta;
          if (nuevoSaldo < 0) {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: `El lote ${lote.codigo_lote} solo tiene ${lote.cantidad_disponible} unidades disponibles.`,
            });
          }

          const nuevoEstado = estadoLoteSegunSaldo(nuevoSaldo, lote.estado);
          await db.query(
            `update lotes set cantidad_disponible = $2, estado = $3, actualizado_en = now() where id = $1`,
            [lote.id, nuevoSaldo, nuevoEstado],
          );

          const { rows: movRows } = await db.query<{ id: string }>(
            `insert into movimientos_lotes
               (lote_id, tipo, cantidad, saldo_lote, empleado_id, estado, motivo)
             values ($1, $2, $3, $4, $5, 'vigente', $6)
             returning id`,
            [lote.id, a.tipo, delta, nuevoSaldo, empleadoId, a.motivo],
          );

          await db.query(
            `insert into auditoria_lotes
               (entidad, entidad_id, accion, empleado_id, motivo, datos_nuevos)
             values ('movimiento', $1, 'crear', $2, $3, $4::jsonb)`,
            [
              movRows[0].id,
              context.locals.user!.id,
              a.motivo,
              JSON.stringify({ tipo: a.tipo, lote_id: lote.id, delta, empleado_id: empleadoId }),
            ],
          );

          await sincronizarInventarioProducto(db, lote.producto_id, delta);
          await db.query("commit");
        } catch (error) {
          await db.query("rollback");
          throw error;
        } finally {
          db.release();
        }
      },
    }),

    // Corrige un movimiento vigente SIN borrar ni sobrescribir el original: marca el original
    // como 'corregido', crea su asiento de reversión y genera el movimiento corregido enlazado
    corregirMovimiento: defineAction({
      accept: "form",
      input: z.object({
        id: z.uuid("Movimiento no válido."),
        lote_id: z.uuid("Elige el lote correcto."),
        cantidad: z.coerce
          .number()
          .int("La cantidad debe ser entera.")
          .min(1, "La cantidad debe ser al menos 1."),
        empleado_id: opcional,
        motivo: z
          .string()
          .trim()
          .min(4, "Escribe el motivo de la corrección (al menos 4 caracteres)."),
      }),
      handler: async (c, context) => {
        exigir(context, "lotes", "editar");
        const empleadoResponsable = c.empleado_id || context.locals.user!.id;

        const db = await pool.connect();
        try {
          await db.query("begin");

          const { rows: movRows } = await db.query<{
            id: string;
            lote_id: string;
            tipo: string;
            cantidad: number;
            cita_id: string | null;
            mascota_id: string | null;
            cliente_id: string | null;
            empleado_id: string;
            estado: string;
            motivo: string;
          }>(
            `select id, lote_id, tipo, cantidad, cita_id, mascota_id, cliente_id, empleado_id, estado, motivo
             from movimientos_lotes where id = $1 for update`,
            [c.id],
          );
          const original = movRows[0];
          if (!original) {
            throw new ActionError({ code: "NOT_FOUND", message: "Ese movimiento no existe." });
          }
          if (original.estado !== "vigente") {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: "Solo se pueden corregir movimientos vigentes.",
            });
          }
          if (!["dispensacion", "merma", "ajuste"].includes(original.tipo)) {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: "Las entradas iniciales y reversiones no se corrigen directamente; usa un ajuste o anulación.",
            });
          }

          const { rowCount: empOk } = await db.query(
            `select 1 from "user" where id = $1 and role = 'admin'`,
            [empleadoResponsable],
          );
          if (!empOk) {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: "Elige un empleado responsable válido.",
            });
          }

          const loteIds = [...new Set([original.lote_id, c.lote_id])].sort();
          const { rows: lotesBloqueados } = await db.query<{
            id: string;
            producto_id: string;
            codigo_lote: string;
            cantidad_disponible: number;
            estado: EstadoLote;
          }>(
            `select id, producto_id, codigo_lote, cantidad_disponible, estado
             from lotes where id = any($1::uuid[]) order by id for update`,
            [loteIds],
          );
          const mapaLotes = new Map(lotesBloqueados.map((l) => [l.id, { ...l }]));
          const loteOrigen = mapaLotes.get(original.lote_id);
          const loteDestino = mapaLotes.get(c.lote_id);
          if (!loteOrigen || !loteDestino) {
            throw new ActionError({ code: "NOT_FOUND", message: "No se encontró el lote indicado." });
          }
          if (loteDestino.estado === "anulado" || loteDestino.estado === "cuarentena") {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: `El lote ${loteDestino.codigo_lote} no permite nuevas operaciones (${loteDestino.estado}).`,
            });
          }

          // 1. Marcar original como corregido y revertir su efecto en loteOrigen
          const deltaReversion = -original.cantidad;
          const saldoTrasReversion = loteOrigen.cantidad_disponible + deltaReversion;
          if (saldoTrasReversion < 0) {
            throw new ActionError({
              code: "CONFLICT",
              message: `No se puede revertir el movimiento porque el lote ${loteOrigen.codigo_lote} quedaría con saldo negativo.`,
            });
          }
          loteOrigen.cantidad_disponible = saldoTrasReversion;

          await db.query(
            `update movimientos_lotes set estado = 'corregido' where id = $1`,
            [original.id],
          );

          await db.query(
            `insert into movimientos_lotes
               (lote_id, tipo, cantidad, saldo_lote, cita_id, mascota_id, cliente_id,
                empleado_id, estado, movimiento_origen_id, motivo)
             values ($1, 'correccion', $2, $3, $4, $5, $6, $7, 'vigente', $8, $9)`,
            [
              loteOrigen.id,
              deltaReversion,
              saldoTrasReversion,
              original.cita_id,
              original.mascota_id,
              original.cliente_id,
              context.locals.user!.id,
              original.id,
              `Reversión por corrección: ${c.motivo}`,
            ],
          );

          // 2. Aplicar el nuevo movimiento corregido en loteDestino (preservando el signo original)
          const nuevoDelta = original.cantidad < 0 ? -c.cantidad : c.cantidad;
          const saldoDestino = loteDestino.cantidad_disponible + nuevoDelta;
          if (saldoDestino < 0) {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: `El lote ${loteDestino.codigo_lote} solo dispone de ${loteDestino.cantidad_disponible} unidades.`,
            });
          }
          loteDestino.cantidad_disponible = saldoDestino;

          for (const l of mapaLotes.values()) {
            const est = estadoLoteSegunSaldo(l.cantidad_disponible, l.estado);
            await db.query(
              `update lotes set cantidad_disponible = $2, estado = $3, actualizado_en = now() where id = $1`,
              [l.id, l.cantidad_disponible, est],
            );
          }

          const { rows: nuevoMov } = await db.query<{ id: string }>(
            `insert into movimientos_lotes
               (lote_id, tipo, cantidad, saldo_lote, cita_id, mascota_id, cliente_id,
                empleado_id, estado, movimiento_origen_id, motivo)
             values ($1, $2, $3, $4, $5, $6, $7, $8, 'vigente', $9, $10)
             returning id`,
            [
              loteDestino.id,
              original.tipo,
              nuevoDelta,
              saldoDestino,
              original.cita_id,
              original.mascota_id,
              original.cliente_id,
              empleadoResponsable,
              original.id,
              c.motivo,
            ],
          );

          await db.query(
            `insert into auditoria_lotes
               (entidad, entidad_id, accion, empleado_id, motivo, datos_anteriores, datos_nuevos)
             values ('movimiento', $1, 'corregir', $2, $3, $4::jsonb, $5::jsonb)`,
            [
              original.id,
              context.locals.user!.id,
              c.motivo,
              JSON.stringify({
                lote_id: original.lote_id,
                cantidad: Math.abs(original.cantidad),
                empleado_id: original.empleado_id,
                motivo: original.motivo,
              }),
              JSON.stringify({
                movimiento_nuevo_id: nuevoMov[0].id,
                lote_id: loteDestino.id,
                cantidad: c.cantidad,
                empleado_id: empleadoResponsable,
                motivo: c.motivo,
              }),
            ],
          );

          if (loteOrigen.producto_id === loteDestino.producto_id) {
            await sincronizarInventarioProducto(db, loteOrigen.producto_id, deltaReversion + nuevoDelta);
          } else {
            await sincronizarInventarioProducto(db, loteOrigen.producto_id, deltaReversion);
            await sincronizarInventarioProducto(db, loteDestino.producto_id, nuevoDelta);
          }

          await db.query("commit");
        } catch (error) {
          await db.query("rollback");
          throw error;
        } finally {
          db.release();
        }
      },
    }),

    // Anula un movimiento vigente sin eliminarlo de la BD: crea asiento compensatorio,
    // restaura existencias y guarda motivo y responsable en auditoría
    anularMovimiento: defineAction({
      accept: "form",
      input: z.object({
        id: z.uuid("Movimiento no válido."),
        motivo: z
          .string()
          .trim()
          .min(4, "Escribe el motivo de la anulación (al menos 4 caracteres)."),
      }),
      handler: async ({ id, motivo }, context) => {
        exigir(context, "lotes", "eliminar");

        const db = await pool.connect();
        try {
          await db.query("begin");

          const { rows: movRows } = await db.query<{
            id: string;
            lote_id: string;
            tipo: string;
            cantidad: number;
            cita_id: string | null;
            mascota_id: string | null;
            cliente_id: string | null;
            estado: string;
          }>(
            `select id, lote_id, tipo, cantidad, cita_id, mascota_id, cliente_id, estado
             from movimientos_lotes where id = $1 for update`,
            [id],
          );
          const original = movRows[0];
          if (!original) {
            throw new ActionError({ code: "NOT_FOUND", message: "Ese movimiento no existe." });
          }
          if (original.estado !== "vigente") {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: "Ese movimiento ya fue anulado o corregido.",
            });
          }
          if (!["dispensacion", "merma", "ajuste"].includes(original.tipo)) {
            throw new ActionError({
              code: "BAD_REQUEST",
              message: "Para cancelar una entrada inicial, anula el lote completo desde la pestaña de Lotes.",
            });
          }

          const { rows: loteRows } = await db.query<{
            id: string;
            producto_id: string;
            codigo_lote: string;
            cantidad_disponible: number;
            estado: EstadoLote;
          }>(
            `select id, producto_id, codigo_lote, cantidad_disponible, estado
             from lotes where id = $1 for update`,
            [original.lote_id],
          );
          const lote = loteRows[0];
          if (!lote) throw new ActionError({ code: "NOT_FOUND", message: "Lote no encontrado." });

          const deltaReversion = -original.cantidad;
          const nuevoSaldo = lote.cantidad_disponible + deltaReversion;
          if (nuevoSaldo < 0) {
            throw new ActionError({
              code: "CONFLICT",
              message: `No se puede anular porque el lote ${lote.codigo_lote} quedaría con saldo negativo.`,
            });
          }

          const nuevoEstado = estadoLoteSegunSaldo(nuevoSaldo, lote.estado);
          await db.query(`update movimientos_lotes set estado = 'anulado' where id = $1`, [original.id]);
          await db.query(
            `update lotes set cantidad_disponible = $2, estado = $3, actualizado_en = now() where id = $1`,
            [lote.id, nuevoSaldo, nuevoEstado],
          );

          await db.query(
            `insert into movimientos_lotes
               (lote_id, tipo, cantidad, saldo_lote, cita_id, mascota_id, cliente_id,
                empleado_id, estado, movimiento_origen_id, motivo)
             values ($1, 'anulacion', $2, $3, $4, $5, $6, $7, 'vigente', $8, $9)`,
            [
              lote.id,
              deltaReversion,
              nuevoSaldo,
              original.cita_id,
              original.mascota_id,
              original.cliente_id,
              context.locals.user!.id,
              original.id,
              motivo,
            ],
          );

          await db.query(
            `insert into auditoria_lotes
               (entidad, entidad_id, accion, empleado_id, motivo, datos_anteriores, datos_nuevos)
             values ('movimiento', $1, 'anular', $2, $3, $4::jsonb, $5::jsonb)`,
            [
              original.id,
              context.locals.user!.id,
              motivo,
              JSON.stringify({ estado: "vigente", cantidad: original.cantidad }),
              JSON.stringify({ estado: "anulado", delta_reversion: deltaReversion }),
            ],
          );

          await sincronizarInventarioProducto(db, lote.producto_id, deltaReversion);
          await db.query("commit");
        } catch (error) {
          await db.query("rollback");
          throw error;
        } finally {
          db.release();
        }
      },
    }),

    // Consulta en segundos 1: ¿Qué clientes se vieron afectados por un lote específico?
    rastrearLote: defineAction({
      input: z.object({ busqueda: z.string().trim().min(1, "Escribe un código de lote o folio.") }),
      handler: async ({ busqueda }, context) => {
        exigir(context, "lotes", "ver");
        return consultarAfectadosPorLote(busqueda);
      },
    }),

    // Consulta en segundos 2: ¿De qué proveedor y entrega salió lo que se usó con un cliente?
    rastrearCliente: defineAction({
      input: z.object({ cliente_id: z.string().min(1, "Elige un cliente.") }),
      handler: async ({ cliente_id }, context) => {
        exigir(context, "lotes", "ver");
        return consultarOrigenPorCliente(cliente_id);
      },
    }),

    // Bitácora completa de auditoría para un lote o movimiento
    verAuditoria: defineAction({
      input: z.object({
        entidad: z.enum(["lote", "movimiento"]),
        entidad_id: z.uuid(),
      }),
      handler: async ({ entidad, entidad_id }, context) => {
        exigir(context, "lotes", "ver");
        return consultarAuditoriaLotes(entidad, entidad_id);
      },
    }),
  },
};
