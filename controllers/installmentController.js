/**
 * Controlador de pagos a cuotas (Addi y Sistecrédito).
 *
 * Reemplaza al antiguo addiController, que era un simulacro: construía una URL
 * de retorno con `status=APPROVED` incrustado, el navegador la seguía, y el
 * backend creía ese parámetro. Resultado: la orden se pagaba sola sin que Addi
 * llegara a abrirse siquiera, y cualquiera podía marcar cualquier orden como
 * pagada con un POST.
 *
 * Reglas que este controlador respeta sin excepción:
 *
 *   1. Ni la URL de retorno ni el cuerpo del webhook pueden aprobar nada sin
 *      pasar por una barrera de confianza real. Para Sistecrédito esa barrera
 *      es volver a consultar su API. Para Addi, cuya cuenta NO tiene endpoint
 *      de consulta (confirmado contra su documentación oficial y con pruebas
 *      directas: services/addiService.js), la barrera es el Basic Auth del
 *      webhook con las credenciales de notificación — ver
 *      applyAddiWebhookStatus más abajo.
 *   2. El applicationId se lee de la base de datos, nunca del cliente.
 *   3. Si el proveedor no está completamente configurado, la ruta responde 503
 *      y el botón ni siquiera se muestra en el checkout.
 *   4. Confirmar una orden es idempotente y pasa por markOrderAsPaid.
 */

const crypto = require('crypto');
const Order = require('../models/Order');
const Product = require('../models/Product');
const User = require('../models/User');
const addiService = require('../services/addiService');
const sistecreditoService = require('../services/sistecreditoService');
const { markOrderAsPaid } = require('../utils/orderFulfillment');
const {
    PAYMENT_METHODS,
    normalizePaymentMethod,
    surchargePercent,
    sistecreditoWhatsappEnabled,
    salesWhatsapp,
} = require('../config/payments');

/**
 * Enlace de WhatsApp con el que el cliente abre el tramite de Sistecredito.
 *
 * Es el mismo mensaje que arma la tienda en src/config/whatsapp.js. Vive
 * tambien aqui porque el backend tiene que poder responderlo cuando la version
 * de la web desplegada todavia no conoce el modo asesor.
 */
const whatsappSistecreditoUrl = (order) => {
    const numero = salesWhatsapp();
    if (!numero) return null;

    const pesos = (n) => `$${Math.round(Number(n) || 0).toLocaleString('es-CO')}`;
    const referencia = `#${String(order._id).slice(-8).toUpperCase()}`;
    const items = order.orderItems || [];

    const lineas = items
        .slice(0, 10)
        .map((i) => `• ${i.quantity}x ${i.name}${i.selectedVariation ? ` (${i.selectedVariation})` : ''}`);
    if (items.length > 10) lineas.push(`• …y ${items.length - 10} más`);

    const texto = [
        '¡Hola! Quiero comprar con *Sistecrédito*',
        '',
        `Pedido: ${referencia}`,
        `Total: ${pesos(order.totalPrice)}`,
        order.shippingAddress?.fullName ? `A nombre de: ${order.shippingAddress.fullName}` : null,
        '',
        lineas.length ? 'Productos:' : null,
        lineas.length ? lineas.join('\n') : null,
        '',
        'Ya dejé el pedido registrado en la tienda. ¿Me ayudan con el proceso de afiliación y aprobación del crédito?',
    ]
        .filter((l) => l !== null)
        .join('\n');

    return `https://wa.me/${numero}?text=${encodeURIComponent(texto)}`;
};

const PROVIDERS = {
    ADDI: addiService,
    SISTECREDITO: sistecreditoService,
};

/**
 * El simulador permite probar el flujo completo en local sin credenciales.
 * Nunca aprueba solo: abre una pantalla donde hay que elegir explícitamente, y
 * las órdenes que confirma quedan marcadas y no se envían a contabilidad.
 * Queda deshabilitado por completo en producción.
 */
