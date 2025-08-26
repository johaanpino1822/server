const express = require('express');
const router = express.Router();
const {
  processWompiPayment,
  handleWompiWebhook,
  checkPaymentStatus,
  checkPaymentStatusByOrder
} = require('../controllers/payment.Controller');
const { protect } = require('../middleware/authmiddleware');

// Ruta para iniciar pago con Wompi (protegida)
router.post('/wompi', protect, processWompiPayment);

// Ruta para verificar estado de transacción por ID (protegida)
router.get('/wompi/status/:transactionId', protect, checkPaymentStatus);

// Ruta para verificar estado de transacción por ID de orden (protegida)
router.get('/wompi/order-status/:orderId', protect, checkPaymentStatusByOrder);

// Webhook para recibir actualizaciones de Wompi (sin autenticación)
router.post('/wompi/webhook', express.raw({ type: 'application/json' }), handleWompiWebhook);

// Ruta de salud para webhook (para testing)
router.get('/wompi/webhook/health', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Webhook endpoint is active',
    timestamp: new Date().toISOString()
  });
});

module.exports = router;