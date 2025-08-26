require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');

const app = express();

// =======================
// 🔧 CORS CONFIG
// =======================
const allowedOrigins = [
  'https://client-ecommerce-mu.vercel.app',
  'http://localhost:3000'
];

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (allowedOrigins.includes(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
  }

  res.header(
    'Access-Control-Allow-Methods',
    'GET, POST, PUT, DELETE, OPTIONS, PATCH'
  );
  res.header(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, x-auth-token, Accept, Origin, X-Requested-With'
  );
  res.header('Access-Control-Expose-Headers', 'x-auth-token');
  res.header('Access-Control-Allow-Credentials', 'true');
  res.header('Access-Control-Max-Age', '86400');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }

  next();
});

// =======================
// Middlewares básicos
// =======================
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// =======================
// MongoDB
// =======================
const connectToMongoDB = async () => {
  try {
    if (!process.env.MONGODB_URI) {
      console.log('⚠️  MONGODB_URI no configurada');
      return;
    }

    console.log('🔗 Conectando a MongoDB...');
    await mongoose.connect(process.env.MONGODB_URI, {
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 30000,
    });

    console.log('✅ Conectado a MongoDB');
  } catch (error) {
    console.error('❌ Error de MongoDB:', error.message);
  }
};

mongoose.connection.on('disconnected', () => {
  console.log('⚠️  MongoDB desconectado');
});
mongoose.connection.on('error', (err) => {
  console.error('❌ Error de MongoDB:', err.message);
});

// =======================
// Rutas esenciales
// =======================
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    database: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
    timestamp: new Date().toISOString(),
  });
});

app.get('/test-cors', (req, res) => {
  res.json({
    success: true,
    message: 'CORS funcionando correctamente',
    origin: req.headers.origin,
    timestamp: new Date().toISOString(),
  });
});

app.get('/', (req, res) => {
  res.json({
    success: true,
    message: 'API de Ecommerce funcionando',
    version: '1.0.0',
    endpoints: {
      health: '/health',
      testCors: '/test-cors',
      products: '/api/products',
    },
  });
});

// =======================
// Rutas de la app
// =======================
const loadRoutes = () => {
  const routes = [
    { path: './routes/products.routes', base: '/api/products' },
    { path: './routes/orders.routes', base: '/api/orders' },
    { path: './routes/users.routes', base: '/api/users' },
    { path: './routes/admin.routes', base: '/api/admin' },
    { path: './routes/wompi.routes', base: '/api/wompi' },
    { path: './routes/payment.routes', base: '/api/payments' },
  ];

  routes.forEach(({ path: routePath, base }) => {
    try {
      require.resolve(routePath);
      const route = require(routePath);
      app.use(base, route);
      console.log(`✅ Ruta cargada: ${base}`);
    } catch (err) {
      console.warn(`⚠️  Ruta no encontrada: ${routePath}`);
      app.use(base, (req, res) => {
        res.status(501).json({
          success: false,
          message: `Endpoint ${base} no implementado`,
          error: err.message,
        });
      });
    }
  });
};

// =======================
// Fallback demo products
// =======================
app.get('/api/products/example', (req, res) => {
  res.json({
    success: true,
    data: [
      { id: 1, name: "Producto Demo 1", price: 100, description: "Producto de ejemplo" },
      { id: 2, name: "Producto Demo 2", price: 200, description: "Producto de ejemplo" },
    ],
  });
});

// =======================
// Manejo de errores
// =======================
app.use('*', (req, res) => {
  res.status(404).json({
    success: false,
    message: `Ruta no encontrada: ${req.originalUrl}`,
  });
});

app.use((err, req, res, next) => {
  console.error('❌ Error:', err.message);

  res.status(500).json({
    success: false,
    message: 'Error interno del servidor',
    ...(process.env.NODE_ENV !== 'production' && { error: err.message }),
  });
});

// =======================
// Inicialización
// =======================
const startServer = async () => {
  try {
    console.log('🚀 Iniciando servidor...');
    console.log('🌍 Ambiente:', process.env.NODE_ENV || 'development');

    await connectToMongoDB();
    loadRoutes();

    if (require.main === module) {
      const PORT = process.env.PORT || 5000;
      app.listen(PORT, () => {
        console.log(`✅ Servidor en puerto ${PORT}`);
      });
    }
  } catch (error) {
    console.error('❌ Error al iniciar servidor:', error);
  }
};

startServer();

// Export para Vercel
module.exports = app;
