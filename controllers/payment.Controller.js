const axios = require('axios');
const crypto = require('crypto');
const Order = require('../models/Order');

// Configuración de Wompi para producción
const WOMPI_API_URL = process.env.WOMPI_API_URL || 'https://production.wompi.co/v1';
const WOMPI_ENDPOINT = `${WOMPI_API_URL}/transactions`;

// Función para obtener el token de aceptación dinámicamente
async function getAcceptanceToken(retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const response = await axios.get(
        `${WOMPI_API_URL.replace('/v1', '')}/merchants/${process.env.WOMPI_PUBLIC_KEY}`,
        {
          timeout: 5000,
          headers: {
            'Authorization': `Bearer ${process.env.WOMPI_PRIVATE_KEY}`
          }
        }
      );
      
      if (response.data?.data?.presigned_acceptance?.acceptance_token) {
        return response.data.data.presigned_acceptance.acceptance_token;
      }
    } catch (error) {
      console.error(`Intento ${i + 1} - Error obteniendo acceptance token:`, error.message);
      if (i === retries - 1) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * (i + 1)));
    }
  }
  throw new Error('No se pudo obtener el token de aceptación después de varios intentos');
}

// Función para generar firma de integridad
function generateWompiSignature(reference, amount, currency) {
  const secret = process.env.WOMPI_INTEGRITY_SECRET;
  if (!secret) throw new Error('WOMPI_INTEGRITY_SECRET no configurado');
  
  const data = `${reference}${amount}${currency}${secret}`;
  return crypto.createHash('sha256').update(data).digest('hex');
}

// Función para validar firma de webhook
function validateWompiSignature(signature, payload, secret) {
  if (!secret) {
    console.error('WOMPI_EVENT_SECRET no configurado');
    return false;
  }
  
  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(JSON.stringify(payload))
    .digest('hex');
  
  return signature === expectedSignature;
}

exports.processWompiPayment = async (req, res) => {
  try {
    const { orderId, amountInCents, customerEmail, redirectUrl, paymentMethod = {} } = req.body;

    // 1. Verificar que la orden exista
    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ 
        success: false,
        error: 'Orden no encontrada' 
      });
    }

    // 2. Obtener acceptance token dinámicamente
    let acceptance_token;
    try {
      acceptance_token = await getAcceptanceToken();
    } catch (error) {
      console.error('Error obteniendo acceptance token:', error);
      return res.status(500).json({
        success: false,
        error: 'Error interno del servidor al configurar el pago'
      });
    }

    // 3. Preparar datos para Wompi con firma de integridad
    const reference = `ORD_${orderId}_${Date.now()}`;
    
    const wompiRequest = {
      amount_in_cents: amountInCents,
      currency: 'COP',
      customer_email: customerEmail,
      payment_method: {
        type: paymentMethod.type || 'CARD',
        installments: paymentMethod.installments || 1,
        token: paymentMethod.token,
        payment_source_id: paymentMethod.payment_source_id || null
      },
      reference: reference,
      redirect_url: redirectUrl || `${process.env.FRONTEND_URL}/order/${orderId}`,
      customer_data: {
        full_name: order.customerInfo?.name || 'Cliente',
        phone_number: order.customerInfo?.phone ? order.customerInfo.phone.replace(/\D/g, '') : '573000000000',
        email: customerEmail,
        legal_id: order.customerInfo?.legal_id || '00000000',
        legal_id_type: order.customerInfo?.legal_id_type || 'CC'
      },
      metadata: {
        orderId: orderId,
        internalReference: order._id.toString()
      },
      acceptance_token: acceptance_token,
      signature: generateWompiSignature(reference, amountInCents, 'COP')
    };

    // 4. Hacer la petición a Wompi
    const response = await axios.post(WOMPI_ENDPOINT, wompiRequest, {
      headers: {
        'Authorization': `Bearer ${process.env.WOMPI_PRIVATE_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: 15000
    });

    // 5. Validar respuesta de Wompi
    if (!response.data?.data?.id) {
      throw new Error('Respuesta inválida de Wompi');
    }

    // 6. Actualizar la orden con la referencia de pago
    order.paymentReference = response.data.data.id;
    order.paymentDetails = {
      wompiId: response.data.data.id,
      status: response.data.data.status,
      reference: reference,
      paymentMethod: paymentMethod.type || 'CARD',
      amount_in_cents: amountInCents,
      currency: 'COP',
      customer_email: customerEmail,
      paymentLink: response.data.data.redirect_url,
      createdAt: new Date()
    };
    order.paymentStatus = 'pending';
    
    await order.save();

    // 7. Responder con la URL de redirección
    res.json({
      success: true,
      paymentUrl: response.data.data.redirect_url,
      transactionId: response.data.data.id,
      reference: reference
    });

  } catch (error) {
    console.error('Error en Wompi Integration:', {
      message: error.message,
      response: error.response?.data,
      status: error.response?.status,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });

    let errorMessage = 'Error al procesar el pago';
    let errorDetails = null;

    if (error.response?.data?.error) {
      const wompiError = error.response.data.error;
      if (wompiError.messages) {
        errorMessage = Object.entries(wompiError.messages)
          .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : value}`)
          .join('; ');
      } else if (wompiError.message) {
        errorMessage = wompiError.message;
      }
      errorDetails = process.env.NODE_ENV === 'development' ? error.response.data : undefined;
    }

    res.status(error.response?.status || 500).json({
      success: false,
      error: errorMessage,
      details: errorDetails
    });
  }
};

