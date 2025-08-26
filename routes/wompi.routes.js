const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const router = express.Router();

// Configuración de URLs para producción
const WOMPI_API_URL = process.env.WOMPI_API_URL || 'https://production.wompi.co/v1';

// Función mejorada para obtener el token de aceptación con reintentos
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

// Función para generar la firma de integridad
function generateSignature(reference, amount, currency) {
  const secret = process.env.WOMPI_INTEGRITY_SECRET;
  if (!secret) {
    throw new Error('WOMPI_INTEGRITY_SECRET no está configurado en las variables de entorno');
  }
  const data = `${reference}${amount}${currency}${secret}`;
  return crypto.createHash('sha256').update(data).digest('hex');
}

// Validación exhaustiva del payload
function validateWompiPayload(payload) {
  const errors = [];
  const requiredFields = [
    'amount_in_cents', 
    'currency', 
    'customer_email',
    'payment_method',
    'reference'
  ];

  // Validación de campos requeridos
  requiredFields.forEach(field => {
    if (!payload[field]) {
      errors.push(`El campo ${field} es requerido`);
    }
  });

  // Validación de tipos y formatos
  if (payload.amount_in_cents) {
    if (typeof payload.amount_in_cents !== 'number' || payload.amount_in_cents < 1000) {
      errors.push('El monto mínimo es $10 COP (1000 centavos)');
    }
  }

  if (payload.currency && payload.currency !== 'COP') {
    errors.push('La moneda debe ser COP (Peso colombiano)');
  }

  if (payload.customer_email && !/^\S+@\S+\.\S+$/.test(payload.customer_email)) {
    errors.push('El email proporcionado no es válido');
  }

  // Validación de payment_method
  if (payload.payment_method) {
    if (typeof payload.payment_method !== 'object') {
      errors.push('El método de pago no tiene el formato correcto');
    } else {
      if (!payload.payment_method.token || !/^tok_(test|live)_[a-zA-Z0-9_]{16,}$/.test(payload.payment_method.token)) {
        errors.push('Token de pago inválido');
      }
      if (payload.payment_method.installments && (typeof payload.payment_method.installments !== 'number' || payload.payment_method.installments < 1)) {
        errors.push('El número de cuotas debe ser al menos 1');
      }
      if (payload.payment_method.type && !['CARD', 'NEQUI', 'PSE', 'BANCOLOMBIA_TRANSFER'].includes(payload.payment_method.type)) {
        errors.push('Método de pago no soportado');
      }
    }
  }

  // Validación de reference
  if (payload.reference && (typeof payload.reference !== 'string' || payload.reference.length < 5)) {
    errors.push('La referencia debe tener al menos 5 caracteres');
  }

  // Validación de customer_data
  if (payload.customer_data) {
    if (typeof payload.customer_data !== 'object') {
      errors.push('Los datos del cliente no tienen el formato correcto');
    } else {
      if (!payload.customer_data.full_name || payload.customer_data.full_name.trim().length < 5) {
        errors.push('Nombre completo debe tener al menos 5 caracteres');
      }
      
      const phoneDigits = payload.customer_data.phone_number ? payload.customer_data.phone_number.replace(/\D/g, '') : '';
      if (!phoneDigits || phoneDigits.length < 10) {
        errors.push('Teléfono debe tener al menos 10 dígitos');
      }
      
      if (!payload.customer_data.legal_id || !/^\d{6,12}$/.test(payload.customer_data.legal_id.toString())) {
        errors.push('Documento debe tener entre 6 y 12 dígitos');
      }
    }
  }

  return errors;
}

