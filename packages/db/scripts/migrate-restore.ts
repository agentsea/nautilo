import { resolveMigrationConnectionUrl } from "../src/config/migration-connection";
import { runMigrations } from "../src/utils/ensure-database";

await runMigrations(resolveMigrationConnectionUrl());
