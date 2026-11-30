import { writeFileSync } from "node:fs";
import { configSchemaJson } from "../dist/schema.js";

writeFileSync(new URL("../config.schema.json", import.meta.url), configSchemaJson());
