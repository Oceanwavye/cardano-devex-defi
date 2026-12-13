// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { LegacyVaultContract } from "cardano-devex-defi-off-chain";
//
// Node-only helpers (reading configuration from the environment, building a
// wallet from environment variables) live behind the
// "cardano-devex-defi-off-chain/node" subpath so they never reach a browser
// bundle.
export * from "./contract.js";
