'use strict';
process.env.OTEL_SERVICE_NAME ??= 'file-service';
require('@stock-market/shared/tracing'); // must run before express is loaded

const { createApp } = require('./app');

const port = Number(process.env.PORT || 3003);
createApp().then(({ app, logger, worker }) => {
  app.listen(port, () => logger.info({ port }, 'file-service listening'));
  worker.start();
});
