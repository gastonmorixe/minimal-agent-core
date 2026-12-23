/**
 * Public re-export of src/plugins/loader.ts (`PluginLoader` and its
 * option/result types). The single highest-value module in the `host-kit`
 * construction kit (S34 exports-gap decision): every other `host-kit`
 * collaborator is built around one instance of this class.
 *
 * Also re-exports the plugin root types and `providerRootsOf` from
 * `src/plugins/loader/roots.ts` (S40). The host computes every plugin
 * root and passes them in as data. A host must pass its roots through
 * `gateProjectPlugins` first, so that project plugins need an approval.
 *
 * @module host-public/plugin-loader
 */

export {
  childRegistry,
  DEFAULT_TERMINATE_GRACE_MS,
  terminateAllChildrenGraceful,
} from "../infra/child-registry.ts"
export type { ContractCheckResult } from "../plugins/loader/contract-owners.ts"
export type { PromptRole } from "../plugins/loader/helpers.ts"
export {
  approveProjectPlugins,
  type BlockedProjectPlugins,
  gateProjectPlugins,
  type ProjectPluginsBlockReason,
  type ProjectTrustOptions,
  type ProjectTrustResult,
  projectTrustPath,
  projectTrustValue,
  TRUST_PROJECT_PLUGINS_ENV,
} from "../plugins/loader/project-trust.ts"
export type {
  PromptFragmentSpan,
  PromptProvenance,
  SessionContextSection,
  ToolOwner,
} from "../plugins/loader/prompt-blocks.ts"
export {
  PLUGIN_ROOT_TIERS,
  type PluginRoots,
  type PluginRootTier,
  providerRootsOf,
} from "../plugins/loader/roots.ts"
export * from "../plugins/loader.ts"
export { TEXT_CONTRACTS } from "../plugins/text-contracts.ts"
