// ============================================================
// PANEL FINANCIERO — MINIMARKET MARÍN
// Worker independiente (separado de Pedidos Marín 376), pero
// leyendo la MISMA base D1 "marin376" (productos, ventas_diarias,
// ventas_diarias_historico, mermas — todas de solo lectura desde acá).
// ============================================================

import { conEspejo } from "./pg/espejo.js";
import { iniciarMedicion, resumenUso } from "./uso.js";
import { exportarSecretos } from "./exportar_secretos.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS }
  });
}

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
// D1 ejecuta env.DB.batch() como UNA transacción implícita: si un solo
// statement falla, se revierte el chunk COMPLETO. Por eso un duplicado en
// medio del lote hacía perder también las filas nuevas que lo acompañaban.
// Ahora, si un chunk falla, se reintenta statement por statement para salvar
// todo lo que sí es válido, y se reportan los que fallaron.
async function batchRun(env, stmts, size = 400) {
  let changes = 0;
  const fallidos = [];
  for (const chunk of chunkArray(stmts, size)) {
    try {
      const results = await env.DB.batch(chunk);
      results.forEach(r => { changes += (r.meta && r.meta.changes) || 0; });
    } catch (e) {
      for (const st of chunk) {
        try {
          const r = await st.run();
          changes += (r.meta && r.meta.changes) || 0;
        } catch (e2) {
          fallidos.push(String(e2 && e2.message || e2));
        }
      }
    }
  }
  batchRun.ultimosFallidos = fallidos;
  return changes;
}

// Locales que atiende este mismo Worker. Cada uno tiene su propia D1 (registros, ventas,
// catálogo); el request trae ?local= (GET) o body.local (POST) y el fetch() reemplaza env.DB
// por la base de ese local antes de llamar a cualquier handler — por eso el resto del código
// sigue usando env.DB sin saber de locales. La clave de acceso se valida siempre contra Marín.
const LOCALES = {
  marin: {
    binding: 'DB',
    rpcEspejo: 'ejecutar_sql_espejo',           // copia en Supabase: esquema marin376
    nombre: 'Minimarket Marín',
    fechaInicio: '2026-09-01', // abril-agosto se eliminaron de `registros`; arranca limpio desde septiembre 2026
    skusNoVenta: ['10231'],    // "Abono Fiado"
    diccionarioEstatico: true,
    espejoDeudaRossy: true,
    personalCierre: '"Isabel", "Sueldo/Rossy", ',
    patronesPrestamoEntreLocales: [],
  },
  argomedo: {
    binding: 'DB_ARGOMEDO',
    rpcEspejo: 'ejecutar_sql_espejo_argomedo',  // copia en Supabase: esquema argomedo455
    nombre: 'Minimarket Argomedo 455',
    fechaInicio: '2026-10-01',
    skusNoVenta: ['12435'],    // "Abono Fiado" de Argomedo (config.fiados_sku_abono en su D1)
    // Sin las reglas estáticas de Marín (arriendo, Rossy, AZH...): clasifica solo con lo
    // aprendido + sus proveedores reales, y lo demás va a Por revisar.
    diccionarioEstatico: false,
    espejoDeudaRossy: false,
    personalCierre: '',
    // Minimarket AZH (Argomedo) recibe préstamos de Inversiones Salazar Requejo (Marín). Esa
    // deuda ya se sigue desde Marín ("Dinero por cobrar" → MINIMARKET AZH); acá el abono no es
    // ingreso, así que se registra como TRASPASO_INTERNO para no inflar las ventas.
    // BancoEstado corta el nombre del ordenante en la cartola ("TEF BANCOESTADO DE INVERSIONES
    // SALA"), por eso también se busca el prefijo. Solo se aplica a ABONOS (ver
    // ingestarCartolaDesdeFilas): los cargos a "SALAZAR REQUEJO E…" no pasan por esta regla.
    patronesPrestamoEntreLocales: ['SALAZAR REQUEJO', 'INVERSIONES SALA', '77493967', '77.493.967'],
  },
};
const cfgLocal = env => LOCALES[env.LOCAL] || LOCALES.marin;

const DICCIONARIO_FINANZAS = [
  ['RUIZ Y GUZMAN',              'COSTOS', 'DON ANDRÉS Y AMASADO', 'Marraqueta'],
  ['COOPERATIVA AGRI',           'COSTOS', 'VAQUITA',            'Vaquita'],
  ['ALIMENTOS Y FRUTOS',         'COSTOS', 'MINUTO VERDE',       'Minuto Verde'],
  ['AGROCOMERCIAL CODIGUA',      'COSTOS', 'POSTRES',            'Codigua'],
  ['PGB DISTRIBUTION',           'COSTOS', 'PGB',                'PGB'],
  ['ELABORADORA DE A',           'COSTOS', 'PAN CASTAÑO',        'Pan Castaño'],
  ['LA SELECTA',                 'COSTOS', 'SELECTA',            'Selecta'],
  ['ZAPATA OROZCO',              'COSTOS', 'HUEVOS ZAPATA',      'Huevos Zapata'],
  ['CERES SPA',                  'COSTOS', 'HUEVOS CERES',       'Huevos Ceres'],
  ['COPIAPO',                    'COSTOS', 'SCORE',              'Score'],
  ['MERCADOPAGO',                'COSTOS', 'ESQUINA DEL AHORRO', 'Esquina del Ahorro'],
  ['EMBOTELLADORA ANDINA',       'COSTOS', 'COCA COLA',          'Coca Cola'],
  ['TRANSPORTES CCU',            'COSTOS', 'CCU',                'CCU'],
  ['AGROSUPER',                  'COSTOS', 'AGROSUPER',          'Agrosuper'],
  ['T122V2179',                  'COSTOS', 'AGROSUPER',          'Agrosuper'],
  ['SANTA ELENA',                'COSTOS', 'SOPROLE',            'Santa Elena'],
  ['IDEAL SA',                   'COSTOS', 'IDEAL',              'Ideal'],
  ['EVERCRISP',                  'COSTOS', 'EVERCRISP',          'Evercrisp'],
  ['ARC DOS COME',               'COSTOS', 'CAROZZI',            'Carozzi'],
  ['ARC  DOS COMERCI',           'COSTOS', 'CAROZZI',            'Carozzi'],
  ['MOVING FOOD',                'COSTOS', 'MOVING FOOD',        'Moving Food'],
  ['TRES VERTIENTES',            'COSTOS', 'TRES VERTIENTES',    'Tres Vertientes'],
  ['ALLENDES HERMAN',            'COSTOS', 'ALLENDES',           'Allendes'],
  ['ICB SA',                     'COSTOS', 'MARCO POLO',         'Marco Polo'],
  ['FERRBEST',                   'COSTOS', 'MCKAY',              'McKay'],
  ['NESTLE',                     'COSTOS', 'NESTLE',             'Nestle'],
  ['SUDAMERICANA',               'COSTOS', 'SUDAMERICANA',       'Sudamericana'],
  ['PROMERCO',                   'COSTOS', 'PROMERCO',           'Promerco'],
  ['ARCAYA',                     'COSTOS', 'ARCAYA',             'Arcaya'],
  ['GLOBAL VE',                  'COSTOS', 'GLOBAL VE',          'Global VE'],
  ['PRODUCTOS FERNAN',           'COSTOS', 'PRODUCTOS FERNANDEZ','Productos Fernandez'],
  ['DISTRIBUIDORA NACIONAL',     'COSTOS', 'DINAC',              'Dinac'],
  ['AGAMA',                      'COSTOS', 'AGAMA',              'Agama'],
  ['TRENDY',                     'COSTOS', 'TRENDY',             'Trendy'],
  ['OPAZO Y CAAMA',              'COSTOS', 'BISCOMUND',          'Biscomund'],
  ['TRESMONTES',                 'COSTOS', 'TRESMONTES',         'Tresmontes'],
  ['CONSORCIO INDUSTRIAL DE ALIME','COSTOS','CIAL',              'Cial'],
  ['VICEQUIM',                   'COSTOS', 'VICEQUIM',           'Vicequim'],
  ['COMERCIALIZADORA AGRICOLA JOS','COSTOS','AGRICOLA JOSE',     'Agricola Jose'],
  ['SALINAS CONTRERAS',          'COSTOS', 'PALTA SALINAS',      'Palta Salinas'],
  ['SALAZAR ESCOBILLANA',        'COSTOS', 'PALTA',              'Palta Ricardo'],
  ['VASQUEZ HUENCHUAL',          'COSTOS', 'FRUTA VASQUEZ',      'Fruta Vasquez'],
  ['DIAZ CEA CESAR',             'COSTOS', 'QUILTRATUE',         'Quiltratue'],
  ['MORALES OLIVARES',           'COSTOS', 'EMPANADAS MORALES',  'Empanadas Morales'],
  ['SANTANA MAYOR',              'COSTOS', 'GALLETAS VEGANAS',   'Galletas Veganas'],
  ['INVERSIONES VIA K',          'COSTOS', 'OREO',               'Oreo'],
  ['NUEVA ESTACION',             'COSTOS', 'NUEVA ESTACIÓN',     'Nueva Estacion'],
  ['RUT 77279874',               'COSTOS', 'POSTRES',            'Arabito'],
  ['RUT 77627213',               'COSTOS', 'EMPANADAS SAN ISIDRO', 'Empanadas San Isidro'],
  ['RUT 76881543',               'COSTOS', 'LLANERO',            'Llanero'],
  ['RUT 77113718',               'COSTOS', 'DISPROCOL',          'Disprocol'],
  ['RUT 77953538',               'COSTOS', 'BOOM',               'Boom'],
  ['RUT 78245114',               'COSTOS', 'KREEMS',             'Kreems'],
  ['RUT 77882788',               'COSTOS', 'DISMARK',            'Dismark'],
  ['LO VALLEDOR',                'COSTOS', 'LO VALLEDOR',        'Valledor'],
  ['SAN JORGE',                  'COSTOS', 'SAN JORGE',          'San Jorge'],
  ['COMERCIAL BOOM',             'COSTOS', 'BOOM',               'Boom'],
  ['FULL MOTO',                  'COSTOS', 'FULL MOTO',          'Full Moto'],
  ['NEMARICH',                   'COSTOS', 'NEMARICH',           'Nemarich'],
  ['AJUSTE CARGO INTERNET',      'GASTO OPE', 'INTERNET',        'Internet'],
  ['PAGO UNIRED',                'GASTO OPE', 'SERVICIOS BÁSICOS','Agua Unired'],
  ['KHIPU',                      'GASTO OPE', 'COMUNICACIONES',  'Celulares'],
  ['CONDOMINIO GEOCENTRO',       'GASTO OPE', 'GASTOS COMUNES',  'Gastos Comunes'],
  ['QUINCALLERIA',               'GASTO OPE', 'MATERIALES DE MANTENIMIENTO', 'Quincalleria'],
  ['FERRETERIA D',               'GASTO OPE', 'MATERIALES DE MANTENIMIENTO', 'Ferreteria'],
  ['PC PLAY',                    'GASTO OPE', 'MATERIALES DE MANTENIMIENTO', 'PC Play'],
  ['MATOS CHUMBES',              'GASTO OPE', 'PLASTICOS',       'Bolsas'],
  ['PAGO CW ENEL',               'GASTO OPE', 'SERVICIOS BÁSICOS', 'Enel'],
  ['ENEL',                       'GASTO OPE', 'SERVICIOS BÁSICOS', 'Enel'],
  ['DIAZ MARTINEZ RAUL',         'IMPUESTOS', 'IVA',             'Diaz Martinez'],
  ['MINIMARKET E CL',            'GASTO OPE', 'ADMINISTRATIVO',  'Almuerzo personal'],
  ['VERA PEREDA',                'GASTO OPE', 'ARRIENDO',        'Arriendo'],
  ['SALAZAR REQUEJO EDWIN',      'GASTO OPE', 'ADMINISTRATIVO',  'Edwin'],
  ['ROJAS REQUEJO ROS',          'GASTO OPE', 'SUELDO',          'Rossy'],
  ['CLINICA DENT',               'RETIRO_UTILIDAD', 'RETIRO SOCIO',     'Clinica Dental'],
  ['MINIMARKET AZH',             'PRESTAMO', 'MINIMARKET AZH',   'Prestamo AZH'],
];

// Normaliza nombres de proveedor para cruzarlos con la tabla `proveedores` de Pedidos Marín
// (sin tildes/mayúsculas/puntuación) — mismo criterio que normalizarComparacion en ese Worker.
function normNombreProveedor(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[.\-_,()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Proveedores REALES de Pedidos Marín (tabla `proveedores`, misma D1) — para que las compras
// clasificadas acá por DICCIONARIO_FINANZAS usen el mismo nombre canónico que las ventas por
// proveedor, y así "Rotación por proveedor" pueda cruzar compra vs. venta del mismo proveedor.
async function cargarMapaProveedoresReales(env) {
  const mapa = {};
  try {
    const r = await env.DB.prepare("SELECT nombre FROM proveedores").all();
    (r.results || []).forEach(p => { mapa[normNombreProveedor(p.nombre)] = p.nombre; });
  } catch (e) { /* tabla proveedores aún no disponible */ }
  return mapa;
}

// Convierte a ISO ("AAAA-MM-DD") cualquier fecha reconocible (ISO ya, o "DD/MM/AAAA" /
// "DD/MM/AA", con "/" o "-"). Devuelve null si el formato no se puede interpretar — nunca
// adivina. payloadFinanciero excluye en silencio (WHERE fecha >= ?, comparación de texto)
// cualquier fila cuya fecha no sea ISO, así que guardar una fecha no reconocida la vuelve
// invisible en Registros y en todos los totales sin ningún aviso. Se usa acá (financiero
// AgregarFila/EditarFila) para no dejar guardar algo así, y también en migrar_fechas_cierre
// para corregir lo que ya haya quedado mal guardado antes de este fix.
function normalizarFechaISO(fecha) {
  const s = String(fecha || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2}|\d{4})$/);
  if (!m) return null;
  const anio = m[3].length === 2 ? '20' + m[3] : m[3];
  return anio + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0');
}

function limpiarMontoFinanzas(v) {
  const n = parseFloat(String(v || '0').replace(/\$/g, '').replace(/\./g, '').replace(/,/g, '.'));
  return isNaN(n) ? 0 : Math.round(n);
}

async function cargarDiccionarioAprendido(env) {
  try {
    const r = await env.DB.prepare("SELECT patron, tipo, categoria, nombre FROM diccionario_aprendido").all();
    return r.results || [];
  } catch (e) { return []; }
}

// Una regla aprendida de UNA sola palabra ("PAN", "AGUA", "TRANSPORTE") se busca como palabra
// completa: sin esto, "PAN" calzaba dentro de "COMPANIA" y mandaba a PANADERIA los pagos a
// "COMERCIAL ARCAYA Y COMPANIA" (y "AGUA" dentro de "AGUAS ANDINAS"). Las reglas de varias
// palabras siguen buscándose como texto corrido, porque el banco corta los nombres a mitad de
// palabra ("TEF A COMERCIAL SANTA EL").
function calzaReglaAprendida(descU, patron, palabraCompleta) {
  const p = String(patron).toUpperCase();
  if (descU.indexOf(p) === -1) return false;
  if (!palabraCompleta || /\s/.test(p)) return true;
  const letra = 'A-Z0-9ÁÉÍÓÚÜÑ';
  const esc = p.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  return new RegExp('(^|[^' + letra + '])' + esc + '([^' + letra + ']|$)').test(descU);
}

// `palabraCompleta` solo se activa para descripciones del banco (cartola). El detalle escrito a
// mano en el cuaderno de cierre sigue buscándose como texto corrido ("Panes" sigue siendo PAN).
function clasificarMovimientoEnMemoria(descripcion, aprendidos, proveedoresReales, usarDiccionarioEstatico = true, palabraCompleta = false) {
  const descU = String(descripcion || '').toUpperCase();
  for (const r of aprendidos) {
    if (calzaReglaAprendida(descU, r.patron, palabraCompleta)) return { tipo: r.tipo, categoria: r.categoria, nombre: r.nombre };
  }
  if (usarDiccionarioEstatico) {
    for (const [patron, tipo, categoria, nombre] of DICCIONARIO_FINANZAS) {
      if (descU.indexOf(patron) !== -1) return { tipo, categoria, nombre };
    }
  }
  // Red de seguridad final: si el texto del banco menciona a un proveedor real de Pedidos
  // Marín (tabla `proveedores`) que todavía no está en lo aprendido ni en el diccionario
  // estático, se clasifica como COSTOS de ese proveedor en vez de mandarlo a Por revisar.
  if (proveedoresReales) {
    for (const nombreProv of proveedoresReales) {
      if (nombreProv && descU.indexOf(String(nombreProv).toUpperCase()) !== -1) {
        return { tipo: 'COSTOS', categoria: nombreProv, nombre: nombreProv };
      }
    }
  }
  return null;
}

async function clasificarMovimientoFinanzas(env, descripcion) {
  const aprendidos = await cargarDiccionarioAprendido(env);
  return clasificarMovimientoEnMemoria(descripcion, aprendidos, null, cfgLocal(env).diccionarioEstatico);
}

