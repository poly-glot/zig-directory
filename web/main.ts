import { staticFiles } from "fresh";
import { type State } from "./utils.ts";
import { accessLog } from "./lib/access-log.ts";
import { bodyLimit } from "./lib/body-limit.ts";
import { warmSearchModels } from "./lib/embedder.ts";
import { PublicApp } from "./lib/public-app.ts";
import { securityHeaders } from "./lib/security-headers.ts";

export const app = new PublicApp<State>();

app.use(accessLog);
app.use(securityHeaders);
app.use(bodyLimit);
app.use(staticFiles());
app.fsRoutes();

warmSearchModels();