const simulatorEnabled = () =>
    process.env.NODE_ENV !== 'production' &&
    String(process.env.PAYMENTS_SIMULATOR || '').toLowerCase() === 'true';

const getProvider = (raw) => {
    const code = normalizePaymentMethod(raw);
    return code && PROVIDERS[code] ? { code, service: PROVIDERS[code] } : null;
};

const frontendUrl = () => (process.env.FRONTEND_URL || '').replace(/["']/g, '').replace(/\/+$/, '');
const backendUrl = () =>
    (process.env.API_URL || process.env.BACKEND_URL || '').replace(/["']/g, '').replace(/\/+$/, '');

/**
 * Comprueba las credenciales con las que el financiador llama a nuestro webhook.
 *
 * Acepta HTTP Basic Auth (lo que usa Addi con sus "credenciales de notificacion")
 * y, como alternativa, un secreto plano en cabecera para financiadores que
 * trabajen asi.
 *
 * Si el comercio no configuro credenciales, no se bloquea la llamada: el estado
 * se vuelve a consultar contra el API del financiador de todos modos, asi que un
 * webhook falso no puede aprobar nada. Estas credenciales evitan el ruido, no
 * son la barrera de seguridad.
 */
const verifyWebhookAuth = (providerCode, req) => {
    const user = process.env[`${providerCode}_WEBHOOK_USER`];
    const password = process.env[`${providerCode}_WEBHOOK_PASSWORD`];
    const secret = process.env[`${providerCode}_WEBHOOK_SECRET`];

    if (!user && !password && !secret) return true; // sin configurar: no se exige

    const header = req.headers['authorization'] || '';

    if (user && password) {
        if (!header.toLowerCase().startsWith('basic ')) return false;
        let decoded;
        try {
            decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
        } catch {
            return false;
        }
        // El usuario no lleva ':', asi que se parte en el primero.
        const sep = decoded.indexOf(':');
        if (sep === -1) return false;
        return (
            safeEqual(decoded.slice(0, sep), user) &&
            safeEqual(decoded.slice(sep + 1), password)
        );
    }

    const received = req.headers['x-webhook-secret'] || req.headers['x-addi-signature'] || header;
    return Boolean(received) && safeEqual(String(received).trim(), secret);
};

/** Comparacion en tiempo constante, para no filtrar el secreto por temporizacion. */
const safeEqual = (a, b) => {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
};

const splitName = (fullName = '') => {
    const parts = String(fullName).trim().split(/\s+/).filter(Boolean);
    return {
        firstName: parts[0] || 'Cliente',
        lastName: parts.slice(1).join(' ') || parts[0] || 'Cliente',
    };
};

// ── Métodos de pago disponibles ──────────────────────────────────────────────

/**
 * @desc    Qué medios de pago puede mostrar el checkout
 * @route   GET /api/payments/methods
 * @access  Público
 */
/**
 * Sistecredito tiene dos formas de funcionar, y el checkout necesita saber cual:
 *
 *   flow: 'api'       la integracion normal, el backend crea la solicitud y
 *                     devuelve la URL de Sistecredito. Requiere credenciales.
 *   flow: 'whatsapp'  no hay integracion tecnica todavia, pero la tienda si
 *                     vende con Sistecredito: se registra el pedido y un asesor
 *                     termina la afiliacion con el cliente por WhatsApp.
 *
 * Mientras no haya credenciales se ofrece el modo WhatsApp, que es lo que hoy
 * refleja como se vende de verdad. El dia que entren las credenciales, este
 * mismo codigo pasa solo al modo API sin tocar el checkout.
 */
const sistecreditoMethod = (simulator) => {
    const conApi = sistecreditoService.isConfigured();

    if (conApi || simulator) {
        return {
            ...PAYMENT_METHODS.SISTECREDITO,
            ...sistecreditoService.publicConfig(),
            surchargePercent: surchargePercent('SISTECREDITO'),
            available: true,
            simulated: !conApi && simulator,
            flow: 'api',
        };
    }

    return {
        ...PAYMENT_METHODS.SISTECREDITO,
        surchargePercent: surchargePercent('SISTECREDITO'),
        available: sistecreditoWhatsappEnabled(),
        simulated: false,
        flow: 'whatsapp',
        // Sin limites propios: los pone el asesor segun el cupo del cliente.
        minAmount: Number(process.env.SISTECREDITO_MIN_AMOUNT) || 0,
        maxAmount: Number(process.env.SISTECREDITO_MAX_AMOUNT) || 0,
    };
};

exports.getAvailableMethods = (req, res) => {
    const simulator = simulatorEnabled();

    const methods = [
        {
            ...PAYMENT_METHODS.WOMPI,
            surchargePercent: surchargePercent('WOMPI'),
            available: Boolean(process.env.WOMPI_PUBLIC_KEY && process.env.WOMPI_INTEGRITY_SECRET),
        },
        {
            ...PAYMENT_METHODS.ADDI,
            ...addiService.publicConfig(),
            surchargePercent: surchargePercent('ADDI'),
            available: addiService.isConfigured() || simulator,
            simulated: !addiService.isConfigured() && simulator,
        },
        sistecreditoMethod(simulator),
    ];

    res.json({ methods: methods.filter((m) => m.available), simulator });
};

// ── 1. Crear la solicitud de crédito ─────────────────────────────────────────

/**
 * @desc    Crea la solicitud en el financiador y devuelve su URL real
 * @route   POST /api/payments/credit/:provider/create
 * @access  Privado
 */
exports.createApplication = async (req, res) => {
    try {
        const provider = getProvider(req.params.provider || req.body.provider);
        if (!provider) {
            return res.status(400).json({ msg: 'Proveedor de crédito no válido' });
        }

        const { orderId } = req.body;
        if (!orderId) {
            return res.status(400).json({ msg: 'Falta el identificador de la orden' });
        }

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ msg: 'Orden no encontrada' });
        }

        // El dueño de la orden es el único que puede pagarla.
        if (order.user.toString() !== req.user.id) {
            return res.status(403).json({ msg: 'No autorizado sobre esta orden' });
        }

        if (order.isPaid) {
            return res.status(409).json({ msg: 'Esta orden ya fue pagada' });
        }

        // Sistecredito atendido por un asesor: no hay ninguna solicitud que
        // crear contra el financiador, el tramite lo hace una persona.
        //
        // Se responde en `applicationUrl` a proposito: es el campo al que la
        // tienda YA redirige para Addi, asi que una version de la web que
        // todavia no conozca `flow: 'whatsapp'` tambien manda al cliente al
        // sitio correcto en vez de dejarle un error. Gracias a esto el orden
        // del despliegue (backend o dist/ primero) deja de importar.
        if (
            provider.code === 'SISTECREDITO' &&
            !provider.service.isConfigured() &&
            sistecreditoWhatsappEnabled()
        ) {
            const applicationUrl = whatsappSistecreditoUrl(order);
            if (applicationUrl) {
                console.log(`[Cuotas] Sistecredito por asesor para la orden ${order._id}`);
                return res.json({ applicationUrl, flow: 'whatsapp', provider: 'SISTECREDITO' });
            }
            console.error('[Cuotas] Sistecredito en modo asesor pero sin numero de WhatsApp (SALES_WHATSAPP / STORE_NAME).');
        }

        const configured = provider.service.isConfigured();
        if (!configured && !simulatorEnabled()) {
            console.error(`[Cuotas] ${provider.code} no está configurado (revisa el .env).`);
            return res.status(503).json({
                msg: `El pago a cuotas con ${PAYMENT_METHODS[provider.code].label} no está disponible en este momento.`,
            });
        }

        const limits = provider.service.publicConfig();
        const amount = Math.round(Number(order.totalPrice));
        if (amount < limits.minAmount || amount > limits.maxAmount) {
            return res.status(422).json({
                msg: `${PAYMENT_METHODS[provider.code].label} aplica para compras entre $${limits.minAmount.toLocaleString('es-CO')} y $${limits.maxAmount.toLocaleString('es-CO')}.`,
            });
        }

        const legalId = order.shippingAddress?.legalId;
        if (!legalId) {
            return res.status(422).json({
                msg: 'Para pagar a cuotas necesitamos tu número de cédula en los datos de envío.',
            });
        }

        const user = await User.findById(order.user).select('name email');
        const { firstName, lastName } = splitName(order.shippingAddress?.fullName || user?.name);

        const customer = {
            firstName,
            lastName,
            email: order.shippingAddress?.email || user?.email,
            phone: String(order.shippingAddress?.phone || '').replace(/\D/g, ''),
            idNumber: String(legalId).replace(/\D/g, ''),
            idType: 'CC',
        };

        // Los financiadores exigen SKU real por ítem.
        const items = [];
        for (const item of order.orderItems) {
            const productDoc = await Product.findById(item.product).select('sku name category');
            items.push({
                sku: productDoc?.sku || item.product.toString(),
                name: item.name,
                quantity: item.quantity,
                price: item.price,
                image: item.image,
                category: productDoc?.category || 'general',
            });
        }

        // El recargo por pagar a cuotas, como una linea mas.
        //
        // Sin esto los items sumaban el precio base mientras totalAmount llevaba
        // el recargo: el financiador arma su pantalla con los items, asi que el
        // cliente veia el precio sin recargar y el descuadre podia hacer que
        // rechazaran la solicitud.
        const recargo = Math.round(Number(order.surcharge?.amount) || 0);
        if (recargo > 0) {
            const sumaItems = items.reduce((t, i) => t + Math.round(i.price) * i.quantity, 0);
            const otros = Math.round(order.shippingPrice || 0) + Math.round(order.taxPrice || 0);

            // El importe de la linea se calcula por diferencia, no copiando
            // surcharge.amount: asi absorbe cualquier resto de redondeo y la suma
            // cuadra exactamente con totalAmount.
            const ajuste = Math.round(order.totalPrice) - sumaItems - otros;

            if (ajuste > 0) {
                items.push({
                    sku: `RECARGO-${provider.code}`,
                    name: `Recargo por pago a cuotas (${order.surcharge.percentage}%)`,
                    quantity: 1,
                    price: ajuste,
                    category: 'servicio',
                });
            } else if (ajuste !== 0) {
                console.warn(
                    `[Cuotas] Descuadre inesperado en la orden ${order._id}: ` +
                    `items ${sumaItems} + otros ${otros} vs total ${order.totalPrice}`
                );
            }
        }

        const redirectUrl = `${frontendUrl()}/order/${order._id}/credit-result?provider=${provider.code}`;
        const webhookUrl = `${backendUrl()}/api/payments/credit/${provider.code.toLowerCase()}/webhook`;

        let applicationId;
        let applicationUrl;
        let simulated = false;

        if (configured) {
            const result = await provider.service.createApplication({
                order,
                customer,
                redirectUrl,
                webhookUrl,
                items,
            });
            applicationId = result.applicationId;
            applicationUrl = result.applicationUrl;
        } else {
            // Modo simulador: pantalla propia que exige una decisión manual.
            simulated = true;
            applicationId = `sim_${crypto.randomBytes(10).toString('hex')}`;
            applicationUrl = `${frontendUrl()}/order/${order._id}/credit-simulator?provider=${provider.code}&applicationId=${applicationId}`;
            console.warn(`[Cuotas] SIMULADOR activo para ${provider.code}. Orden ${order._id}.`);
        }

        order.paymentMethod = provider.code;
        order.creditApplication = {
            provider: provider.code,
            applicationId,
            status: 'PENDING',
            rawStatus: 'CREATED',
            redirectUrl: applicationUrl,
            simulated,
            createdAt: new Date(),
            updatedAt: new Date(),
        };
        await order.save();

        res.json({
            provider: provider.code,
            applicationId,
            applicationUrl,
            simulated,
        });
    } catch (error) {
        // Se clasifica el fallo porque cada causa se arregla en un sitio
        // distinto, y desde el navegador todas se veian igual: un 502 opaco.
        const status = error.response?.status;
        const stage = error.stage || 'DESCONOCIDO';

        let reason = 'DESCONOCIDO';
        let pista = '';

        if (error.code === 'ENOTFOUND' || error.code === 'ETIMEDOUT' || error.code === 'ECONNREFUSED') {
            reason = 'RED';
            pista = 'El servidor no logro salir a internet hacia el financiador. Revisa DNS o el cortafuegos de salida del hosting.';
        } else if (stage === 'AUTH') {
            reason = 'CREDENCIALES';
            pista = 'El financiador rechazo las credenciales. Suele ser el CLIENT_ID/CLIENT_SECRET mal copiado, o credenciales de un ambiente (pruebas/produccion) contra las URLs del otro.';
        } else if (stage === 'URL_API') {
            reason = 'URL_API';
            pista = 'La URL configurada devolvio una pagina web en vez de JSON: no es el endpoint del API. Corrige ADDI_API_URL / ADDI_CREATE_PATH con lo que diga el manual de integracion.';
        } else if (stage === 'CONTRACT' || (stage === 'CREATE' && status && status >= 400 && status < 500)) {
            reason = 'CONTRATO';
            pista = 'El financiador rechazo los datos de la solicitud. El contrato del API no coincide con lo implementado: revisa el detalle de abajo para ver que campo reclama.';
        } else if (status && status >= 500) {
            reason = 'FINANCIADOR';
            pista = 'El financiador respondio con un error propio. Suele ser temporal.';
        }

        const detail = error.response?.data
            ? JSON.stringify(error.response.data).slice(0, 800)
            : error.message;

        console.error(
            `[Cuotas] Fallo creando la solicitud | proveedor=${req.params.provider} | causa=${reason} | paso=${stage} | http=${status || 'n/a'}`
        );
        console.error('[Cuotas] Respuesta del financiador:', detail);
        if (pista) console.error('[Cuotas]', pista);

        res.status(502).json({
            msg: 'No pudimos iniciar tu solicitud de crédito. Intenta de nuevo o elige otro medio de pago.',
            // Categoria, sin datos sensibles: permite diagnosticar desde la
            // consola del navegador sin tener que entrar a los logs del hosting.
            reason,
            // Solo en errores de contrato: el financiador esta diciendo que campo
            // le falta o no le cuadra. Son mensajes de validacion de esquema, no
            // llevan credenciales ni datos del cliente, y sin ellos hay que ir a
            // buscar los logs del hosting para avanzar un paso.
            ...(reason === 'CONTRATO' || reason === 'URL_API' ? { detail } : {}),
        });
    }
};

// ── 2. Verificar el estado (fuente de verdad) ────────────────────────────────

/**
 * Consulta el estado real y, si está aprobado, completa la orden.
 * Función interna reutilizada por la verificación del frontend y por el webhook.
 */
const resolveOrderStatus = async (order) => {
    const application = order.creditApplication;

    if (!application?.applicationId || !application?.provider) {
        return { status: 'NOT_STARTED', order };
    }

    if (order.isPaid) {
        return { status: 'APPROVED', order };
    }

    // Simulador: el estado lo fijó una decisión manual, no hay API que consultar.
    if (application.simulated) {
        if (application.status === 'APPROVED') {
            await markOrderAsPaid(order, {
                method: application.provider,
                transactionId: application.applicationId,
                rawStatus: 'SIMULATED_APPROVED',
                customerEmail: order.shippingAddress?.email,
            });
        }
        return { status: application.status || 'PENDING', order };
    }

    const service = PROVIDERS[application.provider];
    if (!service) {
        return { status: 'PENDING', order };
    }

    // Addi no tiene endpoint de consulta (confirmado con su documentacion
    // oficial de integracion "online application"): el estado SOLO llega por
    // webhook, antes de que el cliente vuelva a la tienda. No hay nada que
    // "volver a preguntar" aqui; devolver lo que ya se guardo (el webhook, si
    // llego, ya lo actualizo en applyAddiWebhookStatus). Intentar una consulta
    // GET contra Addi para este proveedor siempre da 404.
    if (application.provider === 'ADDI') {
        return { status: application.status || 'PENDING', order };
    }

    const result = await service.getApplicationStatus(application.applicationId, {
        orderId: order._id.toString(),
    });

    order.creditApplication.status = result.status;
    order.creditApplication.rawStatus = result.rawStatus;
    order.creditApplication.updatedAt = new Date();
    await order.save();

    if (result.status === 'APPROVED') {
        await markOrderAsPaid(order, {
            method: application.provider,
            transactionId: result.transactionId,
            rawStatus: result.rawStatus,
            customerEmail: order.shippingAddress?.email,
        });
    }

    return { status: result.status, order };
};

/**
 * @desc    Verifica el estado de la solicitud de una orden
 * @route   POST /api/payments/credit/verify
 * @access  Privado
 *
 * Recibe únicamente el orderId. El applicationId y el estado salen de la base de
 * datos y del financiador, nunca del cliente.
 */
/**
 * @desc    Revisa las solicitudes pendientes y confirma las aprobadas
 * @route   POST /api/payments/credit/reconcile
 * @access  Secreto compartido (cabecera x-sync-secret)
 *
 * Es la red de seguridad de todo el flujo a cuotas: da igual que el cliente no
 * haya vuelto o que el webhook no haya llegado, aqui se le pregunta al
 * financiador por cada solicitud pendiente.
 *
 * Parametros opcionales (query):
 *   limit   cuantas ordenes revisar en esta llamada (por defecto 8)
 *   dias    cuantos dias hacia atras mirar (por defecto 30)
 *   dryRun  "true" para informar sin modificar nada
 */
exports.reconcilePending = async (req, res) => {
    const secreto = process.env.SYNC_SECRET;
    if (!secreto || req.headers['x-sync-secret'] !== secreto) {
        return res.status(401).json({ msg: 'No autorizado' });
    }

    const limit = Math.min(Math.max(Number(req.query.limit) || 8, 1), 25);
    const dias = Math.min(Math.max(Number(req.query.dias) || 30, 1), 365);
    const dryRun = String(req.query.dryRun || '').toLowerCase() === 'true';

    const desde = new Date(Date.now() - dias * 24 * 60 * 60 * 1000);

    try {
        const pendientes = await Order.find({
            isPaid: false,
            'creditApplication.provider': { $exists: true },
            'creditApplication.status': { $in: ['PENDING', 'CREATED', null] },
            createdAt: { $gte: desde },
        })
            .sort({ createdAt: -1 })
            .limit(limit);

        const resultados = [];
        let aprobadas = 0;
        let rechazadas = 0;
        let siguenPendientes = 0;
        let errores = 0;

        for (const order of pendientes) {
            const etiqueta = {
                orderId: order._id.toString(),
                proveedor: order.creditApplication?.provider,
                total: order.totalPrice,
                cliente: order.shippingAddress?.fullName || null,
            };

            try {
                if (dryRun) {
                    resultados.push({ ...etiqueta, resultado: 'simulacion, no se consulto' });
                    continue;
                }

                const antes = order.isPaid;
                const { status } = await resolveOrderStatus(order);

                if (status === 'APPROVED') aprobadas += 1;
                else if (['REJECTED', 'CANCELLED', 'EXPIRED'].includes(status)) rechazadas += 1;
                else siguenPendientes += 1;

                resultados.push({
                    ...etiqueta,
                    estado: status,
                    confirmadaAhora: !antes && order.isPaid,
                });
            } catch (error) {
                errores += 1;
                resultados.push({
                    ...etiqueta,
                    error: error.response?.data
                        ? JSON.stringify(error.response.data).slice(0, 200)
                        : error.message,
                });
            }
        }

        // Cuantas quedan sin revisar, para saber si hay que volver a llamar.
        const totalPendientes = await Order.countDocuments({
            isPaid: false,
            'creditApplication.provider': { $exists: true },
            'creditApplication.status': { $in: ['PENDING', 'CREATED', null] },
            createdAt: { $gte: desde },
        });

        console.log(
            `[Conciliacion] revisadas=${pendientes.length} aprobadas=${aprobadas} ` +
            `rechazadas=${rechazadas} pendientes=${siguenPendientes} errores=${errores} ` +
            `quedan=${totalPendientes}`
        );

        res.json({
            revisadas: pendientes.length,
            aprobadas,
            rechazadas,
            siguenPendientes,
            errores,
            quedanPorRevisar: totalPendientes,
            dryRun,
            detalle: resultados,
        });
    } catch (error) {
        console.error('[Conciliacion] Error:', error.message);
        res.status(500).json({ msg: 'Error durante la conciliacion', error: error.message });
    }
};

exports.verifyApplication = async (req, res) => {
    try {
        const orderId = req.body.orderId || req.params.orderId;
        if (!orderId) {
            return res.status(400).json({ msg: 'Falta el identificador de la orden' });
        }

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ msg: 'Orden no encontrada' });
        }

        if (order.user.toString() !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ msg: 'No autorizado sobre esta orden' });
        }

        const { status } = await resolveOrderStatus(order);

        res.json({
            status,
            isPaid: order.isPaid,
            orderId: order._id,
            provider: order.creditApplication?.provider || null,
        });
    } catch (error) {
        const detail = error.response?.data
            ? JSON.stringify(error.response.data).slice(0, 500)
            : error.message;
        console.error('[Cuotas] Error verificando la solicitud:', detail);
        res.status(502).json({ msg: 'No pudimos confirmar el estado de tu crédito. Intenta de nuevo.' });
    }
};