// Abonos a la deuda de sueldo de Rossy: la app "Deuda sueldo Rossy" registra SOLO abonos de deuda (no las
// quincenas del sueldo). Todo registro PAGO DEUDA / SUELDO DEUDA de finanzas debe estar ahí, venga del
// cierre de caja, de la cartola del banco o de una fila agregada/editada a mano. Esta función compara por
// (fecha, monto) lo que hay en finanzas con lo que ya tiene esa app e inserta SOLO lo que falte: se puede
// llamar las veces que sea sin duplicar. Nunca borra nada de la otra app. Si falla, no bloquea la acción.
async function sincronizarAbonosDeudaRossy(env) {
  if (!cfgLocal(env).espejoDeudaRossy || !env.DB_DEUDA_ROSSY) return 0;
  try {
    const abonos = (await env.DB.prepare(
      "SELECT fecha, monto, nombre, cuenta FROM registros WHERE tipo = 'PAGO DEUDA' AND UPPER(TRIM(categoria)) = 'SUELDO DEUDA' AND fecha >= ? ORDER BY fecha, id"
    ).bind(cfgLocal(env).fechaInicio).all()).results;
    if (!abonos.length) return 0;
    const yaEstan = (await env.DB_DEUDA_ROSSY.prepare(
      "SELECT fecha, monto FROM payments WHERE category_id = 'app_gastos_sep2026'"
    ).all()).results;
    const cuenta = {};
    yaEstan.forEach(p => { const k = p.fecha + '|' + Number(p.monto); cuenta[k] = (cuenta[k] || 0) + 1; });
    const nuevos = [];
    for (const a of abonos) {
      const k = a.fecha + '|' + Number(a.monto);
      if (cuenta[k] > 0) cuenta[k]--; else nuevos.push(a);
    }
    if (!nuevos.length) return 0;
    // Tipo de pago que muestra la app de Rossy: lo que salió del banco es "transferencia"; el
    // resto (cierre de caja, EFECTIVO) es "efectivo".
    await env.DB_DEUDA_ROSSY.batch(nuevos.map(a => env.DB_DEUDA_ROSSY.prepare(
      "INSERT INTO payments (category_id, fecha, monto, nota, tipo) VALUES ('app_gastos_sep2026', ?, ?, ?, ?)"
    ).bind(a.fecha, Number(a.monto), a.nombre || 'Rossy', String(a.cuenta || '').trim().toUpperCase() === 'BANCO' ? 'transferencia' : 'efectivo')));
    return nuevos.length;
  } catch (e) { return 0; }
}

async function ingestarCartolaDesdeFilas(env, filasCrudas, nombreArchivo) {
  // Separar candidatos válidos (abono o cargo) sin tocar la DB todavía
  const candAbono = [], candCargo = [];
  // BancoEstado (y probablemente otros) a veces le pone el MISMO "N° operación" a varias
  // transferencias de un mismo lote (ej. transferencias masivas a proveedores el mismo día).
  // Antes, como la clave de dedup era el nOperacion crudo, solo la PRIMERA fila de cada grupo
  // se guardaba y el resto se descartaba en silencio como si ya existiera — se perdieron 12 de
  // 13 filas de un mismo N° operación en producción. La clave ahora incluye fecha+monto+
  // descripción además del nOperacion — así identifica cada fila por su CONTENIDO, no por su
  // posición/orden dentro del archivo. Esto importa: una primera versión de este fix usaba un
  // contador de ocurrencia por orden de aparición, pero el orden en que el parser del navegador
  // entrega las filas no está garantizado que sea siempre el mismo entre una carga y una
  // re-carga del mismo archivo — con eso, una fila ya insertada bajo la posición N podía
  // reprocesarse bajo la posición M y duplicarse. Por contenido, la fecha+monto+descripción de
  // cada fila es la misma sin importar el orden, así que la clave sigue siendo determinística.
  for (const f of filasCrudas) {
    const cargo = limpiarMontoFinanzas(f.cargo);
    const abono = limpiarMontoFinanzas(f.abono);
    const descU = String(f.descripcion || '').toUpperCase();
    if (abono > 0) {
      if (descU.indexOf('RED GLOBAL') !== -1) continue; // esa plata llega por el reporte SCQ
      if (!f.nOperacion) continue;
      candAbono.push({ ...f, abono, descU, claveVieja: 'OP|' + f.nOperacion, clave: 'OP|' + f.nOperacion + '|' + f.fecha + '|' + abono + '|' + descU });
    } else {
      if (!cargo || cargo <= 0) continue;
      if (!f.nOperacion) continue;
      candCargo.push({ ...f, cargo, claveVieja: 'OP|' + f.nOperacion, clave: 'OP|' + f.nOperacion + '|' + f.fecha + '|' + cargo + '|' + descU });
    }
  }

  // Cuántas filas de ESTE archivo comparten cada N° de operación — determina si se puede
  // confiar en la claveVieja (formato anterior a este fix, solo el nOperacion crudo) para
  // detectar duplicados de cargas ya hechas ANTES de este cambio: si el número es único en
  // este archivo, la claveVieja identifica esa fila sin ambigüedad. Si se repite (el caso del
  // bug), la claveVieja es la MISMA para las 13 filas y no permite saber cuál de ellas fue la
  // que ya se había colado — para esas se usa solo la clave nueva (por contenido).
  const conteoNop = {};
  [...candAbono, ...candCargo].forEach(f => { conteoNop[f.nOperacion] = (conteoNop[f.nOperacion] || 0) + 1; });

  const todasClaves = [...candAbono, ...candCargo].map(c => c.clave);
  const clavesViejasAConsultar = Array.from(new Set(
    [...candAbono, ...candCargo].filter(f => conteoNop[f.nOperacion] === 1).map(f => f.claveVieja)
  ));
  const yaExisten = new Set();
  for (const bloque of chunkArray([...todasClaves, ...clavesViejasAConsultar], 100)) {
    if (!bloque.length) continue;
    const placeholders = bloque.map(() => '?').join(',');
    const rs = await env.DB.prepare(`SELECT clave FROM control_dedup WHERE clave IN (${placeholders})`).bind(...bloque).all();
    rs.results.forEach(r => yaExisten.add(r.clave));
  }
  // Si la claveVieja de una fila (nOperacion único en este archivo) ya estaba registrada por
  // una carga anterior a este fix, se marca también la clave NUEVA como "ya existe" — es la que
  // el resto del código consulta — para no reinsertar algo que ya se cargó antes.
  [...candAbono, ...candCargo].forEach(f => {
    if (conteoNop[f.nOperacion] === 1 && yaExisten.has(f.claveVieja)) yaExisten.add(f.clave);
  });

  // registros.n_operacion es UNIQUE, así que dos filas con el mismo N° de operación (mismo
  // caso de arriba) no se pueden insertar tal cual — se les agrega un sufijo "-2", "-3"...
  // verificado contra lo que ya exista en la tabla (por si una carga anterior ya usó ese mismo
  // número, como pasaba antes de este fix con la primera fila de cada grupo repetido).
  const nOpsDelArchivo = Array.from(new Set([...candAbono, ...candCargo].map(f => f.nOperacion)));
  const nOpsOcupados = new Set();
  for (const bloque of chunkArray(nOpsDelArchivo, 40)) {
    if (!bloque.length) continue;
    const condiciones = bloque.map(() => `n_operacion = ? OR n_operacion LIKE ?`).join(' OR ');
    const binds = bloque.flatMap(b => [b, b + '-%']);
    const rs = await env.DB.prepare(`SELECT n_operacion FROM registros WHERE ${condiciones}`).bind(...binds).all();
    rs.results.forEach(r => nOpsOcupados.add(r.n_operacion));
  }
  const nOperacionUnico = base => {
    if (!nOpsOcupados.has(base)) { nOpsOcupados.add(base); return base; }
    let i = 2;
    while (nOpsOcupados.has(base + '-' + i)) i++;
    const candidato = base + '-' + i;
    nOpsOcupados.add(candidato);
    return candidato;
  };

  let escritos = 0, revisar = 0;
  const duplicados = todasClaves.filter(c => yaExisten.has(c)).length;
  const stmts = [];
  const clavesNuevas = new Set();
  const aprendidos = candCargo.length ? await cargarDiccionarioAprendido(env) : [];
  const proveedoresReales = candCargo.length ? Object.values(await cargarMapaProveedoresReales(env)) : [];

  const patronesPrestamo = cfgLocal(env).patronesPrestamoEntreLocales;
  for (const f of candAbono) {
    if (yaExisten.has(f.clave) || clavesNuevas.has(f.clave)) continue;
    const nOp = nOperacionUnico(f.nOperacion);
    if (patronesPrestamo.some(p => f.descU.indexOf(p) !== -1)) {
      stmts.push(env.DB.prepare(
        `INSERT INTO registros (nombre, fecha, categoria, tipo, cuenta, monto, n_operacion, origen) VALUES (?,?,?,?,?,?,?,?)`
      ).bind(f.descripcion || 'Préstamo desde Marín 376', f.fecha, 'PRÉSTAMO DESDE MARÍN 376', 'TRASPASO_INTERNO', 'BANCO', f.abono, nOp, 'CARTOLA'));
      escritos++;
    } else if (f.descU.indexOf('DEVOLUCION DE IMPUESTO') !== -1) {
      stmts.push(env.DB.prepare(
        `INSERT INTO registros (nombre, fecha, categoria, tipo, cuenta, monto, n_operacion, origen) VALUES (?,?,?,?,?,?,?,?)`
      ).bind('Devolucion PPM', f.fecha, 'PPM F22', 'INGRESO', 'BANCO', f.abono, nOp, 'CARTOLA'));
      escritos++;
    } else if (f.abono > 100000) {
      stmts.push(env.DB.prepare(
        `INSERT INTO por_revisar (fecha, n_operacion, descripcion, monto, motivo, archivo) VALUES (?,?,?,?,?,?)`
      ).bind(f.fecha, nOp, f.descripcion, f.abono, 'Transferencia recibida > $100.000: confirmar si es venta', nombreArchivo));
      revisar++;
    } else {
      stmts.push(env.DB.prepare(
        `INSERT INTO registros (nombre, fecha, categoria, tipo, cuenta, monto, n_operacion, origen) VALUES (?,?,?,?,?,?,?,?)`
      ).bind('Transferencia cliente', f.fecha, 'TRANSFERENCIA CLIENTES', 'INGRESO', 'BANCO', f.abono, nOp, 'CARTOLA'));
      escritos++;
    }
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO control_dedup (clave) VALUES (?)").bind(f.clave));
    clavesNuevas.add(f.clave);
  }

  for (const f of candCargo) {
    if (yaExisten.has(f.clave) || clavesNuevas.has(f.clave)) continue;
    const nOp = nOperacionUnico(f.nOperacion);
    const match = clasificarMovimientoEnMemoria(f.descripcion, aprendidos, proveedoresReales, cfgLocal(env).diccionarioEstatico, true);
    if (match) {
      stmts.push(env.DB.prepare(
        `INSERT INTO registros (nombre, fecha, categoria, tipo, cuenta, monto, n_operacion, origen) VALUES (?,?,?,?,?,?,?,?)`
      ).bind(match.nombre, f.fecha, match.categoria, match.tipo, 'BANCO', f.cargo, nOp, 'CARTOLA'));
      escritos++;
    } else {
      stmts.push(env.DB.prepare(
        `INSERT INTO por_revisar (fecha, n_operacion, descripcion, monto, motivo, archivo) VALUES (?,?,?,?,?,?)`
      ).bind(f.fecha, nOp, f.descripcion, f.cargo, 'Sin clasificar (cargo)', nombreArchivo));
      revisar++;
    }
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO control_dedup (clave) VALUES (?)").bind(f.clave));
    clavesNuevas.add(f.clave);
  }

  if (stmts.length) await batchRun(env, stmts, 100);
  await sincronizarAbonosDeudaRossy(env); // los abonos de Rossy que entraron por el banco también van a su app
  return { total_filas: filasCrudas.length, escritos_registros: escritos, enviados_a_revisar: revisar, duplicados_omitidos: duplicados };
}

async function ingestarAbonosSCQ(env, filasCrudas, nombreArchivo) {
  const candidatos = [];
  let ignoradas = 0;
  const motivosIgnoradas = { anuladas: 0, sin_monto: 0, sin_operacion: 0, sin_fecha: 0, reversadas: 0 };

  // Una "Reversal Purchase" llega como fila aparte con Monto venta NEGATIVO y el
  // MISMO N° de operación que la compra original (que queda en el reporte como
  // "Pagado"). Antes la reversa se descartaba por monto <= 0 y la compra original
  // entraba igual, contando dos veces una venta que el POS anuló y volvió a cobrar
  // con otro N° de operación (caso real: 18/09/2026, $12.000, op 101832037655).
  // Se juntan esas operaciones primero para no insertar la original y, si ya
  // entró en una carga anterior, borrarla.
  const opsReversadas = new Set();
  for (const f of filasCrudas) {
    if (f.nOperacion && limpiarMontoFinanzas(f.montoVenta) < 0) opsReversadas.add(String(f.nOperacion).trim());
  }

  for (const f of filasCrudas) {
    const estado = String(f.estado || '').toUpperCase();
    if (estado.indexOf('ANULAD') !== -1 || estado.indexOf('RECHAZ') !== -1) { ignoradas++; motivosIgnoradas.anuladas++; continue; }
    const montoVenta = limpiarMontoFinanzas(f.montoVenta);
    const totalAbono = limpiarMontoFinanzas(f.totalAbono);
    if (!f.nOperacion) { ignoradas++; motivosIgnoradas.sin_operacion++; continue; }
    if (opsReversadas.has(String(f.nOperacion).trim())) { ignoradas++; motivosIgnoradas.reversadas++; continue; }
    if (!montoVenta || montoVenta <= 0) { ignoradas++; motivosIgnoradas.sin_monto++; continue; }
    // La fecha llega ya normalizada a YYYY-MM-DD desde el parser del front
    // (que acepta DD-MM-YYYY). Se valida igual para que una fila con fecha
    // corrupta no entre silenciosamente con ym vacío.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(f.fecha || ''))) { ignoradas++; motivosIgnoradas.sin_fecha++; continue; }
    candidatos.push({
      fecha: f.fecha, nOperacion: f.nOperacion, montoVenta,
      comision: Math.max(0, montoVenta - totalAbono),
      clave: 'SCQTX|' + f.nOperacion,
      nopVenta: 'SCQ-' + f.nOperacion + '-V',
      nopComision: 'SCQ-' + f.nOperacion + '-C'
    });
  }

  // ------------------------------------------------------------------
  // CAUSA RAÍZ DEL UNIQUE: la deduplicación se hacía SOLO contra la tabla
  // control_dedup, pero la restricción UNIQUE vive en registros.n_operacion.
  // Son dos fuentes de verdad distintas: si una venta ya estaba en registros
  // pero su clave no quedó en control_dedup (lote anterior abortado a mitad,
  // carga por otra vía, o limpieza parcial), el filtro no la detectaba, el
  // INSERT se ejecutaba igual y reventaba el UNIQUE.
  // Ahora se consulta también la tabla real, que es la que impone el UNIQUE.
  // ------------------------------------------------------------------
  const yaExisten = new Set();

  for (const bloque of chunkArray(candidatos, 100)) {
    if (!bloque.length) continue;
    const claves = bloque.map(c => c.clave);
    const ph = claves.map(() => '?').join(',');
    const rs = await env.DB.prepare(`SELECT clave FROM control_dedup WHERE clave IN (${ph})`).bind(...claves).all();
    rs.results.forEach(r => yaExisten.add(r.clave));
  }

  for (const bloque of chunkArray(candidatos, 100)) {
    if (!bloque.length) continue;
    const nops = bloque.map(c => c.nopVenta);
    const ph = nops.map(() => '?').join(',');
    const rs = await env.DB.prepare(`SELECT n_operacion FROM registros WHERE n_operacion IN (${ph})`).bind(...nops).all();
    rs.results.forEach(r => {
      const m = String(r.n_operacion || '').match(/^SCQ-(.+)-V$/);
      if (m) yaExisten.add('SCQTX|' + m[1]);
    });
  }

  const nuevos = candidatos.filter(c => !yaExisten.has(c.clave));
  const yaEstaban = candidatos.filter(c => yaExisten.has(c.clave));

  // Rango de fechas y meses de un grupo, para que el resumen diga qué entró
  // y qué no en vez de un error crudo.
  const resumenGrupo = arr => {
    if (!arr.length) return { n: 0, desde: null, hasta: null, meses: [] };
    const fs = arr.map(c => c.fecha).sort();
    const porMes = {};
    fs.forEach(f => { const ym = f.slice(0, 7); porMes[ym] = (porMes[ym] || 0) + 1; });
    return {
      n: arr.length, desde: fs[0], hasta: fs[fs.length - 1],
      meses: Object.keys(porMes).sort().map(ym => ({ ym, n: porMes[ym] }))
    };
  };

  const stmts = [];
  const conteoPorYm = {};
  for (const c of nuevos) {
    // INSERT OR IGNORE: aunque quedara algún duplicado que las dos consultas
    // anteriores no vieran (p. ej. carga simultánea), la fila se omite en
    // silencio en vez de abortar el lote entero.
    stmts.push(env.DB.prepare(
      `INSERT OR IGNORE INTO registros (nombre, fecha, categoria, tipo, cuenta, monto, n_operacion, origen) VALUES (?,?,?,?,?,?,?,?)`
    ).bind('Venta tarjeta SCQ', c.fecha, 'VENTAS TARJETA', 'INGRESO', 'BANCO', c.montoVenta, c.nopVenta, 'SCQ'));
    if (c.comision > 0) {
      stmts.push(env.DB.prepare(
        `INSERT OR IGNORE INTO registros (nombre, fecha, categoria, tipo, cuenta, monto, n_operacion, origen) VALUES (?,?,?,?,?,?,?,?)`
      ).bind('Comision SCQ', c.fecha, 'COMISION POS', 'GASTO OPE', 'BANCO', c.comision, c.nopComision, 'SCQ'));
    }
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO control_dedup (clave) VALUES (?)").bind(c.clave));
    const ym = c.fecha.slice(0, 7);
    conteoPorYm[ym] = (conteoPorYm[ym] || 0) + 1;
  }

  // Compras reversadas que ya habían entrado en una carga anterior: se borran
  // (venta + comisión + clave de dedup) y se descuentan del conteo de transacciones.
  const reversasBorradas = [];
  for (const op of opsReversadas) {
    const ex = await env.DB.prepare("SELECT fecha, monto FROM registros WHERE n_operacion = ?").bind('SCQ-' + op + '-V').first();
    if (!ex) continue;
    stmts.push(env.DB.prepare("DELETE FROM registros WHERE n_operacion IN (?, ?)").bind('SCQ-' + op + '-V', 'SCQ-' + op + '-C'));
    stmts.push(env.DB.prepare("DELETE FROM control_dedup WHERE clave = ?").bind('SCQTX|' + op));
    const ym = String(ex.fecha).slice(0, 7);
    conteoPorYm[ym] = (conteoPorYm[ym] || 0) - 1;
    reversasBorradas.push({ n_operacion: op, fecha: ex.fecha, monto: ex.monto });
  }

  let filasEscritas = 0;
  let erroresEscritura = [];
  if (stmts.length) {
    filasEscritas = await batchRun(env, stmts, 100);
    erroresEscritura = batchRun.ultimosFallidos || [];
  }

  const stmtsTx = Object.keys(conteoPorYm).filter(ym => conteoPorYm[ym]).map(ym =>
    env.DB.prepare(
      `INSERT INTO control_tx (ym, n_transacciones) VALUES (?, ?)
       ON CONFLICT(ym) DO UPDATE SET n_transacciones = n_transacciones + ?`
    ).bind(ym, conteoPorYm[ym], conteoPorYm[ym])
  );
  if (stmtsTx.length) await batchRun(env, stmtsTx, 100);

  return {
    total_filas: filasCrudas.length,
    transacciones_escritas: nuevos.length,
    duplicadas_omitidas: yaEstaban.length,
    reversas_borradas: reversasBorradas,
    ignoradas,
    motivos_ignoradas: motivosIgnoradas,
    filas_db_escritas: filasEscritas,
    errores_escritura: erroresEscritura,
    nuevas: resumenGrupo(nuevos),
    duplicadas: resumenGrupo(yaEstaban),
    meses_detectados: Object.keys(conteoPorYm).filter(ym => conteoPorYm[ym] > 0).sort()
  };
}