// Ruta para crear transacción
router.post('/create-transaction', async (req, res) => {
  try {
    const payload = req.body;

    // Validación exhaustiva del payload
    const validationErrors = validateWompiPayload(payload);
    if (validationErrors.length > 0) {
      return res.status(400).json({
        success: false,
        error: 'Error de validación',
        details: validationErrors
      });
    }

    // Obtener acceptance token dinámicamente con manejo de errores
    let acceptance_token;
    try {
      acceptance_token = await getAcceptanceToken();
    } catch (error) {
      console.error('Error crítico obteniendo acceptance token:', error);
      return res.status(500).json({
        success: false,
        error: 'Error interno del servidor',
        details: 'No se pudo obtener el token de aceptación'
      });
    }

    // Generar firma de integridad
    const signature = generateSignature(
      payload.reference,
      payload.amount_in_cents,
      payload.currency
    );

    // Construcción del payload para Wompi
    const wompiPayload = {
      amount_in_cents: Math.round(payload.amount_in_cents),
      currency: payload.currency,
      customer_email: payload.customer_email.toLowerCase().trim(),
      payment_method: {
        type: payload.payment_method.type,
        installments: payload.payment_method.installments || 1,
        token: payload.payment_method.token?.trim(),
        payment_source_id: payload.payment_method.payment_source_id || null
      },
      reference: payload.reference,
      redirect_url: payload.redirect_url || `${process.env.FRONTEND_URL || 'http://localhost:3000'}/payment/result`,
      customer_data: {
        full_name: payload.customer_data.full_name.trim(),
        phone_number: payload.customer_data.phone_number.replace(/\D/g, ''),
        email: payload.customer_email.toLowerCase().trim(),
        legal_id_type: payload.customer_data.legal_id_type || 'CC',
        legal_id: payload.customer_data.legal_id.toString()
      },
      acceptance_token: acceptance_token,
      signature: signature
    };

    // Asegurar formato correcto del teléfono (57 + 10 dígitos)
    const phoneDigits = wompiPayload.customer_data.phone_number.replace(/\D/g, '');
    if (!phoneDigits.startsWith('57')) {
      wompiPayload.customer_data.phone_number = '57' + phoneDigits;
    } else {
      wompiPayload.customer_data.phone_number = phoneDigits;
    }

    // Configuración de la petición a Wompi
    const config = {
      headers: {
        'Authorization': `Bearer ${process.env.WOMPI_PRIVATE_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: 15000
    };

    // Log seguro de la transacción
    console.log('Creando transacción Wompi:', {
      amount: wompiPayload.amount_in_cents,
      currency: wompiPayload.currency,
      reference: wompiPayload.reference,
      payment_method: wompiPayload.payment_method.type,
      customer_email: wompiPayload.customer_email
    });

    // Envío a Wompi (URL de producción)
    const response = await axios.post(
      `${WOMPI_API_URL}/transactions`,
      wompiPayload,
      config
    );

    // Validación de la respuesta de Wompi
    if (!response.data?.data?.id) {
      throw new Error('Respuesta inválida de Wompi');
    }

    // Respuesta exitosa
    return res.json({
      success: true,
      data: response.data.data,
      paymentUrl: response.data.data.redirect_url || response.data.data.payment_link
    });

  } catch (error) {
    console.error('Error en transacción Wompi:', {
      message: error.message,
      status: error.response?.status,
      data: error.response?.data
    });
    
    let errorMessage = 'Error al procesar el pago';
    let errorDetails = null;

    // Manejo específico de errores 422 (Unprocessable Entity)
    if (error.response?.status === 422) {
      errorMessage = 'Error de validación en Wompi';
      errorDetails = error.response.data?.error?.messages || ['Datos inválidos o firma incorrecta'];
    } else if (error.response?.data?.error) {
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

    // Manejo genérico de errores
    return res.status(error.response?.status || 500).json({
      success: false,
      error: errorMessage,
      details: errorDetails
    });
  }
});

// Ruta para verificar estado de transacción
router.get('/transaction/:id', async (req, res) => {
  try {
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'ID de transacción requerido'
      });
    }

    const response = await axios.get(
      `${WOMPI_API_URL}/transactions/${id}`,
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
      data: response.data.data
    });

  } catch (error) {
    console.error('Error verificando transacción:', error.message);
    
    res.status(error.response?.status || 500).json({
      success: false,
      error: 'Error al verificar la transacción',
      details: process.env.NODE_ENV === 'development' ? error.response?.data : undefined
    });
  }
});

// Ruta para manejar webhooks de Wompi
router.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const signature = req.headers['x-signature'];
    const event = JSON.parse(req.body.toString());

    // Validar firma del webhook
    if (!process.env.WOMPI_EVENT_SECRET) {
      console.error('WOMPI_EVENT_SECRET no configurado');
      return res.status(500).send('Configuración incompleta');
    }

    const expectedSignature = crypto
      .createHmac('sha256', process.env.WOMPI_EVENT_SECRET)
      .update(req.body)
      .digest('hex');

    if (signature !== expectedSignature) {
      console.warn('Webhook con firma inválida recibido');
      return res.status(403).send('Firma inválida');
    }

    console.log('Webhook recibido:', {
      event: event.event,
      transaction_id: event.data?.transaction?.id,
      status: event.data?.transaction?.status
    });

    // Aquí deberías procesar el webhook y actualizar tu base de datos
    // según el estado de la transacción

    res.status(200).send('OK');

  } catch (error) {
    console.error('Error procesando webhook:', error);
    res.status(500).send('Error processing webhook');
  }
});

module.exports = router;