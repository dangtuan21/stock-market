'use strict';
process.env.OTEL_SERVICE_NAME ??= 'stock-facade';
require('@stock-market/shared/tracing'); // must run before express is loaded

const { createApp } = require('./app');

const port = Number(process.env.PORT || 3000);
const { app, logger } = createApp();
app.listen(port, () => logger.info({ port }, `stock-facade listening on http://localhost:${port}`));
