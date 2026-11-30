const crypto = require('crypto');
const Order = require('../models/Order');
const { markOrderAsPaid } = require('../utils/orderFulfillment');

const wompiController = {};

/** Wompi decide el ambiente por el prefijo de las llaves. */
const wompiApiUrl = () => {
    const key = process.env.WOMPI_PRIVATE_KEY || process.env.WOMPI_PUBLIC_KEY || '';
    return /_test_/.test(key)
        ? 'https://sandbox.wompi.co/v1/transactions'
        : 'https://production.wompi.co/v1/transactions';
};

/**
 * Consultar transacciones exige la LLAVE PRIVADA.
 *
 * Wompi retiro el acceso de lectura a la llave publica: las consultas hechas
 * con `pub_*` responden 404, igual que si la transaccion no existiera. Este
 * backend las hacia con la publica, asi que la verificacion al volver del
 * widget fallaba siempre y el fallo se veia como «transaccion no encontrada».
 */
const wompiAuthHeader = () => {
    const privateKey = (process.env.WOMPI_PRIVATE_KEY || '').trim();
    if (!privateKey) {
        throw new Error(
            'WOMPI_PRIVATE_KEY sin configurar: sin ella no se puede consultar el estado real de un pago'
        );
    }
    return { Authorization: `Bearer ${privateKey}` };
};

/**
 * Pide a Wompi una transaccion por su id. Devuelve el objeto o null.
 * Se usa para no creerle al navegador cuando dice que un pago fue aprobado.
 */
const fetchTransactionById = async (transactionId) => {
    const response = await fetch(`${wompiApiUrl()}/${transactionId}`, {
        method: 'GET',
        headers: wompiAuthHeader(),
    });
    if (!response.ok) return null;
    const body = await response.json();
    return body?.data || null;
};

/** Transacciones de una referencia (el id de nuestra orden). Lista, puede ir vacia. */
const fetchTransactionsByReference = async (reference) => {
    const response = await fetch(`${wompiApiUrl()}?reference=${encodeURIComponent(reference)}`, {
        method: 'GET',
        headers: wompiAuthHeader(),
    });
    if (!response.ok) {
        throw new Error(`Wompi respondio ${response.status} al consultar la referencia`);
    }
    const body = await response.json();
    return body?.data || [];
};

wompiController.fetchTransactionById = fetchTransactionById;

/**
 * Firma de integridad que exige el widget de Wompi.
 * Firma = SHA256(referencia + montoEnCentavos + moneda + secretoDeIntegridad)
 */
