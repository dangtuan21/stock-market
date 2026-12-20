'use strict';
process.env.OTEL_SERVICE_NAME ??= 'volume-service';
require('@stock-market/shared/tracing'); // must run before express is loaded

const { createApp } = require('./app');

const port = Number(process.env.PORT || 3001);
createApp().then(({ app, logger }) => {
  app.listen(port, () => logger.info({ port, priceServiceUrl: process.env.PRICE_SERVICE_URL }, 'volume-service listening'));
});
