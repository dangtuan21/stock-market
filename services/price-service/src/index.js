'use strict';
process.env.OTEL_SERVICE_NAME ??= 'price-service';
require('@stock-market/shared/tracing'); // must run before express is loaded

const { createApp } = require('./app');

const port = Number(process.env.PORT || 3002);
const { app, logger } = createApp();
app.listen(port, () => logger.info({ port }, 'price-service listening'));