wompiController.generateSignature = async (req, res) => {
    try {
        const { orderId, amount } = req.body;

        if (!orderId || !amount) {
            return res.status(400).json({ msg: 'Se requieren el id de la orden y el monto' });
        }

        const integritySecret = process.env.WOMPI_INTEGRITY_SECRET;
        const publicKey = process.env.WOMPI_PUBLIC_KEY;

        if (!integritySecret || !publicKey) {
            console.error('WOMPI_INTEGRITY_SECRET o WOMPI_PUBLIC_KEY sin configurar');
            return res.status(500).json({ msg: 'Error de configuracion del servidor' });
        }

        const secretToUse = integritySecret.replace(/['"]+/g, '').trim();
        const currency = 'COP';
        const amountInCents = Math.round(Number(amount) * 100);
        const reference = orderId.toString();

        const signature = crypto
            .createHash('sha256')
            .update(`${reference}${amountInCents}${currency}${secretToUse}`)
            .digest('hex');

        res.json({ signature, reference, amountInCents, currency, publicKey });
    } catch (error) {
        console.error('Error generando la firma de Wompi:', error);
        res.status(500).json({ msg: 'Error generando la firma', error: error.message });
    }
};

/**
 * Webhook de Wompi. Valida el checksum HMAC y confirma la orden.
 */
wompiController.handleWebhook = async (req, res) => {
    try {
        const { event, data, signature, timestamp } = req.body;

        if (event !== 'transaction.updated') {
            return res.sendStatus(200);
        }

        const transaction = data.transaction;
        const eventsSecret = process.env.WOMPI_EVENTS_SECRET;

        if (!eventsSecret) {
            console.error('WOMPI_EVENTS_SECRET sin definir');
            return res.sendStatus(500);
        }

        const getNestedValue = (obj, path) =>
            path.split('.').reduce((acc, part) => acc && acc[part], obj);

        // ESTE ERA EL FALLO QUE DEJABA SIN CONFIRMAR TODOS LOS PAGOS DE WOMPI.
        //
        // La firma de Wompi se calcula concatenando, EN ESTE ORDEN:
        //   valores de signature.properties  +  timestamp del evento  +  secreto
        //
        // Aqui faltaba el `timestamp`, asi que el hash nunca coincidia, el
        // webhook respondia 400 y Wompi lo daba por no entregado. Wompi solo
        // reintenta 3 veces en 24 h (a los 30 min, a las 3 h y a las 24 h), asi
        // que despues de eso el pago se perdia para nosotros: ni correo, ni
        // descuento de stock, ni venta en el Panel. Como los pagos por PSE,
        // Nequi y Bancolombia sacan al cliente del sitio, el webhook es el
        // UNICO aviso que llega en esos casos.
        let concatenationString = '';
        (signature.properties || []).forEach((prop) => {
            concatenationString += getNestedValue(data, prop);
        });
        concatenationString += String(timestamp ?? '');
        concatenationString += eventsSecret.trim();

        const expectedChecksum = crypto
            .createHash('sha256')
            .update(concatenationString)
            .digest('hex');

        // La documentacion muestra el hash en mayusculas y crypto lo da en
        // minusculas; comparar tal cual rechazaria firmas buenas.
        const recibido = String(signature.checksum || req.get('X-Event-Checksum') || '').toLowerCase();

        if (recibido !== expectedChecksum.toLowerCase()) {
            console.error('[WOMPI] Firma de webhook invalida (la orden NO se confirma)');
            return res.sendStatus(400);
        }

        const orderId = transaction.reference;
        const status = transaction.status;
        console.log(`[WOMPI] Webhook: orden ${orderId} en estado ${status}`);

        const order = await Order.findById(orderId);
        if (!order) {
            console.error('[WOMPI] Orden no encontrada:', orderId);
            return res.sendStatus(200);
        }

        if (status === 'APPROVED') {
            // Mismo camino que usan Addi y Sistecredito: descuenta stock, manda
            // correos y reporta la venta al panel. Antes el webhook hacia solo
            // una parte y la venta no llegaba a contabilidad.
            await markOrderAsPaid(order, {
                method: 'WOMPI',
                transactionId: transaction.id,
                rawStatus: status,
                customerEmail: transaction.customer_email || transaction.customer_data?.email,
            });
        }

        res.sendStatus(200);
    } catch (error) {
        console.error('[WOMPI] Error en el webhook:', error);
        res.sendStatus(500);
    }
};

/**
 * Red de seguridad: busca ordenes de Wompi sin pagar y le pregunta a Wompi que
 * paso de verdad con cada una.
 *
 * Hace falta porque el aviso de Wompi caduca: solo reintenta 3 veces en 24 h.
 * Si el servidor estuvo caido, o si la firma se rechazo (como pasaba hasta
 * ahora), ese pago no vuelve solo. Esto lo recupera.
 *
 * @route POST /api/payments/wompi/reconcile
 * @access Secreto compartido (x-sync-secret), igual que la conciliacion de
 *         creditos: no es una ruta para el navegador.
 */
wompiController.reconcilePending = async (req, res) => {
    const secret = req.headers['x-sync-secret'];
    if (!process.env.SYNC_SECRET || secret !== process.env.SYNC_SECRET) {
        return res.status(401).json({ msg: 'Secreto de conciliacion invalido' });
    }

    // Por defecto NO escribe nada: primero se mira, despues se confirma.
    const aplicar = String(req.query.apply || req.body?.apply || '') === '1';
    const dias = Math.min(365, Math.max(1, Number(req.query.days || req.body?.days) || 120));
    const limite = Math.min(200, Math.max(1, Number(req.query.limit || req.body?.limit) || 50));

    // A partir de cuantos dias se considera que la orden es vieja y no se le
    // escribe al cliente (al dueño se le avisa siempre).
    const diasSilencio = Math.max(0, Number(req.query.quietAfterDays) || 3);

    try {
        const desde = new Date(Date.now() - dias * 24 * 3600 * 1000);
        const pendientes = await Order.find({
            paymentMethod: 'WOMPI',
            isPaid: false,
            createdAt: { $gte: desde },
        })
            .sort({ createdAt: -1 })
            .limit(limite);

        const revisadas = [];
        let confirmadas = 0;

        for (const order of pendientes) {
            const fila = {
                orderId: String(order._id),
                createdAt: order.createdAt,
                totalPrice: order.totalPrice,
                store: order.store,
                wompi: null,
                accion: 'ninguna',
            };

            try {
                const transacciones = await fetchTransactionsByReference(String(order._id));

                if (transacciones.length === 0) {
                    fila.wompi = 'sin transacciones';
                } else {
                    const aprobada = transacciones.find((t) => t.status === 'APPROVED');
                    fila.wompi = transacciones.map((t) => t.status).join(', ');

                    if (aprobada) {
                        const edadDias = (Date.now() - new Date(order.createdAt).getTime()) / 86400000;
                        const avisarCliente = edadDias <= diasSilencio;

                        if (aplicar) {
                            await markOrderAsPaid(order, {
                                method: 'WOMPI',
                                transactionId: aprobada.id,
                                rawStatus: aprobada.status,
                                customerEmail:
                                    aprobada.customer_email || order.shippingAddress?.email,
                                notifyCustomer: avisarCliente,
                            });
                            confirmadas += 1;
                            fila.accion = avisarCliente
                                ? 'confirmada (avisado cliente y tienda)'
                                : 'confirmada (avisada solo la tienda, orden antigua)';
                        } else {
                            fila.accion = 'se confirmaria';
                        }
                    }
                }
            } catch (error) {
                fila.wompi = `error: ${error.message}`;
            }

            revisadas.push(fila);
        }

        res.json({
            modo: aplicar ? 'aplicado' : 'simulacion (manda apply=1 para confirmar de verdad)',
            diasRevisados: dias,
            ordenesRevisadas: revisadas.length,
            confirmadas,
            detalle: revisadas,
        });
    } catch (error) {
        console.error('[WOMPI] Error conciliando:', error);
        res.status(500).json({ msg: 'Error conciliando pagos de Wompi', error: error.message });
    }
};

/**
 * Confirma la orden a partir de una transaccion consultada a Wompi.
 * El estado viene de la API de Wompi, nunca del navegador.
 */
async function processTransactionData(transaction, res) {
    const orderId = transaction.reference;
    const status = transaction.status;

    if (!/^[0-9a-fA-F]{24}$/.test(String(orderId))) {
        return res.status(400).json({ msg: 'Referencia de transaccion invalida' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
        console.error('[WOMPI] Orden no encontrada localmente para la referencia:', orderId);
        return res.status(404).json({ msg: 'Orden no encontrada' });
    }

    if (status === 'APPROVED' && !order.isPaid) {
        await markOrderAsPaid(order, {
            method: 'WOMPI',
            transactionId: transaction.id,
            rawStatus: status,
            customerEmail: transaction.customer_data?.email || transaction.customer_email,
        });
    }

    res.json({ status, orderId, isPaid: order.isPaid });
}

/**
 * Verificar transaccion por id de Wompi (regreso del widget).
 * @route GET /api/payments/verify/:id
 */
wompiController.verifyTransaction = async (req, res) => {
    try {
        const { id } = req.params;
        if (!id) return res.status(400).json({ msg: 'Se requiere el id de la transaccion' });

        const response = await fetch(`${wompiApiUrl()}/${id}`, {
            method: 'GET',
            headers: wompiAuthHeader(),
        });

        if (!response.ok) {
            throw new Error(`Transaccion no encontrada o error de API: ${response.status}`);
        }

        const data = await response.json();
        return await processTransactionData(data.data, res);
    } catch (error) {
        console.error('[WOMPI] Error verificando la transaccion:', error);
        res.status(500).json({ msg: 'Error verificando la transaccion' });
    }
};

/**
 * Respaldo: buscar la transaccion por referencia cuando el widget no devolvio
 * el transactionId.
 * @route GET /api/payments/verify-by-reference/:orderId
 */
wompiController.verifyTransactionByReference = async (req, res) => {
    const { orderId } = req.params;

    /** Ultimo recurso: responder con lo que ya sabe la base de datos. */
    const answerFromDatabase = async () => {
        const order = await Order.findById(orderId);
        if (!order) return res.status(404).json({ msg: 'Orden no encontrada' });
        return res.json({
            status: order.isPaid ? 'APPROVED' : 'PENDING',
            orderId,
            isPaid: order.isPaid,
        });
    };

    try {
        if (!orderId) return res.status(400).json({ msg: 'Se requiere el id de la orden' });

        const response = await fetch(`${wompiApiUrl()}?reference=${encodeURIComponent(orderId)}`, {
            method: 'GET',
            headers: wompiAuthHeader(),
        });

        if (!response.ok) return await answerFromDatabase();

        const data = await response.json();
        const transactions = data.data;

        if (!transactions || transactions.length === 0) return await answerFromDatabase();

        const latestTx = transactions.find((t) => t.status === 'APPROVED') || transactions[0];
        return await processTransactionData(latestTx, res);
    } catch (error) {
        console.error('[WOMPI] Error verificando por referencia:', error);
        try {
            return await answerFromDatabase();
        } catch (dbErr) {
            return res.status(500).json({ msg: 'Error verificando la transaccion por referencia' });
        }
    }
};

module.exports = wompiController;
