import { createRequire } from 'node:module';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { buildInfo } from './config/buildInfo.js';
import CommonsController from './controllers/commonsController.js';
import { buildOpenApiDocument, registerSwagger } from './docs/openApi.js';
import { registerMcp } from './mcp/index.js';
import { mcpOriginGuard } from './mcp/server.js';
import { apiErrorHandler, headerInjector, i18n, rateLimiter } from './middlewares/index.js';
import router from './routes/router.js';
import Logger from './utils/Logger.js';
const require = createRequire(import.meta.url);
const { version } = require('../package.json');
const swaggerDocument = await buildOpenApiDocument(version);

const app = express();
if (process.env.NODE_ENV == "development") {
  registerSwagger(app, swaggerDocument);

}

app.use(rateLimiter(app));
app.use('/mcp', mcpOriginGuard);
app.use(cors());
app.use(helmet());
app.use(i18n.middleware());
app.use(headerInjector);

// payload size exception for /user/restore endpoint, read only for a signed-in user
app.use('/user/restore', async (req, _res, next) => {
  try {
    await CommonsController.checkAuthSessionValidity(req, false);
    next();
  } catch (err) {
    next(err);
  }
});
app.use('/user/restore', express.json({ limit: '100mb' }));
app.use(
  '/user/restore',
  express.urlencoded({
    extended: true,
    limit: '100mb',
  })
);
// set global json setup
app.use('/', express.json());
app.use(
  '/',
  express.urlencoded({
    extended: true,
  })
);

app.get('/', (request, response) => {
  response.json({ info: 'MyFin API', ...buildInfo });
});

router(app);
registerMcp(app);
app.use(apiErrorHandler);

export default app;