exports.handleWompiWebhook = async (req, res) => {
  try {
    const event = req.body;
    const signature = req.headers['x-signature'];

    // 1. Validar firma del webhook
    if (!validateWompiSignature(signature, event, process.env.WOMPI_EVENT_SECRET)) {
      console.warn('Webhook con firma inválida:', signature);
      return res.status(403).json({ 
        success: false,
        error: 'Firma no válida' 
      });
    }

    console.log('Webhook recibido de Wompi:', {
      event: event.event,
      transaction_id: event.data?.transaction?.id,
      status: event.data?.transaction?.status
    });

    // 2. Procesar diferentes tipos de eventos
    switch (event.event) {
      case 'transaction.updated':
        await processTransactionUpdate(event.data.transaction);
        break;
      
      case 'payment_method.installed':
        console.log('Método de pago instalado:', event.data);
        break;
      
      default:
        console.log('Evento no manejado:', event.event);
    }

    res.status(200).json({ 
      success: true,
      received: true 
    });

  } catch (error) {
    console.error('Error en webhook Wompi:', {
      message: error.message,
      event: req.body,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });

    res.status(500).json({ 
      success: false,
      error: 'Error procesando webhook' 
    });
  }
};

async function processTransactionUpdate(transaction) {
  try {
    console.log('Procesando actualización de transacción:', {
      id: transaction.id,
      status: transaction.status,
      reference: transaction.reference
    });

    // Buscar orden por reference (más confiable que por paymentReference)
    let order;
    if (transaction.reference) {
      order = await Order.findOne({ 
        'paymentDetails.reference': transaction.reference 
      });
    }
    
    // Fallback: buscar por paymentReference (ID de transacción)
    if (!order && transaction.id) {
      order = await Order.findOne({ 
        paymentReference: transaction.id 
      });
    }

    if (!order) {
      console.warn('Orden no encontrada para transacción:', {
        transactionId: transaction.id,
        reference: transaction.reference
      });
      return;
    }

    // Actualizar detalles del pago
    order.paymentDetails.status = transaction.status;
    order.paymentDetails.processedAt = new Date();
    order.paymentDetails.transactionResponse = transaction;

    // Actualizar estado de la orden según el estado del pago
    switch (transaction.status) {
      case 'APPROVED':
        order.paymentStatus = 'completed';
        order.status = 'processing';
        order.paymentDetails.approvedAt = new Date();
        order.paymentDetails.receiptUrl = transaction.receipt_url || transaction.payment_link;
        break;
      
      case 'DECLINED':
        order.paymentStatus = 'failed';
        order.status = 'cancelled';
        order.paymentDetails.failedAt = new Date();
        break;
      
      case 'VOIDED':
        order.paymentStatus = 'refunded';
        order.status = 'cancelled';
        order.paymentDetails.refundedAt = new Date();
        break;
      
      case 'PENDING':
        order.paymentStatus = 'pending';
        break;
      
      case 'EXPIRED':
        order.paymentStatus = 'expired';
        order.status = 'cancelled';
        break;
    }

    await order.save();

    console.log('Orden actualizada exitosamente:', {
      orderId: order._id,
      reference: transaction.reference,
      newStatus: order.status,
      paymentStatus: order.paymentStatus
    });

  } catch (error) {
    console.error('Error procesando actualización de transacción:', {
      message: error.message,
      transaction: transaction,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
    throw error;
  }
}

// Función adicional para verificar estado de transacción
exports.checkPaymentStatus = async (req, res) => {
  try {
    const { transactionId } = req.params;

    if (!transactionId) {
      return res.status(400).json({
        success: false,
        error: 'Se requiere ID de transacción'
      });
    }

    const response = await axios.get(
      `${WOMPI_API_URL}/transactions/${transactionId}`,
      {
        headers: {
          'Authorization': `Bearer ${process.env.WOMPI_PRIVATE_KEY}`
        },
        timeout: 10000
      }
    );

    if (!response.data?.data) {
      throw new Error('Respuesta inválida de Wompi');
    }

    // Actualizar orden local si existe
    const transaction = response.data.data;
    const order = await Order.findOne({ 
      $or: [
        { paymentReference: transactionId },
        { 'paymentDetails.reference': transaction.reference }
      ]
    });

    if (order && order.paymentDetails.status !== transaction.status) {
      await processTransactionUpdate(transaction);
    }

    res.json({
      success: true,
      transaction: response.data.data,
      orderStatus: order ? order.status : null,
      paymentStatus: order ? order.paymentStatus : null
    });

  } catch (error) {
    console.error('Error verificando estado de pago:', {
      message: error.message,
      transactionId: req.params.transactionId
    });

    res.status(error.response?.status || 500).json({
      success: false,
      error: 'Error al verificar estado de pago',
      details: process.env.NODE_ENV === 'development' ? error.response?.data : undefined
    });
  }
};

module.exports = exports;