// ── 3. Webhook ───────────────────────────────────────────────────────────────

/**
 * Aplica el estado que trae el webhook de Addi directamente.
 *
 * Segun la documentacion oficial de integracion de Addi ("online application
 * callback"), esta cuenta NO tiene un endpoint de consulta: el webhook es la
 * UNICA fuente de estado, no un simple aviso de "algo cambio". Confirmado
 * ademas por pruebas directas contra su API (services/addiService.js): las
 * rutas de consulta devuelven 404 en el 100% de los casos, siempre, sin
 * importar el applicationId.
 *
 * La barrera de confianza aqui es el Basic Auth del webhook (verifyWebhookAuth,
 * ya comprobado antes de llegar a esta funcion) con las credenciales de
 * notificacion que entrega el portal de aliados de Addi.
 */
const applyAddiWebhookStatus = async (order, body) => {
    const rawStatus =
        body?.status || body?.applicationStatus || body?.state ||
        body?.data?.status || body?.application?.status;
    const status = addiService.normalizeStatus(rawStatus);

    order.creditApplication.status = status;
    order.creditApplication.rawStatus = String(rawStatus || 'UNKNOWN');
    order.creditApplication.updatedAt = new Date();
    await order.save();

    if (status === 'APPROVED') {
        await markOrderAsPaid(order, {
            method: 'ADDI',
            transactionId: order.creditApplication.applicationId,
            rawStatus: order.creditApplication.rawStatus,
            customerEmail: order.shippingAddress?.email,
        });
    }

    return status;
};