async function financieroEditarFila(env, body) {
  const id = body.rowIndex;
  if (!id) return { ok: false, error: 'Falta rowIndex' };
  const v = body.valores || {};
  const campos = [], valores = [];
  if (v.nombre !== undefined) { campos.push('nombre = ?'); valores.push(v.nombre); }
  if (v.fecha !== undefined) {
    const fechaIso = normalizarFechaISO(v.fecha);
    if (fechaIso === null) return { ok: false, error: 'Fecha no reconocida: "' + v.fecha + '" (usa DD/MM/AAAA o AAAA-MM-DD)' };
    campos.push('fecha = ?'); valores.push(fechaIso);
  }
  if (v.categoria !== undefined) { campos.push('categoria = ?'); valores.push(v.categoria); }
  if (v.tipo !== undefined) { campos.push('tipo = ?'); valores.push(v.tipo); }
  if (v.cuenta !== undefined) { campos.push('cuenta = ?'); valores.push(v.cuenta); }
  if (v.monto !== undefined) { campos.push('monto = ?'); valores.push(Number(v.monto) || 0); }
  if (v.subtipo !== undefined) { campos.push('subtipo_original = ?'); valores.push(v.subtipo); }
  if (!campos.length) return { ok: false, error: 'Nada que actualizar' };
  campos.push("actualizado_en = datetime('now')");
  valores.push(id);
  await env.DB.prepare(`UPDATE registros SET ${campos.join(', ')} WHERE id = ?`).bind(...valores).run();
  if (v.tipo === 'PAGO DEUDA' || String(v.categoria || '').toUpperCase() === 'SUELDO DEUDA') await sincronizarAbonosDeudaRossy(env);
  return { ok: true, fila: id };
}

async function financieroEliminarFila(env, body) {
  const id = body.rowIndex;
  if (!id) return { ok: false, error: 'Falta rowIndex' };
  await env.DB.prepare("DELETE FROM registros WHERE id = ?").bind(id).run();
  return { ok: true };
}

async function financieroAgregarFila(env, body) {
  const v = body.valores || {};
  // Vacío se permite (fila recién creada desde "+ Agregar registro", aún sin llenar); lo que
  // NO se permite es un texto que parezca fecha pero no se pueda interpretar como tal — eso
  // es justo lo que antes quedaba invisible en Registros y en todos los totales sin aviso.
  const fechaIso = v.fecha ? normalizarFechaISO(v.fecha) : '';
  if (v.fecha && fechaIso === null) return { ok: false, error: 'Fecha no reconocida: "' + v.fecha + '" (usa DD/MM/AAAA o AAAA-MM-DD)' };
  const nop = v.nop || ('MANUAL-' + Date.now());
  await env.DB.prepare(
    `INSERT INTO registros (nombre, fecha, categoria, tipo, cuenta, monto, n_operacion, origen, subtipo_original) VALUES (?,?,?,?,?,?,?,?,?)`
  ).bind(v.nombre || '', fechaIso, v.categoria || '', v.tipo || '', v.cuenta || 'EFECTIVO', Number(v.monto) || 0, nop, 'MANUAL', v.subtipo || '').run();

  // Si viene de aprobar un movimiento de Por revisar, aprende el patrón para
  // clasificar solo la próxima vez (igual que hacía Apps Script).
  let aprendido = false;
  if (v.categoria && v.tipo && v.aprenderPatron !== false) {
    const clave = v.patron || v.nombre;
    // Las transferencias a cuentas de la familia/dueños ("TEF BANCOESTADO A SALAZAR REQUEJO E")
    // sirven para cualquier cosa (almuerzo, celulares, Claude, sueldo...). Si se aprendiera su
    // descripción, el próximo cargo con ese texto se clasificaría solo y mal. Se aprueba la fila
    // igual, pero sin crear la regla.
    if (clave && !esPatronGenericoDeFamilia(clave)) {
      aprendido = true;
      await env.DB.prepare(
        `INSERT INTO diccionario_aprendido (patron, tipo, categoria, nombre) VALUES (?,?,?,?)
         ON CONFLICT(patron) DO UPDATE SET tipo=excluded.tipo, categoria=excluded.categoria, nombre=excluded.nombre`
      ).bind(String(clave).toUpperCase(), v.tipo, v.categoria, v.nombre || clave).run();
    }
  }
  if (v.tipo === 'PAGO DEUDA') await sincronizarAbonosDeudaRossy(env);
  return { ok: true, aprendido };
}

// Descripciones del banco que apuntan a una cuenta de la familia o de los socios: no se aprenden.
const PATRONES_NO_APRENDER = ['SALAZAR REQUEJO', 'REQUEJO CALDERON', 'SALAZAR MONDRAGON'];
function esPatronGenericoDeFamilia(clave) {
  const u = String(clave || '').toUpperCase();
  return PATRONES_NO_APRENDER.some(p => u.indexOf(p) !== -1);
}

// Crea un proveedor nuevo desde el panel (tarjeta de Revisar o Registros). Va a la misma tabla
// `proveedores` que usa Pedidos, así que aparece allá y en todas las listas sin hacer nada más.
// Si ya existe uno que se escribe igual sin contar mayúsculas, tildes ni signos, no crea otro:
// devuelve el existente (así "SAN JORGE" y "San Jorge." no se parten en dos).
async function financieroCrearProveedor(env, body) {
  const nombre = String(body.nombre || '').toUpperCase().replace(/\s+/g, ' ').trim();
  if (nombre.length < 2) return { ok: false, error: 'Escribe el nombre del proveedor' };
  if (nombre.length > 60) return { ok: false, error: 'El nombre es muy largo (máximo 60 letras)' };
  const mapa = await cargarMapaProveedoresReales(env);
  const existente = mapa[normNombreProveedor(nombre)];
  if (existente) return { ok: true, creado: false, nombre: existente };
  try {
    await env.DB.prepare("INSERT INTO proveedores (nombre) VALUES (?)").bind(nombre).run();
  } catch (e) {
    // Otro dispositivo lo creó justo antes (nombre es UNIQUE): se usa el que quedó.
    const otra = await cargarMapaProveedoresReales(env);
    const ya = otra[normNombreProveedor(nombre)];
    if (ya) return { ok: true, creado: false, nombre: ya };
    throw e;
  }
  return { ok: true, creado: true, nombre };
}

async function financieroQuitarRevisar(env, body) {
  const id = body.fila;
  if (!id) return { ok: false, error: 'Falta fila' };
  await env.DB.prepare("DELETE FROM por_revisar WHERE id = ?").bind(id).run();
  return { ok: true };
}

