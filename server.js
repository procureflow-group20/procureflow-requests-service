// Local development: same Express app on your PC (npm run dev).
require('dotenv').config();
const app = require('./src/app');

const port = Number(process.env.PORT || 3001);
app.listen(port, () => console.log(`requests-service listening on http://localhost:${port}`));