/**
 * @desc    Notificación del financiador
 * @route   POST /api/payments/credit/:provider/webhook
 * @access  Público
 *
 * Para Sistecrédito, el webhook sigue siendo solo un aviso: se vuelve a
 * consultar su API oficial (resolveOrderStatus), asi que una notificacion
 * falsa ahi no puede aprobar nada por si sola.
 *
 * Para Addi es distinto (ver applyAddiWebhookStatus arriba): no hay API de
 * consulta que volver a llamar, asi que el estado del webhook, ya autenticado
 * por Basic Auth, se aplica directo. Addi ademas EXIGE que se responda 200 con
 * el mismo cuerpo (body) que envio, o lo marca como fallido y reintenta cada
 * 30 minutos durante 24 horas.
 */
exports.handleWebhook = async (req, res) => {
    try {
        const provider = getProvider(req.params.provider);
        if (!provider) {
            return res.sendStatus(400);
        }

        // Addi entrega unas "credenciales de notificacion" (usuario y contrasena)
        // aparte de las de operacion, y llama a este webhook con HTTP Basic Auth.
        //
        // La version anterior buscaba la contrasena en texto plano dentro de la
        // cabecera Authorization, cosa que nunca habria funcionado: Basic Auth la
        // manda en base64. Habria rechazado todas las notificaciones legitimas.
        if (!verifyWebhookAuth(provider.code, req)) {
            console.error(`[Cuotas] Webhook de ${provider.code} con credenciales invalidas.`);
            return res.sendStatus(401);
        }

        const applicationId = provider.service.extractApplicationIdFromWebhook(req.body);
        const orderId = provider.service.extractOrderIdFromWebhook(req.body);

        let order = null;
        if (applicationId) {
            order = await Order.findOne({ 'creditApplication.applicationId': applicationId });
        }
        if (!order && orderId && /^[0-9a-fA-F]{24}$/.test(String(orderId))) {
            order = await Order.findById(orderId);
        }

        if (!order) {
            console.warn(`[Cuotas] Webhook de ${provider.code} sin orden asociada.`);
            // Addi exige el mismo body de vuelta tambien en este caso; sin
            // orden que actualizar no hay nada mas que hacer, pero si no se
            // le da el formato que espera, reintenta durante 24 horas.
            if (provider.code === 'ADDI') return res.status(200).json(req.body);
            return res.sendStatus(200); // 200 para que el financiador no reintente en bucle
        }

        if (provider.code === 'ADDI') {
            const status = await applyAddiWebhookStatus(order, req.body);
            console.log(`[Cuotas] Webhook ADDI: orden ${order._id} quedó en ${status}.`);
            // Addi solo da la notificacion por entregada si el body de vuelta
            // es identico, byte a byte, al que mando.
            return res.status(200).json(req.body);
        }

        const { status } = await resolveOrderStatus(order);
        console.log(`[Cuotas] Webhook ${provider.code}: orden ${order._id} quedó en ${status}.`);

        res.sendStatus(200);
    } catch (error) {
        console.error('[Cuotas] Error procesando el webhook:', error.message);
        res.sendStatus(200);
    }
};