// ---------- Cuentas por pagar (facturas de proveedores + gastos fijos) ----------
// Tablas cuentas_pagar, reglas_pago y gastos_fijos en el esquema de cada local.
// Marcar "pagada" NO crea una fila en `registros`: los pagos ya entran por el cierre de caja
// (efectivo) y por la cartola del banco (transferencias); crearla aquí los contaría dos veces.
function hoyChile() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago" }).format(new Date());
}
function sumarDias(iso, n) {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
// regla: { tipo: 'dia_semana' (valor 1=lunes..7=domingo) | 'dias' (valor = días de crédito) | 'contado' }
function calcularVence(regla, fechaDoc) {
  if (!regla || !fechaDoc) return null;
  if (regla.tipo === "contado") return fechaDoc;
  if (regla.tipo === "dias") return sumarDias(fechaDoc, Number(regla.valor) || 0);
  if (regla.tipo === "dia_semana") {
    const objetivo = (Number(regla.valor) || 1) % 7; // getUTCDay: 0=domingo
    const dow = new Date(fechaDoc + "T12:00:00Z").getUTCDay();
    let dif = (objetivo - dow + 7) % 7;
    if (dif === 0) dif = 7; // llegó el mismo día de pago: se paga en la visita siguiente
    return sumarDias(fechaDoc, dif);
  }
  return null;
}
function ultimoDiaMes(anio, mes) { return new Date(Date.UTC(anio, mes, 0)).getUTCDate(); }

// Crea (una sola vez por período) los pagos de los gastos fijos del mes actual y el siguiente.
async function generarGastosFijos(env) {
  const gastos = (await env.DB.prepare("SELECT * FROM gastos_fijos WHERE activo = 1").all()).results || [];
  if (!gastos.length) return;
  const hoy = hoyChile();
  let anio = Number(hoy.slice(0, 4)), mes = Number(hoy.slice(5, 7));
  const periodos = [];
  for (let i = 0; i < 2; i++) {
    periodos.push({ anio, mes });
    mes++; if (mes > 12) { mes = 1; anio++; }
  }
  const stmts = [];
  for (const g of gastos) {
    const meses = String(g.meses || "").split(",").map(x => Number(x.trim())).filter(Boolean);
    let montoUsar = Number(g.monto) || 0;
    if (Number(g.variable) === 1) {
      const ult = await env.DB.prepare("SELECT monto FROM cuentas_pagar WHERE gasto_fijo_id = ? AND estimado = 0 ORDER BY vence DESC LIMIT 1").bind(g.id).first();
      if (ult && Number(ult.monto) > 0) montoUsar = Number(ult.monto);
    }
    if (g.frecuencia === "semanal") {
      // Un pago por cada semana: dia = día de la semana (1 lunes … 7 domingo). Desde hoy hasta fin del mes siguiente.
      const ult = periodos[periodos.length - 1];
      const fin = ult.anio + "-" + String(ult.mes).padStart(2, "0") + "-" + String(ultimoDiaMes(ult.anio, ult.mes)).padStart(2, "0");
      const objetivo = (Math.min(Math.max(1, Number(g.dia) || 5), 7)) % 7; // getUTCDay: 0 domingo
      let f = hoy;
      while (new Date(f + "T12:00:00Z").getUTCDay() !== objetivo) f = sumarDias(f, 1);
      for (; f <= fin; f = sumarDias(f, 7)) {
        stmts.push(env.DB.prepare(
          `INSERT INTO cuentas_pagar (tipo, concepto, vence, monto, estimado, gasto_fijo_id, periodo, origen)
           VALUES ('gasto_fijo', ?, ?, ?, ?, ?, ?, 'GASTO_FIJO') ON CONFLICT (gasto_fijo_id, periodo) DO NOTHING`
        ).bind(g.concepto, f, montoUsar, Number(g.variable) === 1 ? 1 : 0, g.id, f));
      }
      continue;
    }
    for (const p of periodos) {
      if (g.frecuencia === "diaria") {
        // Pago diario: una sola cuenta al mes (fin de mes) por monto diario × días; el mes en curso, solo los días que quedan.
        const ud = ultimoDiaMes(p.anio, p.mes);
        const periodo = p.anio + "-" + String(p.mes).padStart(2, "0");
        const dias = periodo === hoy.slice(0, 7) ? ud - Number(hoy.slice(8, 10)) + 1 : ud;
        stmts.push(env.DB.prepare(
          `INSERT INTO cuentas_pagar (tipo, concepto, vence, monto, estimado, gasto_fijo_id, periodo, origen, nota)
           VALUES ('gasto_fijo', ?, ?, ?, 0, ?, ?, 'GASTO_FIJO', ?) ON CONFLICT (gasto_fijo_id, periodo) DO NOTHING`
        ).bind(g.concepto, periodo + "-" + String(ud).padStart(2, "0"), (Number(g.monto) || 0) * dias, g.id, periodo, dias + " días × " + (Number(g.monto) || 0)));
        continue;
      }
      if (g.frecuencia !== "mensual" && !meses.includes(p.mes)) continue;
      const dia = Math.min(Math.max(1, Number(g.dia) || 1), ultimoDiaMes(p.anio, p.mes));
      const periodo = p.anio + "-" + String(p.mes).padStart(2, "0");
      const vence = periodo + "-" + String(dia).padStart(2, "0");
      stmts.push(env.DB.prepare(
        `INSERT INTO cuentas_pagar (tipo, concepto, vence, monto, estimado, gasto_fijo_id, periodo, origen)
         VALUES ('gasto_fijo', ?, ?, ?, ?, ?, ?, 'GASTO_FIJO') ON CONFLICT (gasto_fijo_id, periodo) DO NOTHING`
      ).bind(g.concepto, vence, montoUsar, Number(g.variable) === 1 ? 1 : 0, g.id, periodo));
    }
  }
  if (stmts.length) await batchRun(env, stmts, 100);
}

async function payloadCuentasPagar(env) {
  await generarGastosFijos(env);
  const desde = sumarDias(hoyChile(), -45);
  const cuentas = (await env.DB.prepare(
    "SELECT * FROM cuentas_pagar WHERE estado = 'pendiente' OR fecha_pago >= ? ORDER BY vence, id"
  ).bind(desde).all()).results || [];
  const gastos = (await env.DB.prepare("SELECT * FROM gastos_fijos WHERE activo = 1 ORDER BY dia, concepto").all()).results || [];
  const reglas = (await env.DB.prepare("SELECT * FROM reglas_pago ORDER BY proveedor").all()).results || [];
  const proveedores = ((await env.DB.prepare("SELECT nombre FROM proveedores ORDER BY nombre").all()).results || []).map(r => r.nombre);
  // Recordatorios fijos (configuracion.recordatorios_diarios, una línea cada uno): se muestran siempre arriba.
  let recordatorios = [];
  try {
    const r = await env.DB.prepare("SELECT valor FROM configuracion WHERE clave = 'recordatorios_diarios'").first();
    recordatorios = String((r && r.valor) || "").split("\n").map(x => x.trim()).filter(Boolean);
  } catch (_) {}
  return { ok: true, hoy: hoyChile(), cuentas, gastos, reglas, proveedores, recordatorios };
}

async function cxpGuardar(env, body) {
  const v = body.valores || {};
  const tipo = v.tipo === "gasto_fijo" ? "gasto_fijo" : "proveedor";
  const proveedor = String(v.proveedor || "").trim().toUpperCase();
  const concepto = String(v.concepto || "").trim();
  const monto = Math.round(Number(v.monto) || 0);
  if (tipo === "proveedor" && !proveedor) return { ok: false, error: "Falta el proveedor" };
  if (tipo === "gasto_fijo" && !concepto) return { ok: false, error: "Falta el concepto" };
  if (monto <= 0) return { ok: false, error: "Falta el monto" };
  const fechaDoc = v.fecha_doc ? normalizarFechaISO(v.fecha_doc) : "";
  if (v.fecha_doc && !fechaDoc) return { ok: false, error: "Fecha de factura no reconocida: " + v.fecha_doc };
  let vence = v.vence ? normalizarFechaISO(v.vence) : "";
  if (v.vence && !vence) return { ok: false, error: "Fecha de pago no reconocida: " + v.vence };
  if (!vence && proveedor) {
    // Sin regla = contado (solo San Jorge y PF dan crédito): se paga el mismo día de la factura.
    const regla = await env.DB.prepare("SELECT * FROM reglas_pago WHERE proveedor = ?").bind(proveedor).first();
    vence = calcularVence(regla || { tipo: "contado" }, fechaDoc || hoyChile());
  }
  if (!vence) return { ok: false, error: "Falta la fecha de pago (o define la regla de pago de " + (proveedor || "este proveedor") + ")" };
  if (v.id) {
    await env.DB.prepare(
      `UPDATE cuentas_pagar SET proveedor = ?, concepto = ?, n_factura = ?, fecha_doc = ?, vence = ?, monto = ?, estimado = 0, nota = ? WHERE id = ?`
    ).bind(proveedor || null, concepto || null, v.n_factura || null, fechaDoc || null, vence, monto, v.nota || null, Number(v.id)).run();
    return { ok: true, id: Number(v.id), vence };
  }
  // Evita duplicar la misma factura (mismo proveedor + N°) si se carga dos veces.
  if (proveedor && v.n_factura) {
    const ya = await env.DB.prepare("SELECT id FROM cuentas_pagar WHERE proveedor = ? AND n_factura = ?").bind(proveedor, String(v.n_factura)).first();
    if (ya) return { ok: false, error: "Ya existe la factura " + v.n_factura + " de " + proveedor };
  }
  await env.DB.prepare(
    `INSERT INTO cuentas_pagar (tipo, proveedor, concepto, n_factura, fecha_doc, vence, monto, nota, origen) VALUES (?,?,?,?,?,?,?,?,?)`
  ).bind(tipo, proveedor || null, concepto || null, v.n_factura || null, fechaDoc || null, vence, monto, v.nota || null, v.origen || "MANUAL").run();
  return { ok: true, vence };
}

async function cxpPagar(env, body) {
  const id = Number(body.id);
  if (!id) return { ok: false, error: "Falta id" };
  if (body.reabrir) {
    await env.DB.prepare("UPDATE cuentas_pagar SET estado = 'pendiente', fecha_pago = NULL, cuenta = NULL WHERE id = ?").bind(id).run();
    return { ok: true };
  }
  const cuenta = body.cuenta === "BANCO" ? "BANCO" : "EFECTIVO";
  const fecha = body.fecha_pago ? normalizarFechaISO(body.fecha_pago) : hoyChile();
  if (!fecha) return { ok: false, error: "Fecha de pago no reconocida" };
  const monto = Number(body.monto) > 0 ? Math.round(Number(body.monto)) : null;
  if (monto) await env.DB.prepare("UPDATE cuentas_pagar SET monto = ?, estimado = 0 WHERE id = ?").bind(monto, id).run();
  await env.DB.prepare("UPDATE cuentas_pagar SET estado = 'pagada', fecha_pago = ?, cuenta = ? WHERE id = ?").bind(fecha, cuenta, id).run();
  return { ok: true };
}

// Suscripción push del panel de Finanzas (solo el dueño). Va en marin376.push_finanzas, separada de
// push_subscriptions de Pedidos (celulares de los trabajadores). El aviso de las 9:00 lo manda marin-api.
async function pushFinanzasGuardar(env, body) {
  const sub = body.subscription;
  if (!sub || !sub.endpoint || !sub.keys) return { ok: false, error: "Suscripción inválida" };
  await env.DB.prepare(
    "INSERT INTO push_finanzas (endpoint, p256dh, auth, creado) VALUES (?,?,?,?) ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth"
  ).bind(sub.endpoint, sub.keys.p256dh, sub.keys.auth, hoyChile()).run();
  return { ok: true };
}
async function pushFinanzasQuitar(env, body) {
  if (!body.endpoint) return { ok: false, error: "Falta el endpoint" };
  await env.DB.prepare("DELETE FROM push_finanzas WHERE endpoint = ?").bind(body.endpoint).run();
  return { ok: true };
}

async function cxpEliminar(env, body) {
  const id = Number(body.id);
  if (!id) return { ok: false, error: "Falta id" };
  await env.DB.prepare("DELETE FROM cuentas_pagar WHERE id = ?").bind(id).run();
  return { ok: true };
}

async function cxpRegla(env, body) {
  const proveedor = String(body.proveedor || "").trim().toUpperCase();
  if (!proveedor) return { ok: false, error: "Falta el proveedor" };
  const tipo = String(body.tipo || "");
  if (!tipo) {
    await env.DB.prepare("DELETE FROM reglas_pago WHERE proveedor = ?").bind(proveedor).run();
    return { ok: true };
  }
  if (!["dia_semana", "dias", "contado"].includes(tipo)) return { ok: false, error: "Tipo de regla no válido" };
  const valor = tipo === "contado" ? 0 : Number(body.valor);
  if (tipo === "dia_semana" && !(valor >= 1 && valor <= 7)) return { ok: false, error: "Día de la semana no válido" };
  if (tipo === "dias" && !(valor >= 0 && valor <= 120)) return { ok: false, error: "Días de crédito no válidos" };
  await env.DB.prepare(
    "INSERT INTO reglas_pago (proveedor, tipo, valor) VALUES (?,?,?) ON CONFLICT (proveedor) DO UPDATE SET tipo = excluded.tipo, valor = excluded.valor"
  ).bind(proveedor, tipo, valor).run();
  return { ok: true };
}

async function cxpGastoFijo(env, body) {
  const v = body.valores || {};
  if (v.id && v.activo === 0) {
    await env.DB.prepare("UPDATE gastos_fijos SET activo = 0 WHERE id = ?").bind(Number(v.id)).run();
    // Los pagos futuros aún no pagados de ese gasto ya no corresponden.
    await env.DB.prepare("DELETE FROM cuentas_pagar WHERE gasto_fijo_id = ? AND estado = 'pendiente' AND vence >= ?").bind(Number(v.id), hoyChile()).run();
    return { ok: true };
  }
  const concepto = String(v.concepto || "").trim();
  const dia = Number(v.dia);
  const frecuencia = ["mensual", "semestral", "anual", "semanal", "diaria"].includes(v.frecuencia) ? v.frecuencia : "mensual";
  const porMeses = frecuencia === "semestral" || frecuencia === "anual";
  const meses = porMeses ? String(v.meses || "").replace(/[^\d,]/g, "") : "";
  if (!concepto) return { ok: false, error: "Falta el concepto" };
  if (frecuencia === "semanal" && !(dia >= 1 && dia <= 7)) return { ok: false, error: "Elige el día de la semana" };
  if (frecuencia !== "semanal" && frecuencia !== "diaria" && !(dia >= 1 && dia <= 31)) return { ok: false, error: "Día de pago no válido" };
  if (porMeses && !meses) return { ok: false, error: "Indica en qué meses se paga (ej. 1,7)" };
  const monto = Math.round(Number(v.monto) || 0);
  const variable = v.variable ? 1 : 0;
  if (v.id) {
    await env.DB.prepare("UPDATE gastos_fijos SET concepto = ?, monto = ?, dia = ?, frecuencia = ?, meses = ?, variable = ? WHERE id = ?")
      .bind(concepto, monto, dia || 1, frecuencia, meses, variable, Number(v.id)).run();
    if (frecuencia === "semanal" || frecuencia === "diaria") {
      // Fechas o montos por período cambian: se rehacen los pagos pendientes al volver a cargar.
      await env.DB.prepare("DELETE FROM cuentas_pagar WHERE gasto_fijo_id = ? AND estado = 'pendiente'").bind(Number(v.id)).run();
      return { ok: true };
    }
    // Ajusta los pagos pendientes ya generados que aún no tienen monto real.
    await env.DB.prepare("UPDATE cuentas_pagar SET concepto = ?, monto = CASE WHEN estimado = 1 OR ? = 0 THEN ? ELSE monto END WHERE gasto_fijo_id = ? AND estado = 'pendiente'")
      .bind(concepto, variable, monto, Number(v.id)).run();
  } else {
    await env.DB.prepare("INSERT INTO gastos_fijos (concepto, monto, dia, frecuencia, meses, variable) VALUES (?,?,?,?,?,?)")
      .bind(concepto, monto, dia || 1, frecuencia, meses, variable).run();
  }
  return { ok: true };
}

// Lectura de la foto del cuaderno. Por defecto usa Cloudflare Workers AI (gratis hasta ~10.000 "neuronas" al
// día, sin clave ni créditos); si el Worker no tiene el binding AI, o LECTOR_FOTO = "claude", usa la API de
// Claude (de pago). Los modelos de visión se prueban en orden y el primero que responda gana; se pueden
// cambiar sin tocar el código con la variable MODELO_FOTO (lista separada por comas).
const MODELOS_FOTO = ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/meta/llama-3.2-11b-vision-instruct'];

function extraerJSONdeTexto(texto) {
  let t = String(texto || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  const i = t.indexOf('{'), j = t.lastIndexOf('}');
  if (i >= 0 && j > i) t = t.slice(i, j + 1);
  return t;
}
// Los modelos pequeños a veces devuelven los montos como texto ("30.000", "$12.500"): se llevan a número.
function aNumeroMonto(v) {
  if (typeof v === 'number') return isFinite(v) ? Math.round(v) : 0;
  const n = Number(String(v == null ? '' : v).replace(/[^\d]/g, ''));
  return isFinite(n) ? n : 0;
}

// El cuaderno calcula la venta en efectivo así: Caja (apertura) − gastos = caja neta; Efectivo (contado al cierre) −
// caja neta = venta en efectivo. Con esas tres cifras se recalcula y se compara con lo que se leyó, porque un modelo
// gratuito se equivoca más con los dígitos. Prioridad: lo escrito en el cuaderno; si falta, se usa lo calculado.
// Devuelve { ok, calculada, mensaje, nivel } y puede completar extraido.venta_efectivo cuando venía en 0.
function verificarVentaEfectivo(extraido) {
  const caja = aNumeroMonto(extraido.caja), efectivo = aNumeroMonto(extraido.efectivo_total);
  const gastos = (extraido.costos_efectivo || []).reduce((a, c) => a + aNumeroMonto(c.monto), 0);
  const leida = aNumeroMonto(extraido.venta_efectivo);
  const fmt = n => (n < 0 ? '-$' : '$') + String(Math.abs(Math.round(n))).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  extraido.caja = caja; extraido.efectivo_total = efectivo;
  if (!caja || !efectivo) return { ok: null, calculada: null, mensaje: leida ? '' : 'No se pudo leer "Caja" y "Efectivo" para verificar la venta: revísala a mano.', nivel: leida ? '' : 'aviso' };
  const calculada = efectivo - caja + gastos;
  const cuenta = 'Efectivo ' + fmt(efectivo) + ' − Caja ' + fmt(caja) + ' + gastos ' + fmt(gastos) + ' = ' + fmt(calculada);
  if (calculada < 0) return { ok: false, calculada, mensaje: 'No cuadra: ' + cuenta + '. Alguna cifra de Caja, Efectivo o los gastos se leyó mal; revísalas.', nivel: 'aviso' };
  if (!leida) { extraido.venta_efectivo = calculada; return { ok: true, calculada, mensaje: 'Venta en efectivo calculada (no estaba escrita): ' + cuenta + '. Confírmala.', nivel: 'aviso' }; }
  if (leida === calculada) return { ok: true, calculada, mensaje: 'Cuadra: ' + cuenta + '.', nivel: 'ok' };
  // Error típico: tomar el total contado ("Efectivo") como si fuera la venta. Se corrige con la cuenta del cuaderno.
  if (leida === efectivo) { extraido.venta_efectivo = calculada; return { ok: true, calculada, mensaje: 'La IA leyó el total "Efectivo" (' + fmt(efectivo) + ') como venta; se corrigió con la cuenta del cuaderno: ' + cuenta + '. Confírmala.', nivel: 'aviso' }; }
  return { ok: false, calculada, mensaje: 'No cuadra: el cuaderno dice ' + fmt(leida) + ' pero ' + cuenta + '. Revisa los números en la foto (también pueden faltar gastos en la lista).', nivel: 'aviso' };
}

async function leerFotoConWorkersAI(env, prompt, imagenBase64, mediaType) {
  const modelos = env.MODELO_FOTO ? String(env.MODELO_FOTO).split(',').map(x => x.trim()).filter(Boolean) : MODELOS_FOTO;
  const url = 'data:' + (mediaType || 'image/jpeg') + ';base64,' + imagenBase64;
  const errores = [];
  for (const modelo of modelos) {
    const pedido = () => env.AI.run(modelo, {
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url } }] }],
      max_tokens: 2048, temperature: 0
    });
    try {
      let r;
      try { r = await pedido(); }
      catch (e) {
        // Llama 3.2 Vision pide aceptar su licencia una sola vez por cuenta enviando el texto "agree".
        if (/agree/i.test(String(e && e.message))) { await env.AI.run(modelo, { prompt: 'agree' }).catch(() => {}); r = await pedido(); }
        else throw e;
      }
      const texto = (r && (r.response || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content))) || '';
      if (typeof texto === 'object') return { texto: JSON.stringify(texto), modelo };
      if (String(texto).trim()) return { texto: String(texto), modelo };
      errores.push(modelo + ': respuesta vacía');
    } catch (e) { errores.push(modelo + ': ' + String((e && e.message) || e).slice(0, 160)); }
  }
  return { error: errores.join(' | ') || 'Sin modelos de visión configurados' };
}

// Lector con Gemini (Google AI Studio, capa gratuita): reemplaza a Workers AI al dejar Cloudflare. La clave va en el
// secreto GEMINI_API_KEY de Supabase (Edge Functions → Secrets). MODELO_GEMINI permite cambiar el modelo sin tocar código.
const MODELOS_GEMINI = ['gemini-3.8-flash'];
// Google retira modelos con el tiempo (los 2.x ya dan 404). Si los configurados fallan con 404, se pregunta a Google qué modelos
// "flash" hay disponibles para generateContent y se prueban de más nuevo a más antiguo, sin tocar código.
async function modelosGeminiDisponibles(key) {
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': key } });
    const j = await r.json();
    const ver = n => (/(\d+)\.(\d+)/.exec(n) || [0, 0, 0]).slice(1).map(Number);
    return (j.models || [])
      .filter(m => /flash/i.test(m.name) && !/lite|image|live|tts|thinking|audio/i.test(m.name) && (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''))
      .sort((a, b) => { const x = ver(a), y = ver(b); return (y[0] - x[0]) || (y[1] - x[1]); })
      .slice(0, 3);
  } catch (e) { return []; }
}
async function leerFotoConGemini(env, prompt, imagenBase64, mediaType) {
  const key = env.GEMINI_API_KEY;
  if (!key) return { error: 'Falta el secreto GEMINI_API_KEY (Supabase → Edge Functions → Secrets)' };
  let modelos = env.MODELO_GEMINI ? String(env.MODELO_GEMINI).split(',').map(x => x.trim()).filter(Boolean) : MODELOS_GEMINI;
  const errores = [];
  let yaBuscoDisponibles = false;
  for (let i = 0; i < modelos.length; i++) {
    const modelo = modelos[i];
    try {
      // Razonamiento mínimo: leer un cuaderno no necesita "pensar" mucho y así responde en segundos. Si el modelo no acepta ese
      // parámetro (400), se repite sin él. Cada intento tiene un corte de 60 s para que la app no quede esperando.
      const pedir = (conPensar) => fetch('https://generativelanguage.googleapis.com/v1beta/models/' + modelo + ':generateContent', {
        method: 'POST',
        headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(60000),
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }, { inline_data: { mime_type: mediaType || 'image/jpeg', data: imagenBase64 } }] }],
          generationConfig: Object.assign({ temperature: 0, maxOutputTokens: 8192, responseMimeType: 'application/json' },
            conPensar ? { thinkingConfig: { thinkingLevel: 'low' } } : {})
        })
      });
      let resp = await pedir(true);
      if (resp.status === 400) resp = await pedir(false);
      if (resp.status === 503 || resp.status === 429) { await new Promise(r => setTimeout(r, 2500)); resp = await pedir(true); }   // un reintento
      const j = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        errores.push(modelo + ': HTTP ' + resp.status + ' ' + String((j.error && j.error.message) || '').slice(0, 160));
        // 404 = modelo retirado; 503/429 = saturado: en ambos casos se suman los demás modelos flash que Google tenga disponibles.
        if ([404, 429, 503].includes(resp.status) && i === modelos.length - 1 && !yaBuscoDisponibles) {
          yaBuscoDisponibles = true;
          modelos = modelos.concat((await modelosGeminiDisponibles(key)).filter(m => !modelos.includes(m)));
        }
        continue;
      }
      const partes = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
      const texto = partes.map(x => x.text || '').join('');
      if (texto.trim()) return { texto, modelo };
      errores.push(modelo + ': respuesta vacía');
    } catch (e) { errores.push(modelo + ': ' + String((e && e.message) || e).slice(0, 160)); }
  }
  return { error: errores.join(' | ') };
}

