const axios = require('axios');
const crypto = require('crypto');
const Order = require('../models/Order');

// Configuración de URLs para producción
const WOMPI_API_URL = process.env.WOMPI_API_URL || 'https://production.wompi.co/v1';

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

// Función para validar el payload de pago
function validatePaymentData(paymentMethod, order) {
  const errors = [];
  
  // Validar método de pago
  const validMethods = ['CARD', 'NEQUI', 'PSE', 'BANCOLOMBIA_TRANSFER', 'DAVIPLATA'];
  if (!validMethods.includes(paymentMethod.type)) {
    errors.push('Método de pago no soportado');
  }

  // Validaciones específicas para tarjetas
  if (paymentMethod.type === 'CARD') {
    if (!paymentMethod.token || !/^tok_(test|live)_[a-zA-Z0-9_]{16,}$/.test(paymentMethod.token)) {
      errors.push('Token de pago inválido para tarjeta');
    }
    if (paymentMethod.installments && (paymentMethod.installments < 1 || paymentMethod.installments > 36)) {
      errors.push('Número de cuotas inválido');
    }
  }

  // Validar datos del cliente
  if (!order.customerInfo.email || !/^\S+@\S+\.\S+$/.test(order.customerInfo.email)) {
    errors.push('Email del cliente inválido');
  }

  if (!order.customerInfo.phone || !/^\d{10,12}$/.test(order.customerInfo.phone.replace(/\D/g, ''))) {
    errors.push('Teléfono debe tener entre 10 y 12 dígitos');
  }

  if (!order.customerInfo.legal_id || !/^\d{6,12}$/.test(order.customerInfo.legal_id)) {
    errors.push('Documento debe tener entre 6 y 12 dígitos');
  }

  return errors;
}

// Función para generar firma de integridad
function generateWompiSignature(reference, amount, currency) {
  const secret = process.env.WOMPI_INTEGRITY_SECRET;
  if (!secret) throw new Error('WOMPI_INTEGRITY_SECRET no configurado');
  
  const data = `${reference}${amount}${currency}${secret}`;
  return crypto.createHash('sha256').update(data).digest('hex');
}

