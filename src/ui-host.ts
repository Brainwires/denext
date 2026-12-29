/**
 * The bundler-free core internals `@denext/ui` is built on: project config/compose/JSON edits,
 * scaffolding and artifact generation, plugin catalog and install helpers, JSR client, signing
 * identity discovery, subprocess runners, SSE framing, database admin protocol/SQL helpers,
 * realpath containment, and the UI wire constants. `@denext/ui` is a separate lockstep sibling
 * package that pins this denext version exactly, so this entry point moves with denext and is
 * **not** a stable public API: build on `denext/ui-kit` and `denext/server` instead.
 *
 * @module
 */

export { readCallArguments, setCallArguments } from "./build/call-args-edit.ts";
export type { CallArgSet, CallArgsRead, CallTarget } from "./build/call-args-edit.ts";
export { signingReadiness, signingReadinessLines } from "./build/code-signing.ts";
export type {
  NotaryCredentials,
  SigningEnv,
  SigningReadiness,
  SigningReadinessDeps,
  WindowsCertificate,
} from "./build/code-signing.ts";
export {
  applyComposeEdits,
  BUILD_KEYS,
  DEPENDS_CONDITIONS,
  inspectCompose,
  readCompose,
  SETTING_FIELDS,
} from "./build/compose-edit.ts";
export type {
  BuildKey,
  ComposeEditResult,
  ComposeModel,
  ComposeOp,
  ComposeService,
  DependsCondition,
  SettingField,
} from "./build/compose-edit.ts";
export type { Scalar } from "./build/compose-splice.ts";
export {
  applyArrayOps,
  deleteConfigValue,
  readConfigModel,
  setConfigValue,
} from "./build/config-edit.ts";
export type {
  ArrayOp,
  ArrayOpsOptions,
  ConfigForm,
  ConfigKeyInfo,
  ConfigModel,
  EditResult,
} from "./build/config-edit.ts";
export {
  currentDenoIdentity,
  denoReleaseVersion,
  denoVersionOk,
  MIN_DENO_VERSION,
} from "./build/deno-version.ts";
export { devFetch, readDevInfo } from "./build/dev-client.ts";
export type { DevInfo, DevStateResponse } from "./build/dev-client.ts";
export type { DevEvent, DevEventKind } from "./build/dev-events.ts";
export { resolveDocker, STACK_FEATURES } from "./build/docker-detect.ts";
export type {
  DockerRequest,
  ResolvedDocker,
  StackDetection,
  StackFeature,
  StackOverrides,
} from "./build/docker-detect.ts";
export {
  COMPOSE_FILE_NAMES,
  DEFAULT_COMPOSE_FILE,
  dockerPlan,
  findComposeFile,
  renderCompose,
} from "./build/docker-template.ts";
export type { DockerMode, DockerOptions, DockerPlanFile } from "./build/docker-template.ts";
export type { StackOptions } from "./build/docker-stack.ts";
export { offlineNote, pinEligibleFiles } from "./build/eligible-pins.ts";
export type { EligibleOptions, EligibleOutcome } from "./build/eligible-pins.ts";
export type { DepAgeRule } from "./build/dep-age.ts";
export type { UpgradeLookups, UpgradeStep } from "./build/upgrade.ts";
export { runToExit } from "./build/exited-output.ts";
export { migrationPlan, usesPostgres } from "./build/generate-ops.ts";
export type { OpsPlanFile } from "./build/generate-ops.ts";
export {
  GENERATE_KINDS,
  generateArtifact,
  OPTIONAL_NAME_KINDS,
  safeJoin,
} from "./build/generate.ts";
export type {
  GenerateKind,
  GenerateOptions,
  GeneratePreviewFile,
  GenerateResult,
} from "./build/generate.ts";
export { setJsonValue } from "./build/json-edit.ts";
export {
  fetchJsrConfig,
  fetchJsrMeta,
  isJsrSpec,
  jsrAvailable,
  searchJsr,
} from "./build/jsr-client.ts";
export type {
  JsrConfigResult,
  JsrFailure,
  JsrHit,
  JsrMetaResult,
  JsrPurpose,
  JsrRequestOptions,
  JsrSearchOptions,
  JsrSearchResult,
} from "./build/jsr-client.ts";
export {
  EMIT_RESULT,
  evalNextConfigProgram,
  LOAD_NEXT_CONFIG,
  machineEnvIn,
} from "./build/next-config-eval.ts";
export type { NextConfigEvalOptions, NextConfigEvalResult } from "./build/next-config-eval.ts";
export { createUnifiedDiff } from "./build/patch-diff.ts";
export { CONFIG_FILES } from "./build/paths.ts";
export {
  createConfigSource,
  ejectPlugin,
  injectPlugin,
  listPlugins,
  normalizeSpec,
  resolvePluginNames,
} from "./build/plugin-install.ts";
export type {
  ConfiguredPlugin,
  EjectResult,
  InjectResult,
  PluginNames,
  ResolveOptions,
} from "./build/plugin-install.ts";
export { MONOREPO_CONFIGS, scaffoldMonorepo } from "./build/scaffold-monorepo.ts";
export { denoJson, SCAFFOLD_TEMPLATES, scaffoldProject } from "./build/scaffold.ts";
export type { ScaffoldOptions, ScaffoldTemplate } from "./build/scaffold.ts";
export { hasCommand, listSigningIdentities } from "./build/signing-identities.ts";
export type { SigningIdentity } from "./build/signing-identities.ts";
export { sseSend, sseStream } from "./build/sse.ts";
export type { SseClients } from "./build/sse.ts";
export { parseJsonDocument } from "./cli/child-json.ts";
export { GLOBAL_FLAGS } from "./cli/command.ts";
export type { FlagSpec, PositionalSpec } from "./cli/command.ts";
export { FEATURES } from "./cli/commands/create.ts";
export type { ScaffoldFeature } from "./cli/commands/create.ts";
export { lineLevel, serviceHealth } from "./cli/commands/stack-health.ts";
export type { ServiceHealth } from "./cli/commands/stack-health.ts";
export { parsePs } from "./cli/commands/stack-io.ts";
export type { PsRow } from "./cli/commands/stack-io.ts";
export {
  DB_BAN_DURATIONS,
  DB_CELL_MAX_CHARS,
  DB_CELL_PREVIEW_CHARS,
  DB_MAX_PASSWORD,
  DB_MIN_PASSWORD,
  DB_SQL_MAX_CHARS,
  DB_SQL_MAX_ROWS,
  DB_UPLOAD_MAX_BYTES,
  maskSecrets,
} from "./cli/db-admin/protocol.ts";
export type {
  DbActor,
  DbAuthUser,
  DbColumn,
  DbEnvelope,
  DbErrorCode,
  DbFailure,
  DbFilter,
  DbMigration,
  DbObject,
  DbPolicy,
  DbRealtimeTable,
  DbRealtimeTables,
  DbReplies,
  DbReply,
  DbRequest,
  DbSqlResult,
  DbStatement,
  DbSuccess,
  DbTableInfo,
  DbTableSummary,
  DbUserAction,
} from "./cli/db-admin/protocol.ts";
export { enableRlsMigration } from "./cli/db-admin/sql.ts";
export { forwardedDeno } from "./cli/deno-path.ts";
export type { ForwardedDeno } from "./cli/deno-path.ts";
export { cliInvocation, runDeno } from "./cli/proc.ts";
export type {
  CliInvocationOptions,
  JsonDocumentChild,
  ProcResult,
  RunDenoOptions,
} from "./cli/proc.ts";
export { pinnedDenextCli, pinnedVersion } from "./cli/self-exec.ts";
export { UI_PANELS } from "./cli/ui-panels.ts";
export type { UiPanel } from "./cli/ui-panels.ts";
export {
  DASH_MIN_PASSWORD,
  DEFAULT_RELAY_PORT,
  DEFAULT_UI_PORT,
  deriveCsrf,
  UI_COOKIE,
  UI_CSRF_FIELD,
  UI_CSRF_HEADER,
} from "./cli/ui-wire.ts";
export type {
  AppTarget,
  DashboardOptions,
  RelayConfig,
  UiServer,
  UiServerOptions,
} from "./cli/ui-wire.ts";
export type { VNode, VNodeChild, VNodeChildren } from "./jsx/types.ts";
export { pluginCatalog } from "./plugin/catalog.ts";
export type { PluginCatalogDocument, PluginCatalogRow } from "./plugin/catalog.ts";
export { composeCron, cronError, cronMatches, describeCron } from "./runtime/cron.ts";
export type { CronExpr, CronFrequency, CronParts } from "./runtime/cron.ts";
export { validateDenextConfig, warnUnknownConfigKeys } from "./server/config-validate.ts";
export type { DenextConfig } from "./server/config.ts";
export { parseEnv } from "./server/env.ts";
export { JOB_HISTORY_DB, sqliteJobHistoryStore } from "./server/job-history.ts";
export type { JobHistory, JobHistoryCleared, JobHistoryRow } from "./server/job-history.ts";
export { privateEntriesUnder } from "./server/module-walk.ts";
export { verifyOrigin } from "./server/origin-check.ts";
export { remoteAddrOf } from "./server/remote-addr.ts";
export { serveWithPortFallback } from "./server/serve-utils.ts";
export { SERVICES_SNAPSHOT } from "./server/service-loader.ts";
export type { ServicesSnapshot } from "./server/service-loader.ts";
export type { ChildStatus, SupervisorStatus } from "./server/supervise.ts";
export { readWidget } from "./ui/form/render.ts";
export { loadConfigSchema, resolveAt } from "./ui/form/schema.ts";
export {
  applyListOp,
  fieldName,
  FormValueError,
  OP_FIELD,
  parseFieldName,
  parseOp,
} from "./ui/form/value.ts";
export type { ListOp, ListOpRequest } from "./ui/form/value.ts";
export { selectedBranch } from "./ui/form/widget.ts";
export { inlineMarkdown } from "./ui/markdown.ts";
export { Raw } from "./ui/view.ts";
export { realPathOfNearest, realPathOfNearestSync, within } from "./utils/path-containment.ts";
export { stripComments } from "./utils/strip-comments.ts";
