// Lambda entry point (handler = lambda.handler): API Gateway HTTP events -> Express app.
const serverless = require('serverless-http');
const app = require('./src/app');

module.exports.handler = serverless(app);