exports.createPayment = async (req, res) => {
  try {
    const { orderId, paymentMethod } = req.body;
    
    // Validar datos de entrada
    if (!orderId || !paymentMethod || !paymentMethod.type) {
      return res.status(400).json({
        success: false,
        error: 'Datos de pago incompletos'
      });
    }

    const order = await Order.findById(orderId).populate('user');
    if (!order) {
      return res.status(404).json({ 
        success: false,
        error: 'Orden no encontrada' 
      });
    }

    // Validar datos del pago
    const validationErrors = validatePaymentData(paymentMethod, order);
    if (validationErrors.length > 0) {
      return res.status(400).json({
        success: false,
        errors: validationErrors
      });
    }

    // Obtener acceptance token dinámicamente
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

    // Preparar datos para Wompi
    const amountInCents = Math.round(order.total * 100);
    const reference = `ORD-${order._id}-${Date.now()}`;
    const phoneNumber = order.customerInfo.phone.replace(/\D/g, '');
    
    const transactionData = {
      amount_in_cents: amountInCents,
      currency: 'COP',
      customer_email: order.customerInfo.email.toLowerCase().trim(),
      payment_method: {
        type: paymentMethod.type,
        installments: paymentMethod.installments || 1,
        token: paymentMethod.token?.trim(),
        payment_source_id: null
      },
      reference: reference,
      redirect_url: `${process.env.FRONTEND_URL}/order/${order._id}`,
      customer_data: {
        full_name: order.customerInfo.name.trim(),
        phone_number: phoneNumber.startsWith('57') ? phoneNumber : '57' + phoneNumber, // Asegurar código de país
        email: order.customerInfo.email.toLowerCase().trim(),
        legal_id: order.customerInfo.legal_id.toString(),
        legal_id_type: order.customerInfo.legal_id_type || 'CC'
      },
      acceptance_token: acceptance_token,
      signature: generateWompiSignature(reference, amountInCents, 'COP')
    };

    // Log seguro (sin información sensible)
    console.log('Enviando transacción a Wompi:', {
      amount_in_cents: transactionData.amount_in_cents,
      currency: transactionData.currency,
      reference: transactionData.reference,
      payment_method_type: transactionData.payment_method.type
    });

    // Crear transacción en Wompi
    const response = await axios.post(
      `${WOMPI_API_URL}/transactions`,
      transactionData, 
      {
        headers: {
          'Authorization': `Bearer ${process.env.WOMPI_PRIVATE_KEY}`,
          'Content-Type': 'application/json'
        },
        timeout: 15000
      }
    );

    // Validar respuesta de Wompi
    if (!response.data?.data?.id) {
      throw new Error('Respuesta inválida de Wompi');
    }

    // Actualizar orden
    order.paymentDetails = {
      wompiId: response.data.data.id,
      status: response.data.data.status,
      paymentMethod: paymentMethod.type,
      reference: transactionData.reference,
      paymentLink: response.data.data.payment_link || response.data.data.redirect_url,
      amount_in_cents: transactionData.amount_in_cents,
      currency: transactionData.currency,
      customer_email: transactionData.customer_email,
      paymentData: {
        type: transactionData.payment_method.type,
        installments: transactionData.payment_method.installments,
        token: '***REDACTED***'
      },
      createdAt: new Date()
    };
    
    order.paymentStatus = 'pending';
    await order.save();

    res.json({ 
      success: true,
      transaction: response.data.data,
      paymentLink: response.data.data.payment_link || response.data.data.redirect_url
    });

  } catch (error) {
    console.error('Error en pago Wompi:', {
      message: error.message,
      response: error.response?.data,
      status: error.response?.status
    });

    let errorDetails = 'Error al procesar pago';
    const wompiError = error.response?.data?.error;
    
    if (wompiError?.messages) {
      errorDetails = Object.entries(wompiError.messages)
        .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : value}`)
        .join('; ');
    } else if (wompiError?.message) {
      errorDetails = wompiError.message;
    } else if (error.response?.data?.details) {
      errorDetails = error.response.data.details.join(', ');
    }

    res.status(error.response?.status || 500).json({ 
      success: false,
      error: errorDetails,
      details: process.env.NODE_ENV === 'development' ? error.response?.data : undefined
    });
  }
};

exports.handleWebhook = async (req, res) => {
  try {
    const event = req.body;
    const signature = req.headers['x-signature'];
    
    // Validar firma del webhook
    if (!process.env.WOMPI_EVENT_SECRET) {
      console.error('WOMPI_EVENT_SECRET no configurado');
      return res.status(500).send('Configuración incompleta');
    }

    const expectedSignature = crypto
      .createHmac('sha256', process.env.WOMPI_EVENT_SECRET)
      .update(JSON.stringify(req.body))
      .digest('hex');
    
    if (signature !== expectedSignature) {
      console.warn('Intento de webhook no autorizado - Firma inválida');
      return res.status(403).send('Firma inválida');
    }

    // Procesar evento
    const transaction = event.data.transaction;
    console.log('Webhook recibido:', {
      event: event.event,
      transaction_id: transaction.id,
      status: transaction.status,
      reference: transaction.reference
    });

    const order = await Order.findOne({ 
      'paymentDetails.reference': transaction.reference 
    });

    if (!order) {
      console.warn('Orden no encontrada para referencia:', transaction.reference);
      return res.status(404).send('Orden no encontrada');
    }

    // Actualizar estado del pago
    order.paymentDetails.status = transaction.status;
    order.paymentDetails.processedAt = new Date();
    order.paymentDetails.transactionResponse = transaction;
    
    if (transaction.status === 'APPROVED') {
      order.status = 'processing';
      order.paymentStatus = 'completed';
      order.paymentDetails.receiptUrl = transaction.receipt_url || transaction.payment_link;
      order.paymentDetails.approvedAt = new Date();
    } else if (transaction.status === 'DECLINED') {
      order.status = 'cancelled';
      order.paymentStatus = 'failed';
      order.paymentDetails.failedAt = new Date();
    } else if (transaction.status === 'VOIDED') {
      order.status = 'cancelled';
      order.paymentStatus = 'refunded';
      order.paymentDetails.refundedAt = new Date();
    } else if (transaction.status === 'PENDING') {
      order.paymentStatus = 'pending';
    }
    
    await order.save();
    
    // Log de la actualización
    console.log('Orden actualizada:', {
      orderId: order._id,
      reference: transaction.reference,
      newStatus: order.status,
      paymentStatus: order.paymentStatus
    });

    res.status(200).send('OK');

  } catch (error) {
    console.error('Error en webhook Wompi:', error);
    res.status(500).send('Error processing webhook');
  }
};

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

    res.json({
      success: true,
      transaction: response.data.data
    });

  } catch (error) {
    console.error('Error verificando estado:', {
      message: error.message,
      response: error.response?.data,
      status: error.response?.status
    });

    res.status(error.response?.status || 500).json({
      success: false,
      error: 'Error al verificar estado de pago',
      details: process.env.NODE_ENV === 'development' ? error.response?.data : undefined
    });
  }
};

// Nueva función para verificar estado por referencia de orden
exports.checkPaymentStatusByOrder = async (req, res) => {
  try {
    const { orderId } = req.params;
    
    if (!orderId) {
      return res.status(400).json({
        success: false,
        error: 'Se requiere ID de orden'
      });
    }

    const order = await Order.findById(orderId);
    if (!order || !order.paymentDetails?.wompiId) {
      return res.status(404).json({
        success: false,
        error: 'Orden o transacción no encontrada'
      });
    }

    const response = await axios.get(
      `${WOMPI_API_URL}/transactions/${order.paymentDetails.wompiId}`,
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

    // Actualizar estado local si es necesario
    const transaction = response.data.data;
    if (order.paymentDetails.status !== transaction.status) {
      order.paymentDetails.status = transaction.status;
      await order.save();
    }

    res.json({
      success: true,
      transaction: response.data.data,
      orderStatus: order.status,
      paymentStatus: order.paymentStatus
    });

  } catch (error) {
    console.error('Error verificando estado por orden:', error);
    res.status(500).json({
      success: false,
      error: 'Error al verificar estado de pago'
    });
  }
};