async function leerFotoConClaude(env, prompt, imagenBase64, mediaType) {
  const apiKey = env.CLAUDE_API_KEY || env.ANTHROPIC_API_KEY;
  if (!apiKey) return { error: 'Falta el secreto CLAUDE_API_KEY en el Worker (Settings → Variables and Secrets)' };
  const payload = {
    model: 'claude-sonnet-5',
    max_tokens: 4096, // un cierre con muchas líneas de costos puede superar 1024 y cortar el JSON a la mitad
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType || 'image/jpeg', data: imagenBase64 } },
        { type: 'text', text: prompt }
      ]
    }]
  };
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!resp.ok) {
    let msg = 'HTTP ' + resp.status;
    try { const j = await resp.json(); if (j.error && j.error.message) msg += ' - ' + j.error.message; } catch (e) { }
    return { error: msg };
  }
  const data = await resp.json();
  if (data.error) return { error: data.error.message || 'Error de Claude API' };
  let texto = '';
  (data.content || []).forEach(b => { if (b.type === 'text') texto += b.text; });
  return { texto, modelo: 'claude-sonnet-5' };
}

async function financieroLeerCierre(env, body) {
  if (!body.imagenBase64) return { ok: false, error: 'No llegó la imagen' };

  const prompt =
    'Esta es una foto de un cierre de caja MANUSCRITO de un minimarket chileno (' + cfgLocal(env).nombre + '). ' +
    'El cuaderno normalmente tiene DOS tipos de líneas muy distintos:\n' +
    '1) GASTOS REALES pagados en efectivo ese día (ej: nombre de proveedor, ' + cfgLocal(env).personalCierre + '"Lavadora", ' +
    '"Agua", "Boom", "Bolsas", pagos a personas o proveedores). Estos SÍ van en costos_efectivo.\n' +
    '2) LÍNEAS DE RECONCILIACIÓN DE CAJA, que NO son gastos y debes EXCLUIR de costos_efectivo: ' +
    '"Caja apertura"/"Caja anterior" (saldo con que abrió la caja), "Efectivo" como TOTAL final de caja ' +
    '(no un gasto llamado "efectivo"), "Venta efectivo" (es un resultado, no un gasto), ' +
    '"Tarjetas"/"Compraqui"/"SCQ"/"Transferencia" (ventas con tarjeta o transferencia, ' +
    'no gastos), y cualquier subtotal con línea subrayada que sea una SUMA de los gastos de arriba. ' +
    'Si tienes dudas sobre si una línea es un gasto real o una reconciliación, exclúyela de costos_efectivo.\n\n' +
    'Para cada gasto real, sugiere también categoria y tipo usando EXACTAMENTE una de estas categorías ' +
    'conocidas del negocio (elige la más parecida por nombre/rubro; si ninguna calza bien usa categoria ' +
    '"OTROS EFECTIVO" y tipo "GASTO OPE"):\n' +
    (cfgLocal(env).personalCierre
      ? '- "Isabel" (persona) -> categoria "ISABEL", tipo "ISABEL" (línea de ensaladas)\n' +
        '- "Rossy"/"Sueldo" (abono diario a su sueldo atrasado) -> categoria "SUELDO DEUDA", tipo "PAGO DEUDA"\n' +
        '- "Rossy" con "horas extras" -> categoria "HORAS EXTRAS", tipo "GASTO OPE"\n'
      : '- "Sueldo" -> categoria "SUELDO", tipo "GASTO OPE"\n') +
    '- "Bolsas"/plástico -> categoria "BOLSAS", tipo "PLASTICOS"\n' +
    '- Proveedores de fruta/verdura/abarrotes/panadería (ej. "Boom", "Vega", nombres propios de personas) -> tipo "COSTOS"\n' +
    '- Agua, luz, mantención, insumos de limpieza (ej. "Lavadora", "Amasado") -> tipo "GASTO OPE"\n\n' +
    'CÓMO ES EL CUADERNO (así se calcula la venta en efectivo del día):\n' +
    '- Arriba va la fecha (ej. "01-11-26" = 01/11/2026; a veces con el día de la semana, que se ignora) y "Gastos:" con la lista de gastos del día, cada uno con su monto.\n' +
    '- "Caja" es el saldo con que abrió la caja ese día. Justo debajo se escribe el resultado de restarle los gastos (con signo "−").\n' +
    '- "Efectivo" es el TOTAL de dinero en efectivo contado al cerrar. Justo debajo se escribe, con signo "+", la resta ' +
    'Efectivo − (Caja menos gastos): ESE número con "+" es la VENTA EN EFECTIVO del día.\n' +
    '- "Tarjetas" y los números que siguen (otras ventas y el total del día) NO son gastos ni son la venta en efectivo: ignóralos.\n' +
    'EJEMPLO REAL:\n' +
    'Domingo / 01-11-26 / Gastos: / Pasaje: 1000 − / Caja: 241.530 / 240.530 − / Efectivo 344.540 / 104.010 + / tarjetas 222.106 / 448.442 / 774.558\n' +
    'Respuesta correcta: {"fecha":"01/11/2026","venta_efectivo":104010,"caja":241530,"efectivo_total":344540,' +
    '"costos_efectivo":[{"detalle":"Pasaje","monto":1000,"categoria":"PASAJE","tipo":"GASTO OPE"}]}\n' +
    '(104.010 sale de 344.540 − 240.530; 240.530 sale de 241.530 − 1.000. Caja, Efectivo, tarjetas y los totales NO van en costos_efectivo.)\n\n' +
    'Responde ÚNICAMENTE con JSON válido, sin texto adicional, sin markdown:\n' +
    '{\n' +
    '  "fecha": "DD/MM/AAAA o vacío si no aparece",\n' +
    '  "venta_efectivo": número (la venta en efectivo del día: el número con signo "+" que el cuaderno escribe justo debajo ' +
    'de la línea "Efectivo", o el que esté junto a la etiqueta "Venta efectivo" —a veces con una flecha "→"—. Cópialo EXACTAMENTE como ' +
    'está escrito; NO lo calcules tú. NUNCA uses la cifra de la línea "Efectivo" (el total contado, p. ej. 344.540) como venta. ' +
    'Si no hay ninguno de los dos, devuelve 0.),\n' +
    '  "caja": número (la cifra de la línea "Caja", el saldo de apertura; 0 si no aparece),\n' +
    '  "efectivo_total": número (la cifra de la línea "Efectivo", el total contado al cierre; 0 si no aparece),\n' +
    '  "costos_efectivo": [ {"detalle":"texto tal cual aparece", "monto":número, "categoria":"...", "tipo":"..."} ]\n' +
    '}\n' +
    'Los montos en Chile usan punto como separador de miles (ej: 45.000 = 45000). ' +
    'Si un número es ilegible, ponlo en 0 y no inventes. Devuelve solo el JSON.';

  const lector = String(env.LECTOR_FOTO || (env.GEMINI_API_KEY ? 'gemini' : env.AI ? 'workers-ai' : 'claude')).toLowerCase();
  if (lector === 'workers-ai' && !env.AI) return { ok: false, error: 'Falta el binding AI (Workers AI) en el Worker' };
  const lectura = lector === 'claude' ? await leerFotoConClaude(env, prompt, body.imagenBase64, body.mediaType)
    : lector === 'gemini' ? await leerFotoConGemini(env, prompt, body.imagenBase64, body.mediaType)
    : await leerFotoConWorkersAI(env, prompt, body.imagenBase64, body.mediaType);
  if (lectura.error) return { ok: false, error: lectura.error };

  const texto = extraerJSONdeTexto(lectura.texto);
  let extraido;
  try { extraido = JSON.parse(texto); }
  catch (e) { return { ok: false, error: 'No se pudo interpretar la respuesta', crudo: String(lectura.texto || '').slice(0, 500) }; }
  if (!extraido || typeof extraido !== 'object') return { ok: false, error: 'No se pudo interpretar la respuesta', crudo: String(lectura.texto || '').slice(0, 500) };
  extraido.venta_efectivo = aNumeroMonto(extraido.venta_efectivo);
  extraido.costos_efectivo = (Array.isArray(extraido.costos_efectivo) ? extraido.costos_efectivo : [])
    .filter(c => c && typeof c === 'object')
    .map(c => Object.assign({}, c, { detalle: String(c.detalle || ''), monto: aNumeroMonto(c.monto) }));

  // Verificación aritmética del cuaderno (no depende de la IA): venta en efectivo = Efectivo − Caja + gastos del día.
  const verificacion = verificarVentaEfectivo(extraido);

  const aprendidos = await cargarDiccionarioAprendido(env);
  const proveedoresReales = Object.values(await cargarMapaProveedoresReales(env));
  (extraido.costos_efectivo || []).forEach(cst => {
    const m = clasificarMovimientoEnMemoria(String(cst.detalle || ''), aprendidos, proveedoresReales, cfgLocal(env).diccionarioEstatico);
    if (m) { cst.categoria = m.categoria; cst.tipo = m.tipo; }
  });

  return { ok: true, extraido, verificacion, lector, modelo: lectura.modelo };
}

async function financieroGuardarCierre(env, body) {
  const d = body.datos || {};
  const fecha = d.fecha;
  if (!fecha) return { ok: false, error: 'Falta la fecha' };
  // El resto del sistema asume fecha ISO (payloadFinanciero filtra con WHERE fecha >= ? y
  // agrupa por mes con fecha.slice(0,7)) — una fecha en otro formato queda guardada pero
  // invisible en Registros y en los gráficos, sin ningún error. Mismo guard que ya usa
  // ingestarAbonosSCQ para no aceptar una fecha corrupta en silencio.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fecha))) return { ok: false, error: 'Fecha inválida (se esperaba AAAA-MM-DD): ' + fecha };
  const stmts = [];
  let filas = 0;
  const abonosDeudaSueldo = [];

  if (Number(d.venta_efectivo) > 0) {
    stmts.push(env.DB.prepare(
      `INSERT INTO registros (nombre, fecha, categoria, tipo, cuenta, monto, n_operacion, origen) VALUES (?,?,?,?,?,?,?,?)`
    ).bind('Venta efectivo', fecha, 'VENTAS EFECTIVO', 'INGRESO', 'EFECTIVO', Number(d.venta_efectivo), 'CAJA-' + fecha + '-' + Math.floor(Math.random() * 9999), 'CIERRE_CAJA'));
    filas++;
  }
  for (const cst of (d.costos_efectivo || [])) {
    if (Number(cst.monto) > 0) {
      const categoria = cst.categoria || 'COSTOS EFECTIVO';
      const tipo = cst.tipo || 'COSTOS';
      stmts.push(env.DB.prepare(
        `INSERT INTO registros (nombre, fecha, categoria, tipo, cuenta, monto, n_operacion, origen) VALUES (?,?,?,?,?,?,?,?)`
      ).bind(cst.detalle || 'Costo efectivo', fecha, categoria, tipo, 'EFECTIVO', Number(cst.monto), 'CAJA-' + fecha + '-' + Math.floor(Math.random() * 9999) + '-' + filas, 'CIERRE_CAJA'));
      filas++;
      if (cst.detalle) {
        stmts.push(env.DB.prepare(
          `INSERT INTO diccionario_aprendido (patron, tipo, categoria, nombre) VALUES (?,?,?,?)
           ON CONFLICT(patron) DO UPDATE SET tipo=excluded.tipo, categoria=excluded.categoria, nombre=excluded.nombre`
        ).bind(String(cst.detalle).toUpperCase(), tipo, categoria, cst.detalle));
      }
      // Un cierre de cuaderno con categoría "SUELDO DEUDA" es un abono a la deuda de sueldo de
      // Rossy, además de un gasto normal acá — se espeja también como `payments` en la base
      // aparte que calcula esa deuda (deuda-sueldo-rossy), bajo la categoría que ya agrupa este
      // mismo origen ("Categoria 'SUELDO DEUDA' de la app de gastos del dueño").
      if (cfgLocal(env).espejoDeudaRossy && String(categoria).toUpperCase() === 'SUELDO DEUDA') {
        abonosDeudaSueldo.push({ fecha, monto: Number(cst.monto), nota: cst.detalle || 'Rossy' });
      }
    }
  }
  if (stmts.length) await batchRun(env, stmts, 100);

  if (abonosDeudaSueldo.length && env.DB_DEUDA_ROSSY) {
    try {
      const stmtsDeuda = abonosDeudaSueldo.map(a => env.DB_DEUDA_ROSSY.prepare(
        `INSERT INTO payments (category_id, fecha, monto, nota) VALUES ('app_gastos_sep2026', ?, ?, ?)`
      ).bind(a.fecha, a.monto, a.nota));
      await env.DB_DEUDA_ROSSY.batch(stmtsDeuda);
    } catch (e) {
      // No se bloquea el cierre de caja si esto falla — solo se pierde el espejo en la otra
      // base, que se puede reingresar a mano después.
    }
  }
  await sincronizarAbonosDeudaRossy(env); // junta también lo que faltara de la cartola o de filas a mano
  return { ok: true, filas };
}

// --- Quiebre de stock valorizado: SKU en 0 con historial de venta previo ---
async function calcularQuiebreValorizado(env) {
  try {
    const rows = (await env.DB.prepare(
      `SELECT p.sku, p.nombre, p.categoria,
              COALESCE(v.venta_prom_dia, 0) AS venta_prom_dia
       FROM productos p
       LEFT JOIN (
         SELECT sku, AVG(venta) AS venta_prom_dia FROM (
           SELECT sku, venta FROM ventas_diarias
           UNION ALL
           SELECT sku, venta FROM ventas_diarias_historico WHERE fecha < date('now','-90 days')
         )
         WHERE venta > 0
         GROUP BY sku
       ) v ON v.sku = p.sku
       WHERE p.stock <= 0 AND p.track_stock = 1`
    ).all()).results;

    const conVenta = rows.filter(r => r.venta_prom_dia > 0);
    const impactoDiario = conVenta.reduce((s, r) => s + r.venta_prom_dia, 0);
    const top = conVenta
      .sort((a, b) => b.venta_prom_dia - a.venta_prom_dia)
      .slice(0, 15)
      .map(r => ({ sku: r.sku, nombre: r.nombre, categoria: r.categoria, ventaPromDia: r.venta_prom_dia }));

    return {
      totalSkuQuiebre: rows.length,
      skuConHistorialVenta: conVenta.length,
      impactoEstimadoDiario: impactoDiario,
      impactoEstimadoSemanal: impactoDiario * 7,
      top
    };
  } catch (e) {
    return { totalSkuQuiebre: 0, skuConHistorialVenta: 0, impactoEstimadoDiario: 0, impactoEstimadoSemanal: 0, top: [], error: e.message };
  }
}

// --- Categorías sin rotación: stock > 0 sin ninguna venta registrada desde julio ---
async function calcularCategoriasSinRotacion(env) {
  try {
    const rows = (await env.DB.prepare(
      `SELECT p.categoria, COUNT(*) AS n_productos, SUM(p.stock * p.costo) AS capital_inmovilizado
       FROM productos p
       LEFT JOIN (
         SELECT sku, SUM(venta) AS venta_total FROM (
           SELECT sku, venta FROM ventas_diarias
           UNION ALL
           SELECT sku, venta FROM ventas_diarias_historico WHERE fecha < date('now','-90 days')
         ) GROUP BY sku
       ) v ON v.sku = p.sku
       WHERE p.stock > 0 AND (v.venta_total IS NULL OR v.venta_total = 0)
       GROUP BY p.categoria
       ORDER BY capital_inmovilizado DESC`
    ).all()).results;

    const totalCapital = rows.reduce((s, r) => s + (r.capital_inmovilizado || 0), 0);
    return { categorias: rows, totalCapitalInmovilizado: totalCapital };
  } catch (e) {
    return { categorias: [], totalCapitalInmovilizado: 0, error: e.message };
  }
}

