import { takeSecrets } from "./secrets.ts";
import { createApp } from "./server.ts";

const host = process.env.HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? 8080);
const app = createApp({ secrets: takeSecrets(), workRoot: "var/work" });

app.listen(port, host, () => console.log(`Агент слушает http://${host}:${port}`));
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.close(() => process.exit(0));
    app.closeAllConnections();
  });
}