// ── 4. Simulador (solo fuera de producción) ──────────────────────────────────

/**
 * @desc    Registra una decisión manual en el simulador de pruebas
 * @route   POST /api/payments/credit/simulator/decide
 * @access  Privado
 */
exports.simulatorDecide = async (req, res) => {
    try {
        if (!simulatorEnabled()) {
            return res.status(403).json({ msg: 'El simulador de pagos está deshabilitado' });
        }

        const { orderId, decision } = req.body;
        const normalized = String(decision || '').toUpperCase();

        if (!['APPROVED', 'REJECTED', 'CANCELLED'].includes(normalized)) {
            return res.status(400).json({ msg: 'Decisión no válida' });
        }

        const order = await Order.findById(orderId);
        if (!order) return res.status(404).json({ msg: 'Orden no encontrada' });
        if (order.user.toString() !== req.user.id) {
            return res.status(403).json({ msg: 'No autorizado sobre esta orden' });
        }
        if (!order.creditApplication?.simulated) {
            return res.status(400).json({ msg: 'Esta orden no pertenece al simulador' });
        }

        order.creditApplication.status = normalized;
        order.creditApplication.rawStatus = `SIMULATED_${normalized}`;
        order.creditApplication.updatedAt = new Date();
        await order.save();

        const { status } = await resolveOrderStatus(order);
        res.json({ status, isPaid: order.isPaid });
    } catch (error) {
        console.error('[Cuotas] Error en el simulador:', error.message);
        res.status(500).json({ msg: 'Error en el simulador de pagos' });
    }
};

exports._resolveOrderStatus = resolveOrderStatus;