// --- Vencimientos próximos: valor en riesgo (preventivo) + vencidos sin merma registrada ---
async function calcularVencimientosProximos(env) {
  try {
    const rows = (await env.DB.prepare(
      `SELECT sku, producto, categoria, cantidad, fecha_vencimiento, estado, prioridad, accion, costo_usado, costo_origen
       FROM vencimientos`
    ).all()).results;

    const hoy = new Date();
    hoy.setHours(0, 0, 0, 0);

    const proximos = [];
    const vencidosSinMerma = [];

    for (const r of rows) {
      const m = String(r.fecha_vencimiento || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
      if (!m) continue;
      const fechaVenc = new Date(parseInt(m[3], 10), parseInt(m[2], 10) - 1, parseInt(m[1], 10));
      const diasRestantes = Math.round((fechaVenc - hoy) / 86400000);
      const valor = (Number(r.cantidad) || 0) * (Number(r.costo_usado) || 0);

      if (diasRestantes >= 0) {
        proximos.push({ sku: r.sku, producto: r.producto, categoria: r.categoria, prioridad: r.prioridad, diasRestantes, valor, accion: r.accion });
      } else if (String(r.prioridad || '').indexOf('⚫') !== -1 || String(r.accion || '').toUpperCase().indexOf('VENCIDO') !== -1) {
        vencidosSinMerma.push({ sku: r.sku, producto: r.producto, categoria: r.categoria, diasVencido: -diasRestantes, valor, costoOrigen: r.costo_origen });
      }
    }

    proximos.sort((a, b) => a.diasRestantes - b.diasRestantes);
    vencidosSinMerma.sort((a, b) => b.valor - a.valor);

    return {
      valorTotalProximos: proximos.reduce((s, r) => s + r.valor, 0),
      nProximos: proximos.length,
      top: proximos.slice(0, 15),
      valorTotalVencidoSinMerma: vencidosSinMerma.reduce((s, r) => s + r.valor, 0),
      nVencidoSinMerma: vencidosSinMerma.length,
      topVencidoSinMerma: vencidosSinMerma.slice(0, 10)
    };
  } catch (e) {
    return { valorTotalProximos: 0, nProximos: 0, top: [], valorTotalVencidoSinMerma: 0, nVencidoSinMerma: 0, topVencidoSinMerma: [], error: e.message };
  }
}

async function payloadFinanciero(env) {
  const FECHA_INICIO_FINANZAS = cfgLocal(env).fechaInicio;
  // Artículos "de caja" que existen en Loyverse solo para cuadrar caja (ej. "Abono Fiado": el
  // cliente paga una deuda ya vendida antes, y como Loyverse no tiene módulo de fiados, se
  // registra como una "venta" de este artículo ficticio por el monto abonado) — no son ventas
  // reales de mercadería y se excluyen de todo cálculo de venta/margen que cruce con `productos`.
  // Costo $0 en `productos` además inflaba el margen de su sector/proveedor a un falso 100%.
  const SKUS_NO_VENTA = cfgLocal(env).skusNoVenta;
  const FILTRO_SKU_NO_VENTA = SKUS_NO_VENTA.map(() => '?').join(',');

  // Los totales mensuales (por tipo, por día, por categoría de gasto/costo, desglose de
  // ingreso) se calculan con SUM()/GROUP BY en D1 en vez de sumarlos recorriendo cada fila acá.
  // El tiempo que la Worker espera la respuesta de D1 no cuenta como CPU time (solo cuenta el
  // cómputo que hace el propio JS) — por eso mover estas sumas a SQL reduce el uso real de CPU
  // de la Worker, que es justo lo que el plan gratis de Cloudflare limita a 10ms por petición.
  // Todo lo que no depende de lo demás se lanza AHORA, junto, en vez de pedirlo de a una
  // consulta a la vez más abajo (eran ~25 viajes seguidos a D1: unos 2-3 s solo de espera).
  const _lanzar = pr => { pr.catch(() => {}); return pr; };
  const pConteoTx = _lanzar(env.DB.prepare("SELECT ym, n_transacciones FROM control_tx").all());
  const pPorRevisar = _lanzar(env.DB.prepare(
    "SELECT id, fecha, n_operacion, descripcion, monto, motivo, archivo FROM por_revisar ORDER BY fecha"
  ).all());
  const pAprendidosGasto = _lanzar(env.DB.prepare("SELECT categoria FROM diccionario_aprendido WHERE tipo = 'GASTO OPE'").all());
  const pCfg = _lanzar(env.DB.prepare("SELECT clave, valor FROM configuracion").all());
  const pMapaProv = _lanzar(cargarMapaProveedoresReales(env));
  const pQuiebre = _lanzar(calcularQuiebreValorizado(env));
  const pSinRotacion = _lanzar(calcularCategoriasSinRotacion(env));

  // --- Mermas y consumo interno (tabla `mermas`, compartida con Pedidos Marín 376) ---
  let mermaPorYm = {}, mermaCategoriaYm = {}, consumoCategoriaYm = {}, consumoResponsableYm = {};
  let mermasFilas = [];
  const pMermas = (async () => {
  try {
    // `mermas` la llena Pedidos Marín 376 con fecha en DD/MM/AAAA (no ISO como `registros`),
    // y algunas filas viejas quedaron en formato "AAAA-MM-DD HH:MM:SS". Comparar/agrupar por
    // `fecha` tal cual (como se hacía antes) compara texto, no fechas: "03/09/2026" es MENOR
    // que "2026-09-01" en orden alfabético (empieza con '0'), así que absolutamente ninguna
    // fila en DD/MM/AAAA pasaba el filtro `fecha >= ?` — la tarjeta de mermas se veía vacía
    // aunque hubiera decenas de registros reales ese mes. Se normaliza primero a ISO real.
    const FECHA_ISO_MERMA = `CASE
        WHEN fecha GLOB '[0-3][0-9]/[0-1][0-9]/[12][0-9][0-9][0-9]' THEN substr(fecha,7,4)||'-'||substr(fecha,4,2)||'-'||substr(fecha,1,2)
        WHEN fecha GLOB '[12][0-9][0-9][0-9]-*' THEN substr(fecha,1,10)
        ELSE NULL
      END`;
    const mermaRows = (await env.DB.prepare(
      `WITH normalizado AS (
         SELECT ${FECHA_ISO_MERMA} AS fecha_iso, motivo, categoria, responsable, costo_total
         FROM mermas
       )
       SELECT substr(fecha_iso,1,7) AS ym, motivo, categoria, responsable, SUM(costo_total) AS total, COUNT(*) AS n
       FROM normalizado WHERE fecha_iso >= ? GROUP BY ym, motivo, categoria, responsable`
    ).bind(FECHA_INICIO_FINANZAS).all()).results;
    mermaRows.forEach(r => {
      if (!mermaPorYm[r.ym]) mermaPorYm[r.ym] = { real: 0, consumoInterno: 0, cambioProveedor: 0, nReal: 0 };
      const bucket = mermaPorYm[r.ym];
      const motivo = String(r.motivo || '').toLowerCase();
      const cat = r.categoria || 'SIN CATEGORÍA';
      const resp = r.responsable || 'Sin responsable';

      if (motivo === 'consumo_interno') {
        // Aparte de la merma real — es retiro para uso propio, no pérdida de gestión.
        bucket.consumoInterno += r.total || 0;
        if (!consumoCategoriaYm[r.ym]) consumoCategoriaYm[r.ym] = {};
        consumoCategoriaYm[r.ym][cat] = (consumoCategoriaYm[r.ym][cat] || 0) + (r.total || 0);
        if (!consumoResponsableYm[r.ym]) consumoResponsableYm[r.ym] = {};
        consumoResponsableYm[r.ym][resp] = (consumoResponsableYm[r.ym][resp] || 0) + (r.total || 0);
      } else if (motivo === 'cambio_proveedor') {
        bucket.cambioProveedor += r.total || 0;
      } else {
        bucket.real += r.total || 0; bucket.nReal += r.n || 0; // vencido, dañado, robo, liquidado
        if (!mermaCategoriaYm[r.ym]) mermaCategoriaYm[r.ym] = {};
        mermaCategoriaYm[r.ym][cat] = (mermaCategoriaYm[r.ym][cat] || 0) + (r.total || 0);
      }
    });

    // Detalle a nivel de transacción individual (misma tabla, sin agrupar) — para el desglose
    // expandible por categoría en el frontend (mismo patrón que `filas` para registros).
    const mermasDetalleRows = (await env.DB.prepare(
      `WITH normalizado AS (
         SELECT id, ${FECHA_ISO_MERMA} AS fecha_iso, sku, producto, categoria, cantidad, costo_total, motivo, responsable
         FROM mermas
       )
       SELECT id, fecha_iso, substr(fecha_iso,1,7) AS ym, sku, producto, categoria, cantidad, costo_total, motivo, responsable
       FROM normalizado WHERE fecha_iso >= ? ORDER BY fecha_iso DESC`
    ).bind(FECHA_INICIO_FINANZAS).all()).results;
    mermasFilas = mermasDetalleRows.map(r => ({
      rowIndex: r.id, fecha: r.fecha_iso, ym: r.ym, sku: r.sku, producto: r.producto,
      categoria: r.categoria || 'SIN CATEGORÍA', cantidad: r.cantidad, monto: r.costo_total,
      motivo: String(r.motivo || '').toLowerCase(), responsable: r.responsable || ''
    }));
  } catch (e) { /* tabla mermas aún no disponible */ }
  })();
  // --- Mix SKU/m² y venta por SKU (misma base D1 que Pedidos Marín 376) ---
  let skuActivos = 0, ventaTotalYm = {}, ventaPorCategoriaYm = {}, ventaPorProveedorYm = {}, ventaPorSectorYm = {}, margenPorSectorYm = {}, margenPorProveedorYm = {};
  const pVentas = (async () => {
  try {
    const skuRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM productos").first();
    skuActivos = (skuRow && skuRow.n) || 0;

    const ventaTotalRows = (await env.DB.prepare(
      `SELECT substr(fecha,1,7) AS ym, SUM(venta) AS venta FROM (
         SELECT fecha, sku, venta FROM ventas_diarias
         UNION ALL
         SELECT fecha, sku, venta FROM ventas_diarias_historico WHERE fecha < date('now','-90 days')
       ) WHERE fecha >= ? AND sku NOT IN (${FILTRO_SKU_NO_VENTA}) GROUP BY ym`
    ).bind(FECHA_INICIO_FINANZAS, ...SKUS_NO_VENTA).all()).results;
    ventaTotalRows.forEach(r => ventaTotalYm[r.ym] = r.venta);

    const ventaCatRows = (await env.DB.prepare(
      `SELECT substr(vdh.fecha,1,7) AS ym, p.categoria AS categoria, SUM(vdh.venta) AS venta
       FROM (
         SELECT fecha, sku, venta FROM ventas_diarias
         UNION ALL
         SELECT fecha, sku, venta FROM ventas_diarias_historico WHERE fecha < date('now','-90 days')
       ) vdh JOIN productos p ON p.sku = vdh.sku
       WHERE vdh.fecha >= ? AND vdh.sku NOT IN (${FILTRO_SKU_NO_VENTA}) GROUP BY ym, p.categoria`
    ).bind(FECHA_INICIO_FINANZAS, ...SKUS_NO_VENTA).all()).results;
    ventaCatRows.forEach(r => {
      if (!ventaPorCategoriaYm[r.ym]) ventaPorCategoriaYm[r.ym] = {};
      ventaPorCategoriaYm[r.ym][r.categoria] = r.venta;
    });

    // Venta por proveedor REAL (productos.proveedor_id → proveedores.nombre) — reemplaza el
    // cruce por coincidencia de texto que usábamos antes de que Pedidos Marín separara los campos.
    const ventaProvRows = (await env.DB.prepare(
      `SELECT substr(vdh.fecha,1,7) AS ym, pr.nombre AS proveedor, SUM(vdh.venta) AS venta
       FROM (
         SELECT fecha, sku, venta FROM ventas_diarias
         UNION ALL
         SELECT fecha, sku, venta FROM ventas_diarias_historico WHERE fecha < date('now','-90 days')
       ) vdh
       JOIN productos p ON p.sku = vdh.sku
       JOIN proveedores pr ON pr.id = p.proveedor_id
       WHERE vdh.fecha >= ? AND vdh.sku NOT IN (${FILTRO_SKU_NO_VENTA}) GROUP BY ym, pr.nombre`
    ).bind(FECHA_INICIO_FINANZAS, ...SKUS_NO_VENTA).all()).results;
    ventaProvRows.forEach(r => {
      if (!ventaPorProveedorYm[r.ym]) ventaPorProveedorYm[r.ym] = {};
      ventaPorProveedorYm[r.ym][r.proveedor] = r.venta;
    });

    // Venta por sector (productos.sector) — informativo, no hay cruce de compras por sector
    // porque las compras (cartola/SCQ) no quedan ligadas a un SKU específico.
    const ventaSectorRows = (await env.DB.prepare(
      `SELECT substr(vdh.fecha,1,7) AS ym, p.sector AS sector, SUM(vdh.venta) AS venta
       FROM (
         SELECT fecha, sku, venta FROM ventas_diarias
         UNION ALL
         SELECT fecha, sku, venta FROM ventas_diarias_historico WHERE fecha < date('now','-90 days')
       ) vdh JOIN productos p ON p.sku = vdh.sku
       WHERE vdh.fecha >= ? AND p.sector IS NOT NULL AND vdh.sku NOT IN (${FILTRO_SKU_NO_VENTA}) GROUP BY ym, p.sector`
    ).bind(FECHA_INICIO_FINANZAS, ...SKUS_NO_VENTA).all()).results;
    ventaSectorRows.forEach(r => {
      if (!ventaPorSectorYm[r.ym]) ventaPorSectorYm[r.ym] = {};
      ventaPorSectorYm[r.ym][r.sector] = r.venta;
    });

    // Margen real por sector (metodología Marcos Amorín: participación × margen por sector,
    // sumado da el margen global ponderado). Usa la utilidad real que ya calcula Loyverse
    // por cada venta (venta - costo del producto en ese momento) — no una aproximación por
    // compras del mes, sino el costo real de lo efectivamente vendido.
    const margenSectorRows = (await env.DB.prepare(
      `SELECT substr(vdh.fecha,1,7) AS ym, p.sector AS sector,
              SUM(vdh.venta) AS venta, SUM(vdh.utilidad) AS utilidad
       FROM (
         SELECT fecha, sku, venta, utilidad FROM ventas_diarias
         UNION ALL
         SELECT fecha, sku, venta, utilidad FROM ventas_diarias_historico WHERE fecha < date('now','-90 days')
       ) vdh JOIN productos p ON p.sku = vdh.sku
       WHERE vdh.fecha >= ? AND p.sector IS NOT NULL AND vdh.sku NOT IN (${FILTRO_SKU_NO_VENTA}) GROUP BY ym, p.sector`
    ).bind(FECHA_INICIO_FINANZAS, ...SKUS_NO_VENTA).all()).results;
    margenSectorRows.forEach(r => {
      if (!margenPorSectorYm[r.ym]) margenPorSectorYm[r.ym] = {};
      margenPorSectorYm[r.ym][r.sector] = { venta: r.venta, utilidad: r.utilidad };
    });

    // Margen real por proveedor (misma metodología Amorín que por sector, arriba): usa la
    // utilidad real de Loyverse, no lo pagado en el mes — a diferencia de "Rotación por
    // proveedor" (cash de la cartola), esto es inmune a compras grandes puntuales o meses sin
    // cartola cargada para ese proveedor.
    const margenProveedorRows = (await env.DB.prepare(
      `SELECT substr(vdh.fecha,1,7) AS ym, pr.nombre AS proveedor,
              SUM(vdh.venta) AS venta, SUM(vdh.utilidad) AS utilidad
       FROM (
         SELECT fecha, sku, venta, utilidad FROM ventas_diarias
         UNION ALL
         SELECT fecha, sku, venta, utilidad FROM ventas_diarias_historico WHERE fecha < date('now','-90 days')
       ) vdh
       JOIN productos p ON p.sku = vdh.sku
       JOIN proveedores pr ON pr.id = p.proveedor_id
       WHERE vdh.fecha >= ? AND vdh.sku NOT IN (${FILTRO_SKU_NO_VENTA}) GROUP BY ym, pr.nombre`
    ).bind(FECHA_INICIO_FINANZAS, ...SKUS_NO_VENTA).all()).results;
    margenProveedorRows.forEach(r => {
      if (!margenPorProveedorYm[r.ym]) margenPorProveedorYm[r.ym] = {};
      margenPorProveedorYm[r.ym][r.proveedor] = { venta: r.venta, utilidad: r.utilidad };
    });
  } catch (e) { /* si productos/ventas_diarias_historico aún no existen, seguimos sin esto */ }
  })();

  // --- Fiados: venta a crédito (método de pago "otros" en Loyverse) y sus abonos ---
  // Las llena Pedidos Marín 376 (marin376-api), que ya tiene el módulo completo: `fiados` es
  // cada venta fiada (con SKUs reales, ya contada en ventas_diarias/"Ventas registradas" de
  // arriba — no es venta aparte, solo no se cobró); `pagos_fiado` es cada abono/cobro real,
  // con método de pago y cliente. El SKU_ABONO_FIADO ("Abono Fiado" en ventas_diarias, ya
  // excluido arriba) es solo el mecanismo con que ese sistema cuadra la caja en Loyverse — esta
  // tabla es la fuente estructurada real para el monto de abonos, más precisa que inferirlo del
  // SKU ficticio.
  let fiadoGeneradoYm = {}, abonosFiadoYm = {};
  const pFiados = (async () => {
  try {
    const fiadoGeneradoRows = (await env.DB.prepare(
      `SELECT substr(fecha_hora,1,7) AS ym, SUM(monto_total) AS total
       FROM fiados WHERE fecha_hora >= ? GROUP BY ym`
    ).bind(FECHA_INICIO_FINANZAS).all()).results;
    fiadoGeneradoRows.forEach(r => fiadoGeneradoYm[r.ym] = r.total || 0);

    const abonosFiadoRows = (await env.DB.prepare(
      `SELECT substr(fecha_hora,1,7) AS ym, SUM(monto) AS total
       FROM pagos_fiado WHERE fecha_hora >= ? GROUP BY ym`
    ).bind(FECHA_INICIO_FINANZAS).all()).results;
    abonosFiadoRows.forEach(r => abonosFiadoYm[r.ym] = r.total || 0);
  } catch (e) { /* tablas de fiados aún no disponibles */ }
  })();


  const [
    filasDB,
    tiposRows,
    diasRows,
    proveedoresRows,
    gastoCatsRows,
    ingresoRows,
    retiroSubtipoRows
  ] = await Promise.all([
    // Las ventas con tarjeta de Compraquí (origen SCQ) son 1 fila de venta + 1 de comisión POR
    // TRANSACCIÓN (~4.500 al mes, ~9.000 filas por mes). Mandarlas una a una hacía que el panel
    // bajara 3,7 MB y tardara varios segundos en "Conectando…". Para la tabla se mandan sumadas
    // por día (los totales ya salen de los SUM() de abajo, que no cambian). El id va NEGATIVO
    // para que editar o borrar una fila sumada no toque ninguna transacción real.
    env.DB.prepare(
      `SELECT id, nombre, fecha, categoria, tipo, cuenta, monto, n_operacion, subtipo_original
         FROM registros WHERE fecha >= ?1 AND (origen IS NULL OR origen <> 'SCQ')
       UNION ALL
       SELECT -MIN(id) AS id, nombre, fecha, categoria, tipo, cuenta, SUM(monto) AS monto,
              'SCQ-DIA-' || fecha AS n_operacion, '' AS subtipo_original
         FROM registros WHERE fecha >= ?1 AND origen = 'SCQ'
         GROUP BY fecha, nombre, categoria, tipo, cuenta
       ORDER BY fecha`
    ).bind(FECHA_INICIO_FINANZAS).all().then(r => r.results),
    env.DB.prepare(
      `SELECT substr(fecha,1,7) AS ym, tipo, SUM(monto) AS total
       FROM registros WHERE fecha >= ? GROUP BY ym, tipo`
    ).bind(FECHA_INICIO_FINANZAS).all().then(r => r.results),
    env.DB.prepare(
      `SELECT substr(fecha,1,7) AS ym, substr(fecha,9,2) AS dia,
              SUM(CASE WHEN tipo='INGRESO' THEN monto ELSE 0 END) AS ingreso,
              SUM(CASE WHEN tipo='INGRESO' THEN 0 ELSE monto END) AS egreso,
              SUM(CASE WHEN tipo='INGRESO' THEN 1 ELSE 0 END) AS n_ingresos
       FROM registros WHERE fecha >= ? GROUP BY ym, dia`
    ).bind(FECHA_INICIO_FINANZAS).all().then(r => r.results),
    env.DB.prepare(
      `SELECT substr(fecha,1,7) AS ym, TRIM(categoria) AS categoria, SUM(monto) AS total
       FROM registros WHERE fecha >= ? AND tipo='COSTOS' GROUP BY ym, categoria`
    ).bind(FECHA_INICIO_FINANZAS).all().then(r => r.results),
    env.DB.prepare(
      `SELECT substr(fecha,1,7) AS ym, TRIM(categoria) AS categoria, SUM(monto) AS total
       FROM registros WHERE fecha >= ? AND tipo='GASTO OPE' GROUP BY ym, categoria`
    ).bind(FECHA_INICIO_FINANZAS).all().then(r => r.results),
    env.DB.prepare(
      `SELECT substr(fecha,1,7) AS ym,
              SUM(CASE WHEN UPPER(categoria) LIKE '%TARJETA%' THEN monto ELSE 0 END) AS pos,
              SUM(CASE WHEN UPPER(categoria) NOT LIKE '%TARJETA%' AND UPPER(categoria) LIKE '%TRANSFERENCIA%' THEN monto ELSE 0 END) AS transferencia,
              SUM(CASE WHEN UPPER(categoria) NOT LIKE '%TARJETA%' AND UPPER(categoria) NOT LIKE '%TRANSFERENCIA%' AND cuenta='EFECTIVO' THEN monto ELSE 0 END) AS efectivo,
              SUM(CASE WHEN UPPER(categoria) NOT LIKE '%TARJETA%' AND UPPER(categoria) NOT LIKE '%TRANSFERENCIA%' AND cuenta<>'EFECTIVO' THEN monto ELSE 0 END) AS otro,
              SUM(CASE WHEN cuenta<>'EFECTIVO' THEN monto ELSE 0 END) AS banco
       FROM registros WHERE fecha >= ? AND tipo='INGRESO' GROUP BY ym`
    ).bind(FECHA_INICIO_FINANZAS).all().then(r => r.results),
    env.DB.prepare(
      `SELECT substr(fecha,1,7) AS ym, COALESCE(NULLIF(TRIM(subtipo_original),''),'OTRO') AS subtipo, SUM(monto) AS total
       FROM registros WHERE fecha >= ? AND tipo='RETIRO_UTILIDAD' GROUP BY ym, subtipo`
    ).bind(FECHA_INICIO_FINANZAS).all().then(r => r.results),
  ]);

  const meses = {};
  const filasTabla = [];
  const retiroPorSubtipoYm = {};
  const mapaProveedoresReales = await pMapaProv;

  const ensureYm = (ym) => {
    if (!meses[ym]) {
      meses[ym] = { tipos: {}, dias: {}, proveedores: {}, comprasPorProveedor: {}, gastoCats: {}, nIngresos: 0, ingresoPOS: 0, ingresoTransferencia: 0, ingresoEfectivo: 0, ingresoOtro: 0, ingresoBanco: 0 };
    }
    return meses[ym];
  };

  // Único recorrido en JS que queda: arma la tabla cruda para la UI (no hay forma de evitarlo,
  // cada fila se muestra/edita individualmente) y calcula comprasPorProveedor, que necesita el
  // mapa de normalización de nombres (mapaProveedoresReales) y por eso no es un SUM() directo.
  //
  // La CATEGORÍA es la que de verdad guarda el proveedor real cuando se clasifica una compra
  // (así se armó todo este panel: "DON ANDRÉS Y AMASADO", "SAN JORGE", "NESTLE", etc. son
  // categorías, no el texto libre de `nombre` — que puede ser "Amasado", "Pan Marraqueta" o la
  // descripción cruda del banco, distinta en cada fila del mismo proveedor). Antes se intentaba
  // matchear por `nombre`, que casi nunca calzaba con un proveedor real de Pedidos Marín — la
  // compra quedaba archivada bajo esa descripción suelta y "Rotación por proveedor" nunca la
  // encontraba (mostraba compra $0 aunque había registros). Ahora se intenta por categoría
  // primero (usando el nombre canónico si hay un proveedor real que normaliza igual), y solo si
  // la categoría no calza con nada se usa `nombre` como último recurso.
  for (const fila of filasDB) {
    const monto = Number(fila.monto) || 0;
    const tipo = String(fila.tipo || '').trim().toUpperCase();
    const cat = String(fila.categoria || '').trim();
    const cuenta = String(fila.cuenta || '').trim().toUpperCase();
    const nombre = String(fila.nombre || '').trim();
    const nop = String(fila.n_operacion || '').trim();
    const fecha = fila.fecha;
    const ym = fecha.slice(0, 7);
    const subtipo = String(fila.subtipo_original || '').trim();

    filasTabla.push({ rowIndex: fila.id, nombre, fecha, categoria: cat, tipo, cuenta, monto, nop, ym, subtipo });

    if (tipo === 'COSTOS') {
      const nombreProveedorReal = mapaProveedoresReales[normNombreProveedor(cat)] || cat || nombre;
      const M = ensureYm(ym);
      M.comprasPorProveedor[nombreProveedorReal] = (M.comprasPorProveedor[nombreProveedorReal] || 0) + monto;
    }
  }

  tiposRows.forEach(r => { ensureYm(r.ym).tipos[r.tipo] = Number(r.total) || 0; });
  diasRows.forEach(r => {
    const M = ensureYm(r.ym);
    M.dias[r.dia] = { ingreso: Number(r.ingreso) || 0, egreso: Number(r.egreso) || 0 };
    M.nIngresos += Number(r.n_ingresos) || 0;
  });
  proveedoresRows.forEach(r => { ensureYm(r.ym).proveedores[r.categoria] = Number(r.total) || 0; });
  gastoCatsRows.forEach(r => { ensureYm(r.ym).gastoCats[r.categoria] = Number(r.total) || 0; });
  ingresoRows.forEach(r => {
    const M = ensureYm(r.ym);
    M.ingresoPOS = Number(r.pos) || 0;
    M.ingresoTransferencia = Number(r.transferencia) || 0;
    M.ingresoEfectivo = Number(r.efectivo) || 0;
    M.ingresoOtro = Number(r.otro) || 0;
    M.ingresoBanco = Number(r.banco) || 0;
  });
  retiroSubtipoRows.forEach(r => {
    if (!retiroPorSubtipoYm[r.ym]) retiroPorSubtipoYm[r.ym] = {};
    retiroPorSubtipoYm[r.ym][r.subtipo] = Number(r.total) || 0;
  });

  // --- Sueldo atrasado de Rossy (solo Marín) ---
  // Los abonos del cuaderno (categoría SUELDO DEUDA) se guardan con tipo PAGO DEUDA: son plata que
  // sale de la caja para saldar sueldo de meses anteriores, NO costo de este mes — no restan de la
  // utilidad ni del gasto operacional (egresos no incluye PAGO DEUDA), pero sí cuentan en el flujo
  // diario y en la caja. Excepción: si ese mes el banco no cubrió todo el sueldo (ej. pagó una sola
  // quincena y la otra salió en efectivo del cuaderno), la parte que falta para completar el sueldo
  // mínimo vigente SÍ es costo del mes: se pasa de PAGO DEUDA a GASTO OPE / SUELDO. Así no hay que
  // decidir pago por pago: se anota todo igual y la app separa sola.
  if (cfgLocal(env).espejoDeudaRossy) {
    try {
      const tramos = env.DB_DEUDA_ROSSY
        ? (await env.DB_DEUDA_ROSSY.prepare("SELECT from_date, to_date, monto FROM salary_tramos").all()).results : [];
      const sueldoMinimo = ym => {
        const t = tramos.find(x => x.from_date <= ym + '-01' && ym + '-01' <= x.to_date);
        return t ? Number(t.monto) : 0;
      };
      const [sueldoRossyRows, deudaRows] = await Promise.all([
        env.DB.prepare(
          `SELECT substr(fecha,1,7) AS ym, SUM(monto) AS total FROM registros
           WHERE fecha >= ? AND tipo='GASTO OPE' AND UPPER(TRIM(categoria))='SUELDO' AND UPPER(nombre) LIKE '%ROSSY%' GROUP BY ym`
        ).bind(FECHA_INICIO_FINANZAS).all().then(r => r.results),
        env.DB.prepare(
          `SELECT substr(fecha,1,7) AS ym, SUM(monto) AS total FROM registros
           WHERE fecha >= ? AND tipo='PAGO DEUDA' AND UPPER(TRIM(categoria))='SUELDO DEUDA' GROUP BY ym`
        ).bind(FECHA_INICIO_FINANZAS).all().then(r => r.results),
      ]);
      const sueldoRossy = {}; sueldoRossyRows.forEach(r => { sueldoRossy[r.ym] = Number(r.total) || 0; });
      deudaRows.forEach(r => {
        const abonos = Number(r.total) || 0, minimo = sueldoMinimo(r.ym);
        const completado = Math.min(abonos, Math.max(0, minimo - (sueldoRossy[r.ym] || 0)));
        if (completado <= 0) return;
        const M = ensureYm(r.ym);
        M.tipos['GASTO OPE'] = (M.tipos['GASTO OPE'] || 0) + completado;
        M.tipos['PAGO DEUDA'] = (M.tipos['PAGO DEUDA'] || 0) - completado;
        M.gastoCats['SUELDO'] = (M.gastoCats['SUELDO'] || 0) + completado;
        M.sueldoCompletadoDeuda = completado;
      });
    } catch (e) { /* sin la base de la deuda no se completa nada: queda todo como PAGO DEUDA */ }
  }

  const conteoTxRows = (await pConteoTx).results;
  const conteoTx = {};
  conteoTxRows.forEach(r => conteoTx[r.ym] = r.n_transacciones);

  const porRevisarRows = (await pPorRevisar).results;
  const porRevisar = porRevisarRows.map(r => ({
    fila: r.id, fecha: r.fecha || '', nop: r.n_operacion || '', descripcion: r.descripcion || '',
    monto: Number(r.monto) || 0, motivo: r.motivo || '', archivo: r.archivo || ''
  }));

  // Proveedores reales de Pedidos Marín (mapaProveedoresReales ya se cargó arriba, para el
  // cruce de compras por proveedor) — para clasificar compras (COSTOS) por el proveedor real
  // en vez de por el patrón de texto libre del diccionario de la cartola.
  const proveedoresReales = Array.from(new Set(Object.values(mapaProveedoresReales)));

  // Categorías de gasto operacional realmente creadas: aparecen en algún registro guardado, o
  // fueron aprendidas al clasificar un movimiento como GASTO OPE. Se excluyen a propósito las
  // categorías de COSTOS del diccionario estático (esas ya no se sugieren como categoría: para
  // compras se sugiere el proveedor real, arriba).
  const setCatsGastoOpe = new Set();
  filasTabla.forEach(f => { if (f.tipo === 'GASTO OPE' && f.categoria) setCatsGastoOpe.add(String(f.categoria).toUpperCase().trim()); });
  try {
    const aprendidosGasto = await pAprendidosGasto;
    aprendidosGasto.results.forEach(r => { if (r.categoria) setCatsGastoOpe.add(String(r.categoria).toUpperCase().trim()); });
  } catch (e) { /* tabla vacía, seguimos */ }

  const categorias = Array.from(new Set([...proveedoresReales, ...setCatsGastoOpe])).sort();

  // --- Configuración (m², % distribución de utilidad) ---
  const cfgRows = (await pCfg).results;
  const config = {};
  cfgRows.forEach(r => config[r.clave] = r.valor);
  const areaVentasM2 = Number(config.area_ventas_m2) || 0;

  await Promise.all([pMermas, pVentas, pFiados]);
  const pctRetiroSocios = Number(config.pct_retiro_socios) || 0;
  const pctInversion = Number(config.pct_inversion) || 0;
  const pctReserva = Number(config.pct_reserva) || 0;

  const quiebreValorizado = await pQuiebre;
  const categoriasSinRotacion = await pSinRotacion;
  const vencimientosProximos = await calcularVencimientosProximos(env);

  const salida = {
    generado: new Date().toISOString(), meses: [], filas: filasTabla, mermasFilas, porRevisar, categorias,
    skuActivos, areaVentasM2, mixSkuM2: areaVentasM2 ? skuActivos / areaVentasM2 : 0,
    pctRetiroSocios, pctInversion, pctReserva,
    quiebreValorizado, categoriasSinRotacion, vencimientosProximos
  };

  Object.keys(meses).sort().forEach(ym => {
    const M = meses[ym];
    const ing = M.tipos['INGRESO'] || 0, cos = M.tipos['COSTOS'] || 0, gop = M.tipos['GASTO OPE'] || 0;
    const mer = M.tipos['MERMA'] || 0, pla = M.tipos['PLASTICOS'] || 0;
    // IMPUESTOS (ej. IVA) e INVERSION (ej. compra de activos/equipos) se separaron de GASTO OPE
    // porque la metodología Amorín los trata como categorías aparte del 15% de gasto
    // operacional (Impuestos ≤6%, Inversión ~1,5%) — mezclados ahí inflaban artificialmente el
    // % de "Gasto ope." de la tarjeta de benchmark. Pero siguen siendo plata real que salió del
    // negocio, así que SÍ deben restar de la utilidad/rentabilidad igual que antes.
    const imp = M.tipos['IMPUESTOS'] || 0, inv = M.tipos['INVERSION'] || 0;
    // RETIRO_UTILIDAD (antes INSUMOS/ISABEL/PERSONAL) NO entra en egresos —
    // es retiro de utilidad, no gasto operativo. El detalle de quién retira
    // queda en subtipo_original (columna nueva tras la migración de TIPO).
    const egresos = cos + gop + mer + pla + imp + inv, util = ing - egresos;
    const margenBruto = ing ? (ing - cos) / ing * 100 : 0, rent = ing ? util / ing * 100 : 0;
    const efectivo = M.ingresoEfectivo || 0, incompleto = efectivo === 0;
    const mc = ing ? (ing - cos) / ing : 0;
    const puntoEq = mc > 0 ? gop / mc : 0;
    const comisionPOS = M.gastoCats['COMISION POS'] || 0;
    const retiroUtilidadMes = M.tipos['RETIRO_UTILIDAD'] || 0;
    // Distribución de utilidad (metodología Amorín): los 3 porcentajes son sobre el INGRESO
    // del mes (igual que el resto de la tabla de indicadores: compras, RRHH, marketing, etc.,
    // todos % de venta) — es cuánto RECOMIENDA destinar a cada cosa, no una forma de repartir
    // lo que ya se retiró. Antes esto se calculaba sobre retiroUtilidadMes (lo ya retirado),
    // que es una base completamente distinta y no tiene relación con la recomendación real.
    const distRetiroSocios = Math.round(ing * pctRetiroSocios / 100);
    const distInversion = Math.round(ing * pctInversion / 100);
    const distReserva = Math.round(ing * pctReserva / 100);
    const ventaLoyverseMes = ventaTotalYm[ym] || 0;
    const rotacionCategoria = {};
    const catsCompra = Object.keys(M.proveedores || {});
    const catsVenta = Object.keys(ventaPorCategoriaYm[ym] || {});
    Array.from(new Set([...catsCompra, ...catsVenta])).forEach(cat => {
      const compra = (M.proveedores && M.proveedores[cat]) || 0;
      const venta = (ventaPorCategoriaYm[ym] && ventaPorCategoriaYm[ym][cat]) || 0;
      rotacionCategoria[cat] = { compra, venta, margen: venta - compra };
    });

    // Rotación por PROVEEDOR real (productos.proveedor_id) — reemplaza el cruce por texto de
    // categoría, ahora que Pedidos Marín separó Proveedor y Sector como campos propios.
    const rotacionProveedor = {};
    const provsCompra = Object.keys(M.comprasPorProveedor || {});
    const provsVenta = Object.keys(ventaPorProveedorYm[ym] || {});
    Array.from(new Set([...provsCompra, ...provsVenta])).forEach(prov => {
      const compra = (M.comprasPorProveedor && M.comprasPorProveedor[prov]) || 0;
      const venta = (ventaPorProveedorYm[ym] && ventaPorProveedorYm[ym][prov]) || 0;
      rotacionProveedor[prov] = { compra, venta, margen: venta - compra };
    });

    // Margen global promedio (metodología Amorín): participación × margen por sector,
    // que matemáticamente equivale a Σutilidad ÷ Σventa de todos los sectores.
    const datosMargenSector = margenPorSectorYm[ym] || {};
    const ventaTotalConSector = Object.values(datosMargenSector).reduce((s, v) => s + v.venta, 0);
    const utilidadTotalConSector = Object.values(datosMargenSector).reduce((s, v) => s + v.utilidad, 0);
    const margenGlobalPct = ventaTotalConSector ? (utilidadTotalConSector / ventaTotalConSector * 100) : 0;
    const margenPorSector = {};
    Object.entries(datosMargenSector).forEach(([sector, v]) => {
      margenPorSector[sector] = {
        venta: v.venta,
        utilidad: v.utilidad,
        margenPct: v.venta ? (v.utilidad / v.venta * 100) : 0,
        participacionPct: ventaTotalConSector ? (v.venta / ventaTotalConSector * 100) : 0
      };
    });

    // Margen global por proveedor (misma metodología Amorín, cortada por proveedor en vez de
    // por sector) — su total puede diferir levemente del de arriba si hay productos con sector
    // asignado pero sin proveedor_id, o viceversa.
    const datosMargenProveedor = margenPorProveedorYm[ym] || {};
    const ventaTotalConProveedor = Object.values(datosMargenProveedor).reduce((s, v) => s + v.venta, 0);
    const utilidadTotalConProveedor = Object.values(datosMargenProveedor).reduce((s, v) => s + v.utilidad, 0);
    const margenGlobalProveedorPct = ventaTotalConProveedor ? (utilidadTotalConProveedor / ventaTotalConProveedor * 100) : 0;
    const margenPorProveedor = {};
    Object.entries(datosMargenProveedor).forEach(([prov, v]) => {
      margenPorProveedor[prov] = {
        venta: v.venta,
        utilidad: v.utilidad,
        margenPct: v.venta ? (v.utilidad / v.venta * 100) : 0,
        participacionPct: ventaTotalConProveedor ? (v.venta / ventaTotalConProveedor * 100) : 0
      };
    });

    salida.meses.push({
      ym, ingreso: ing, costos: cos, gastoOpe: gop, merma: mer, plasticos: pla,
      impuestos: imp, inversion: inv,
      pagoDeuda: M.tipos['PAGO DEUDA'] || 0, sueldoCompletadoDeuda: M.sueldoCompletadoDeuda || 0,
      retiroUtilidad: retiroUtilidadMes, retiroPorSubtipo: retiroPorSubtipoYm[ym] || {},
      ventaPorSector: ventaPorSectorYm[ym] || {}, rotacionProveedor,
      margenGlobal: { pct: margenGlobalPct, ventaTotal: ventaTotalConSector, utilidadTotal: utilidadTotalConSector, porSector: margenPorSector },
      margenGlobalProveedor: { pct: margenGlobalProveedorPct, ventaTotal: ventaTotalConProveedor, utilidadTotal: utilidadTotalConProveedor, porProveedor: margenPorProveedor },
      mermaDetalle: {
        real: (mermaPorYm[ym] && mermaPorYm[ym].real) || 0,
        nReal: (mermaPorYm[ym] && mermaPorYm[ym].nReal) || 0,
        consumoInterno: (mermaPorYm[ym] && mermaPorYm[ym].consumoInterno) || 0,
        consumoPorCategoria: consumoCategoriaYm[ym] || {},
        consumoPorResponsable: consumoResponsableYm[ym] || {},
        cambioProveedor: (mermaPorYm[ym] && mermaPorYm[ym].cambioProveedor) || 0,
        porCategoria: mermaCategoriaYm[ym] || {},
        tasaPerdida: ing ? (((mermaPorYm[ym] && mermaPorYm[ym].real) || 0) / ing * 100) : 0
      },
      distribucionUtilidad: {
        total: distRetiroSocios + distInversion + distReserva,
        retiroSocios: distRetiroSocios,
        inversion: distInversion,
        reserva: distReserva
      },
      ventaLoyverseMes, ventaPorSku: skuActivos ? ventaLoyverseMes / skuActivos : 0,
      // Ingreso efectivo = lo que de verdad entró: la venta ya excluye "Abono Fiado" (mecanismo
      // de caja, no mercadería) pero SÍ incluye las ventas a crédito (fiadoGenerado) porque esas
      // pasan por Loyverse con SKUs reales — hay que restarlas (no se cobraron) y sumar lo que
      // sí se cobró de fiados anteriores (abonosFiado) para no perderlo ni contarlo dos veces.
      fiadoGenerado: fiadoGeneradoYm[ym] || 0,
      abonosFiado: abonosFiadoYm[ym] || 0,
      ingresoEfectivoMes: ventaLoyverseMes - (fiadoGeneradoYm[ym] || 0) + (abonosFiadoYm[ym] || 0),
      rotacionCategoria,
      margenBruto, utilidad: util, rentabilidad: rent,
      efectivo, banco: M.ingresoBanco || 0, incompleto,
      pctPlasticos: ing ? pla / ing * 100 : 0, puntoEquilibrio: puntoEq,
      ticketPromedio: (conteoTx[ym] > 0) ? (M.ingresoPOS || 0) / conteoTx[ym] : (M.nIngresos ? ing / M.nIngresos : 0),
      comisionPOSmensual: Math.round(comisionPOS),
      abonadoPOS: Math.round((M.ingresoPOS || 0) - comisionPOS),
      nTransaccionesPOS: conteoTx[ym] || 0,
      ingresoPOS: M.ingresoPOS, ingresoTransferencia: M.ingresoTransferencia,
      ingresoEfectivo: M.ingresoEfectivo, ingresoOtro: M.ingresoOtro,
      dias: M.dias, proveedores: M.proveedores, gastoCats: M.gastoCats
    });
  });

  return salida;
}



// El token vive en la tabla `configuracion` de D1, NO en el código fuente (este repo es
// público) ni en el frontend salvo como valor que el navegador debe enviar de vuelta —
// eso solo frena bots/escaneos automáticos contra la URL del Worker, no a alguien que lea
// el código fuente público del dashboard: ese vector requiere hacer los repos privados o
// poner el Worker detrás de un login real (Cloudflare Access), no un token compartido.
// Fail-closed a propósito: si la fila no existe (D1 recién creada, o se borró por error),
// se deniega todo en vez de dejar el panel abierto en silencio como estaba antes.
async function validarToken(env, tokenRecibido) {
  const row = await env.DB.prepare("SELECT valor FROM configuracion WHERE clave = 'token_dashboard'").first();
  const tokenValido = row && row.valor;
  return !!tokenValido && tokenRecibido === tokenValido;
}

const _servidor = {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });

    const url = new URL(request.url);
    const action = url.searchParams.get("action") || "";

    try {
      const bodyPeek = request.method === "GET" ? null : await request.clone().json().catch(() => ({}));
      const tokenRecibido = request.method === "GET" ? url.searchParams.get("token") : bodyPeek.token;
      // La clave es una sola para todos los locales: se valida contra la base de Marín.
      if (!(await validarToken(env, tokenRecibido))) {
        return json({ ok: false, error: "No autorizado" }, 401);
      }

      const local = (request.method === "GET" ? url.searchParams.get("local") : bodyPeek.local) || "marin";
      if (!LOCALES[local]) return json({ ok: false, error: "Local desconocido: " + local }, 400);
      const dbLocal = env[LOCALES[local].binding];
      if (!dbLocal) return json({ ok: false, error: "Falta el binding " + LOCALES[local].binding + " en el Worker" }, 500);
      // De acá en adelante todo usa la base del local elegido.
      // Object.create hereda el resto de bindings/secretos sin depender de que sean enumerables.
      // Cada escritura que D1 acepta se repite en Supabase en segundo plano (mismo espejo que las apps de Pedidos),
      // en la base del local. Sin los secretos SUPABASE_URL/SUPABASE_SERVICE_KEY queda la D1 tal cual.
      const dbConEspejo = conEspejo({ DB: dbLocal, SUPABASE_URL: env.SUPABASE_URL, SUPABASE_SERVICE_KEY: env.SUPABASE_SERVICE_KEY, ESPEJO_SUPABASE: env.ESPEJO_SUPABASE },
        ctx, { rpc: LOCALES[local].rpcEspejo }).DB;
      // La base de Deuda Rossy (abonos de sueldo que anota el cierre de caja) también se copia, a su esquema deuda_rossy.
      const dbRossyConEspejo = env.DB_DEUDA_ROSSY && conEspejo({ DB: env.DB_DEUDA_ROSSY, SUPABASE_URL: env.SUPABASE_URL, SUPABASE_SERVICE_KEY: env.SUPABASE_SERVICE_KEY, ESPEJO_SUPABASE: env.ESPEJO_SUPABASE },
        ctx, { rpc: "ejecutar_sql_espejo_rossy", tablasConId: new Set(["payments"]) }).DB;
      env = Object.create(env, { DB: { value: dbConEspejo }, LOCAL: { value: local }, ...(dbRossyConEspejo ? { DB_DEUDA_ROSSY: { value: dbRossyConEspejo } } : {}) });

      // ---------- GET: lectura del dashboard ----------
      if (request.method === "GET") {
        if (action === "uso_diario") return json(await resumenUso(dbLocal)); // D1 cruda del local, sin espejo
        if (action === "financiero" || action === "") {
          return json(await payloadFinanciero(env));
        }
        if (action === "cxp") return json(await payloadCuentasPagar(env));
        if (action === "fechas_invalidas") {
          // Filas que payloadFinanciero excluye en silencio (WHERE fecha >= ?) porque su
          // `fecha` no está en formato ISO — sin esto, quedaban invisibles tanto en Registros
          // como en todos los totales, sin ningún aviso.
          const filas = (await env.DB.prepare(
            "SELECT id, nombre, fecha, categoria, tipo, monto, n_operacion, origen FROM registros WHERE fecha NOT GLOB '20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]' ORDER BY fecha"
          ).all()).results;
          return json({ ok: true, filas });
        }
        if (action === "migrar_fechas_cierre") {
          // Convierte a ISO cualquier fecha reconocible en cualquier registro (antes solo
          // miraba origen='CIERRE_CAJA', pero el mismo problema de formato puede darse en
          // cualquier origen). Reconoce año de 2 o 4 dígitos ("03/09/26" y "03/09/2026") —
          // antes solo aceptaba 4 dígitos y dejaba pasar el resto como "irreconocible" aunque
          // fuera perfectamente interpretable. Las que ya están en ISO no se tocan, y un
          // formato que no calce con ninguno de los dos patrones se deja para revisión manual,
          // no se adivina.
          const filas = (await env.DB.prepare("SELECT id, fecha FROM registros").all()).results;
          const corregidas = [];
          for (const f of filas) {
            if (/^\d{4}-\d{2}-\d{2}$/.test(String(f.fecha))) continue;
            const iso = normalizarFechaISO(f.fecha);
            if (iso === null) continue; // formato irreconocible — se deja para revisión manual, no se adivina
            await env.DB.prepare("UPDATE registros SET fecha = ? WHERE id = ?").bind(iso, f.id).run();
            corregidas.push({ id: f.id, de: f.fecha, a: iso });
          }
          return json({ ok: true, totalRevisadas: filas.length, corregidas });
        }
        return json({ ok: false, error: "Acción GET no reconocida: " + action }, 400);
      }

      // ---------- POST: escritura ----------
      if (request.method === "POST") {
        const body = await request.json();
        let result;
        switch (body.action) {
          case "financiero_leer_cierre":
            result = await financieroLeerCierre(env, body);
            break;
          case "financiero_guardar_cierre":
            result = await financieroGuardarCierre(env, body);
            break;
          case "financiero_editar_fila":
            result = await financieroEditarFila(env, body);
            break;
          case "financiero_eliminar_fila":
            result = await financieroEliminarFila(env, body);
            break;
          case "financiero_agregar_fila":
            result = await financieroAgregarFila(env, body);
            break;
          case "financiero_crear_proveedor":
            result = await financieroCrearProveedor(env, body);
            break;
          case "financiero_quitar_revisar":
            result = await financieroQuitarRevisar(env, body);
            break;
          case "cxp_guardar":
            result = await cxpGuardar(env, body);
            break;
          case "cxp_pagar":
            result = await cxpPagar(env, body);
            break;
          case "push_finanzas_guardar":
            result = env.LOCAL === "marin" ? await pushFinanzasGuardar(env, body) : { ok: false, error: "Usa local=marin" };
            break;
          case "push_finanzas_quitar":
            result = env.LOCAL === "marin" ? await pushFinanzasQuitar(env, body) : { ok: false, error: "Usa local=marin" };
            break;
          case "cxp_eliminar":
            result = await cxpEliminar(env, body);
            break;
          case "cxp_regla":
            result = await cxpRegla(env, body);
            break;
          case "cxp_gasto_fijo":
            result = await cxpGastoFijo(env, body);
            break;
          case "ingesta_cartola_finanzas":
            result = { ok: true, resultado: await ingestarCartolaDesdeFilas(env, body.filas || [], body.archivo || "cartola.xlsx") };
            break;
          case "ingesta_abonos_scq":
            result = { ok: true, resultado: await ingestarAbonosSCQ(env, body.filas || [], body.archivo || "abonos.xlsx") };
            break;
          default:
            result = { ok: false, error: "Acción no disponible: " + body.action };
        }
        return json(result);
      }

      return json({ ok: false, error: "Método no soportado" }, 405);
    } catch (err) {
      return json({ ok: false, error: err.message }, 500);
    }
  }
};

