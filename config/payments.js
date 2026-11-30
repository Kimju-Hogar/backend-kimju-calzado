/**
 * Catálogo canónico de medios de pago.
 *
 * Este archivo es la ÚNICA fuente de verdad sobre cómo se llama cada medio de
 * pago en el sistema. Se usa para:
 *   - validar el `paymentMethod` que llega desde el checkout,
 *   - decidir qué botones se habilitan en el frontend,
 *   - y sobre todo, con qué nombre se reporta la venta al Panel de Contabilidad.
 *
 * Si mañana entra un nuevo financiador, se agrega aquí y aparece solo en toda
 * la aplicación (tienda + panel).
 */

const PAYMENT_METHODS = {
    WOMPI: {
        code: 'WOMPI',
        label: 'Wompi',
        // Nombre exacto con el que la venta queda registrada en el Panel.
        reportLabel: 'Wompi',
        kind: 'gateway',
        description: 'Tarjeta, PSE, Nequi y Bancolombia',
    },
    ADDI: {
        code: 'ADDI',
        label: 'Addi',
        reportLabel: 'Addi',
        kind: 'installments',
        description: 'Paga a cuotas sin tarjeta de crédito',
    },
    SISTECREDITO: {
        code: 'SISTECREDITO',
        label: 'Sistecrédito',
        reportLabel: 'Sistecrédito',
        kind: 'installments',
        description: 'Crédito a cuotas con tu cédula',
    },
    MANUAL: {
        code: 'MANUAL',
        label: 'Pago manual',
        reportLabel: 'Pago manual',
        kind: 'manual',
        description: 'Registrado manualmente por un administrador',
    },
};

const PAYMENT_METHOD_CODES = Object.keys(PAYMENT_METHODS);

/** Códigos que corresponden a financiación a cuotas. */
const INSTALLMENT_METHOD_CODES = PAYMENT_METHOD_CODES.filter(
    (code) => PAYMENT_METHODS[code].kind === 'installments'
);

/**
 * Normaliza cualquier variante que llegue ('addi', 'Addi', 'SISTECREDITO',
 * 'sistecrédito'...) al código canónico. Devuelve null si no se reconoce.
 */
const normalizePaymentMethod = (value) => {
    if (!value) return null;
    const cleaned = String(value)
        .trim()
        .toUpperCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, ''); // quita tildes: SISTECRÉDITO -> SISTECREDITO
    return PAYMENT_METHOD_CODES.includes(cleaned) ? cleaned : null;
};

/** Etiqueta con la que la venta debe viajar al Panel de Contabilidad. */
const getReportLabel = (code) => {
    const normalized = normalizePaymentMethod(code);
    return normalized ? PAYMENT_METHODS[normalized].reportLabel : 'Otros';
};

/**
 * Recargo que se suma al precio cuando el cliente paga con este medio.
 *
 * Se lee del entorno (ADDI_SURCHARGE_PERCENT, SISTECREDITO_SURCHARGE_PERCENT)
 * y por defecto es 0: ningun medio recarga nada salvo que se configure.
 */
const surchargePercent = (code) => {
    const normalized = normalizePaymentMethod(code);
    if (!normalized) return 0;
    const value = Number(process.env[`${normalized}_SURCHARGE_PERCENT`]);
    return Number.isFinite(value) && value > 0 ? value : 0;
};

/**
 * Aplica el recargo sobre un importe base.
 *
 * Ojo con la aritmetica: sumar un 9% NO compensa una comision del 9%, porque la
 * comision se calcula sobre el total ya recargado. Con base 100 -> total 109 ->
 * comision 9,81 -> quedan 99,19. Para recibir exactamente el precio base hace
 * falta 100/(1-0,09) = +9,89%. El porcentaje es configurable justo por esto.
 */
const applySurcharge = (baseAmount, code) => {
    const base = Math.max(0, Math.round(Number(baseAmount) || 0));
    const percentage = surchargePercent(code);

    if (percentage <= 0) {
        return { base, percentage: 0, amount: 0, total: base };
    }

    const amount = Math.round((base * percentage) / 100);
    return { base, percentage, amount, total: base + amount };
};

/**
 * Etiqueta del medio de pago tal como se le muestra a una persona en el correo.
 *
 * Es distinta de `reportLabel` a proposito: el Panel necesita un nombre corto y
 * estable para agrupar, y el correo necesita que se entienda de un vistazo cómo
 * pagó el cliente sin tener que abrir nada.
 */
const EMAIL_LABELS = {
    WOMPI: 'Wompi (tarjeta, PSE, Nequi o Bancolombia)',
    ADDI: 'Addi (crédito a cuotas)',
    SISTECREDITO: 'Sistecrédito (crédito a cuotas)',
    MANUAL: 'Pago manual registrado por un administrador',
};

const getEmailLabel = (code) => {
    const normalized = normalizePaymentMethod(code);
    return normalized ? EMAIL_LABELS[normalized] : 'Medio de pago no identificado';
};

/**
 * Sistecredito atendido por un asesor en WhatsApp, sin integracion por API.
 *
 * El comercio todavia no tiene contrato tecnico con Sistecredito, pero si vende
 * con ellos: el cliente elige Sistecredito, queda el pedido registrado y un
 * asesor termina la afiliacion por WhatsApp. Esto es lo que habilita esa
 * opcion. Si algun dia entran las credenciales de la API, `isConfigured()` del
 * servicio pasa a mandar y este modo deja de usarse solo.
 *
 * Se apaga poniendo SISTECREDITO_WHATSAPP=false.
 */
const sistecreditoWhatsappEnabled = () =>
    String(process.env.SISTECREDITO_WHATSAPP ?? 'true').trim().toLowerCase() !== 'false';

/**
 * WhatsApp de ventas de la tienda, para el modo asesor de Sistecredito.
 *
 * Lo normal es ponerlo en SALES_WHATSAPP. Los numeros de abajo estan aqui para
 * que el modo asesor funcione sin tener que tocar las variables de entorno del
 * hosting: son los mismos que la tienda ya publica en su web, y se distinguen
 * por STORE_NAME, que viene bien puesto en cada backend.
 *
 * Si no se puede resolver ninguno se devuelve cadena vacia, y quien llama debe
 * tratarlo como «no disponible» en vez de armar un enlace roto.
 */
const WHATSAPP_POR_TIENDA = {
    'kimju hogar': '573146757580',
    'kimju calzado': '573242509218',
};

const salesWhatsapp = () => {
    const explicito = String(process.env.SALES_WHATSAPP || '').replace(/\D/g, '');
    if (explicito) return explicito;
    const tienda = String(process.env.STORE_NAME || '').trim().toLowerCase();
    return WHATSAPP_POR_TIENDA[tienda] || '';
};

module.exports = {
    surchargePercent,
    getEmailLabel,
    sistecreditoWhatsappEnabled,
    salesWhatsapp,
    applySurcharge,
    PAYMENT_METHODS,
    PAYMENT_METHOD_CODES,
    INSTALLMENT_METHOD_CODES,
    normalizePaymentMethod,
    getReportLabel,
};
