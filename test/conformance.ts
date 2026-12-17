import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// A missing gateway checkout is a broken fixture, not an optional capability.
const host = process.env.PA_TEST_HOST;
const override = process.env.PA_CONFORMANCE_SUITE;
export const suite = override ? pathToFileURL(resolve(override))
  : host ? pathToFileURL(resolve(host, "packages/conformance/src/index.ts"))
  : new URL("../gateway/packages/conformance/src/index.ts", import.meta.url);