// Mide las descargas pesadas (solo GET: ahí está el panel financiero) en la D1 del local elegido; no demora la respuesta.
export default {
  async fetch(request, env, ctx) {
    // El panel financiero ya corre en Supabase (Edge Function finanzas-api). Este Worker solo reenvía lo que le llega
    // (celulares con la versión vieja del panel). Emergencia: variable SIN_PROXY = "1" en el Worker.
    if (!env.__plataforma && String(env.SIN_PROXY || "") !== "1") {
      const u = new URL(request.url);
      return fetch(new Request("https://znywepjclzhgkctzrjxb.supabase.co/functions/v1/finanzas-api" + (u.pathname === "/" ? "/" : u.pathname) + u.search, request));
    }
    // Mudanza: copia la clave de este Worker al Vault de Supabase (una vez; ver exportar_secretos.js).
    if (!env.__plataforma && ctx && ctx.waitUntil) ctx.waitUntil(exportarSecretos(env, "finanzas", ["CLAUDE_API_KEY"]));
    const res = await _servidor.fetch(request, env, ctx);
    try {
      if (request.method === "GET") {
        const local = new URL(request.url).searchParams.get("local") || "marin";
        iniciarMedicion(request, res, ctx, LOCALES[local] && env[LOCALES[local].binding], "finanzas");
      }
    } catch (e) {}
    return res;
  }
};
