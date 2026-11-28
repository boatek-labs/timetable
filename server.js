require("dotenv").config();
const app = require("./api/index");
const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`ClassTime listening on http://localhost:${port}`));