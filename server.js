require('dotenv').config();

const express = require('express');
const { createProxyMiddleware } = require('http-proxy-middleware');
const Consul = require('consul');
const pino = require('pino');

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport: {
    target: 'pino-loki',
    options: {
      host: process.env.LOKI_HOST || 'http://localhost:3100',
      basicAuth: process.env.LOKI_USER
        ? { username: process.env.LOKI_USER, password: process.env.LOKI_PASSWORD }
        : undefined,
      labels: { app: 'gateway' },
      batching: true,
      interval: 5,
    },
  },
});

const consul = new Consul({
  host: process.env.CONSUL_HOST || '127.0.0.1',
  port: process.env.CONSUL_PORT || '8500',
});

// Look up a healthy instance of `serviceName` in Consul and pick one at random.
async function resolveTarget(serviceName) {
  const instances = await consul.health.service({ service: serviceName, passing: true });

  if (!instances.length) {
    throw new Error(`No healthy instances registered for service "${serviceName}"`);
  }

  const { Service, Node } = instances[Math.floor(Math.random() * instances.length)];
  const address = Service.Address || Node.Address;
  return `http://${address}:${Service.Port}`;
}

// Proxy `pathPrefix` to whatever Consul resolves `serviceName` to, relaying the
// caller's Authorization header (JWT) straight through to the downstream service.
function serviceProxy(serviceName, pathPrefix) {
  return createProxyMiddleware({
    changeOrigin: true,
    pathRewrite: { [`^${pathPrefix}`]: '' },
    router: async (req) => {
      try {
        return await resolveTarget(serviceName);
      } catch (err) {
        logger.error({ err, service: serviceName, path: req.originalUrl }, 'service discovery failed');
        throw err;
      }
    },
    onProxyReq: (proxyReq, req) => {
      if (req.headers.authorization) {
        proxyReq.setHeader('Authorization', req.headers.authorization);
      }
    },
    onError: (err, req, res) => {
      logger.error({ err, service: serviceName, path: req.originalUrl }, 'proxy error');
      res.status(502).json({ error: 'Bad gateway', service: serviceName });
    },
  });
}

const app = express();

// NOTE: no express.json()/body-parser here — parsing the body would consume
// the request stream before the proxy can pipe it through, breaking POST/PUT.

app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.use('/auth', serviceProxy('auth-service', '/auth'));
app.use('/league', serviceProxy('league-service', '/league'));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => logger.info({ port: PORT }, 'gateway listening'));
