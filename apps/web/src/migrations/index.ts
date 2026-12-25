import type { Migration } from "@/effect/migrations"

import { baseline } from "./0001_baseline"
import { utcInstants } from "./0002_utc_instants"
import { revokeTrustedDevices } from "./0003_revoke_trusted_devices"
import { instanceFavorites } from "./0004_instance_favorites"
import { notifications } from "./0005_notifications"
import { systemUpdateOperations } from "./0006_system_update_operations"
import { systemReleases } from "./0007_system_releases"
import { apps } from "./0008_apps"
import { fileActivityRoots } from "./0009_file_activity_roots"
import { dropSystemUpdateOperations } from "./0010_drop_system_update_operations"
import { scheduleContinueOnFailure } from "./0011_schedule_continue_on_failure"
import { instanceDirectory } from "./0012_instance_directory"
import { incrementalBackupArtifacts } from "./0013_incremental_backup_artifacts"
import { instanceDomainOptOut } from "./0014_instance_domain_opt_out"
import { domainZones } from "./0015_domain_zones"
import { githubSync } from "./0016_github_sync"
import { auditEvents } from "./0017_audit_events"
import { appDeployments } from "./0018_app_deployments"
import { backupErrorCodes } from "./0019_backup_error_codes"
import { appImageUpdates } from "./0020_app_image_updates"
import { pushSubscriptions } from "./0021_push_subscriptions"
import { resourceOwners } from "./0022_resource_owners"
import { notificationDelivery } from "./0023_notification_delivery"
import { defaultKilnBackups } from "./0024_default_kiln_backups"
import { backupRetentionDays } from "./0025_backup_retention_days"
import { relayJoins } from "./0026_relay_joins"
import { security } from "./0027_security"
import { kilnFavorite } from "./0028_kiln_favorite"
import { serverMigrations } from "./0029_server_migrations"
import { linkedBackups } from "./0030_linked_backups"
import { securityReports } from "./0031_security_reports"
import { icons } from "./0032_icons"
import { relayControlDial } from "./0033_relay_control_dial"
import { relayJoinPairing } from "./0034_relay_join_pairing"
import { cloudflareConnections } from "./0035_cloudflare_connections"
import { operations } from "./0036_operations"
import { operationProgress } from "./0037_operation_progress"
import { relayDatabaseConnectionImport } from "./0038_relay_database_connection_import"
import { tailscaleMemberIds } from "./0039_tailscale_member_ids"
import { backupResourceTargets } from "./0042_backup_resource_targets"
import { scheduleProjectionGenerations } from "./0043_schedule_projection_generations"
import { resourceDeletions } from "./0044_resource_deletions"
import { backupBatches } from "./0045_backup_batches"
import { scheduleAppTargets } from "./0046_schedule_app_targets"
import { simpleOperations } from "./0047_simple_operations"
import { operationLocks } from "./0048_operation_locks"
import { appDeploymentRequests } from "./0049_app_deployment_requests"
import { queuedDurableOperations } from "./0050_queued_durable_operations"
import { appDeploymentsQueued } from "./0051_app_deployments_queued"
import { serverMigrationOperations } from "./0052_server_migration_operations"
import { webHostnameProxy } from "./0053_web_hostname_proxy"
import { explicitBackupDestinations } from "./0054_explicit_backup_destinations"
import { notificationMerging } from "./0055_notification_merging"
import { appVolumeFileRoots } from "./0056_app_volume_file_roots"
import { backupRestoreDestinations } from "./0057_backup_restore_destinations"
import { instanceIds } from "./0058_instance_ids"
import { instanceDeployments } from "./0059_instance_deployments"
import { schedulesInUtc } from "./0060_schedules_in_utc"
import { instanceFilePermissions } from "./0061_instance_file_permissions"
import { instancePowerPermissions } from "./0062_instance_power_permissions"
import { instanceDeployPermission } from "./0063_instance_deploy_permission"
import { databaseDeployments } from "./0064_database_deployments"
import { instanceLimitsPermission } from "./0065_instance_limits_permission"
import { databaseBricks } from "./0066_database_bricks"
import { instanceUpdates } from "./0067_instance_updates"
import { instanceBrickUpdates } from "./0068_instance_brick_updates"
import { instanceUpdateNotifications } from "./0069_instance_update_notifications"
import { instanceBrickCheckTime } from "./0070_instance_brick_check_time"
import { instanceGroups } from "./0071_instance_groups"
import { brickRecords } from "./0072_brick_records"
import { instanceRoutesPermission } from "./0073_instance_routes_permission"
import { appBackupSchedules } from "./0074_app_backup_schedules"
import { instanceAddresses } from "./0075_instance_addresses"
import { instanceTerminalPermission } from "./0076_instance_terminal_permission"
import { instanceLogsPermission } from "./0077_instance_logs_permission"
import { primaryAddresses } from "./0078_primary_addresses"
import { tunnels } from "./0079_tunnels"
import { tunnelDeployments } from "./0080_tunnel_deployments"
import { tunnelNames } from "./0081_tunnel_names"
import { tunnelPrimaryNames } from "@/migrations/0082_tunnel_primary_names"
import { tunnelBricks } from "@/migrations/0083_tunnel_bricks"
import { tunnelGateways } from "@/migrations/0084_tunnel_gateways"
import { domains } from "@/migrations/0085_domains"
import { manualDomains } from "@/migrations/0086_manual_domains"
import { tunnelDomains } from "@/migrations/0087_tunnel_domains"
import { tunnelGatewayDns } from "@/migrations/0088_tunnel_gateway_dns"
import { relayJoinFeatures } from "@/migrations/0089_relay_join_features"
import { relayDatabasePermission } from "@/migrations/0090_relay_database_permission"
import { scheduleVolumeTargets } from "@/migrations/0091_schedule_volume_targets"
import { backupDestinationIds } from "@/migrations/0092_backup_destination_ids"
import { resourceMigrations } from "@/migrations/0093_resource_migrations"
import { resourceMigrationParts } from "@/migrations/0094_resource_migration_parts"
import { bucketCopyChecks } from "@/migrations/0095_bucket_copy_checks"
import { relayBackupTasksRead } from "@/migrations/0096_relay_backup_tasks_read"
import { relayPhantomGameServers } from "@/migrations/0097_relay_phantom_game_servers"
import { recoverableBackups } from "@/migrations/0098_recoverable_backups"
import { existingKilnBackups } from "@/migrations/0099_existing_kiln_backups"
import { backupPasswords } from "@/migrations/0100_backup_passwords"
import { incrementalDefault } from "./0101_incremental_default"
import { resourceMigrationDeploy } from "./0102_resource_migration_deploy"
import { databaseAddresses } from "./0103_database_addresses"
import { sourceTrustedAccounts } from "./0104_source_trusted_accounts"
import { appKilnFile } from "./0105_app_kiln_file"
import { instanceLocations } from "./0106_instance_locations"
import { auditEventActivity } from "./0107_audit_event_activity"
import { instanceGroupIcons } from "./0108_instance_group_icons"
import { installationSettings } from "./0109_installation_settings"

import { appDestinations } from "./0110_app_destinations"
import { appDestinationResource } from "./0111_app_destination_resource"
import { storagePrefixes } from "./0112_storage_prefixes"
import { storageGrants } from "./0113_storage_grants"
import { appStorage } from "./0114_app_storage"
import { destinationScopes } from "./0115_destination_scopes"
import { configurationHistory } from "./0116_configuration_history"
import { appSourceBaseline } from "./0117_app_source_baseline"
import { sharedVariables } from "./0118_shared_variables"
import { appVariables } from "./0119_app_variables"
import { fixedAppValues } from "./0120_fixed_app_values"
import { instanceAliases } from "./0121_instance_aliases"
import { variableNotes } from "./0122_variable_notes"
import { tags } from "./0123_tags"
import { hearthHttps } from "./0126_hearth_https"
import { hearthSchedules } from "./0127_hearth_schedules"
import { scheduleNodes } from "./0128_schedule_nodes"
import { scheduleAllInstances } from "./0129_schedule_all_instances"
import { defaultTagSchedules } from "./0130_default_tag_schedules"
import { tagBackupPolicies } from "./0131_tag_backup_policies"
import { securityPolicies } from "./0132_security_policies"
import { cliCreators } from "./0133_cli_creators"
import { policyDefaults } from "./0134_policy_defaults"
import { policyExamples } from "./0135_policy_examples"
import { relayRoutes } from "./0138_relay_routes"
import { backupSchedule } from "./0139_backup_schedule"
import { alerts } from "./0140_alerts"
import { uptime } from "./0141_uptime"
import { registryLogins } from "./0142_registry_logins"
import { logDrain } from "./0143_log_drain"
import { alertChannels } from "./0144_alert_channels"
import { workspaces } from "./0145_workspaces"
import { relayControlFallback } from "./0137_relay_control_fallback"
import { policyDailyBackups } from "./0136_policy_daily_backups"
import { tunnelHttps } from "@/migrations/0125_tunnel_https"
import { tagTargets } from "./0124_tag_targets"

// Append new migrations with the next id. Never edit or reorder applied ones.
export const migrations: ReadonlyArray<Migration> = [
  baseline,
  utcInstants,
  revokeTrustedDevices,
  instanceFavorites,
  notifications,
  systemUpdateOperations,
  systemReleases,
  apps,
  fileActivityRoots,
  dropSystemUpdateOperations,
  scheduleContinueOnFailure,
  instanceDirectory,
  incrementalBackupArtifacts,
  instanceDomainOptOut,
  domainZones,
  githubSync,
  auditEvents,
  appDeployments,
  backupErrorCodes,
  appImageUpdates,
  pushSubscriptions,
  resourceOwners,
  notificationDelivery,
  defaultKilnBackups,
  backupRetentionDays,
  relayJoins,
  security,
  kilnFavorite,
  serverMigrations,
  linkedBackups,
  securityReports,
  icons,
  relayControlDial,
  relayJoinPairing,
  cloudflareConnections,
  operations,
  operationProgress,
  relayDatabaseConnectionImport,
  tailscaleMemberIds,
  backupResourceTargets,
  scheduleProjectionGenerations,
  resourceDeletions,
  backupBatches,
  scheduleAppTargets,
  simpleOperations,
  operationLocks,
  appDeploymentRequests,
  queuedDurableOperations,
  appDeploymentsQueued,
  serverMigrationOperations,
  webHostnameProxy,
  explicitBackupDestinations,
  notificationMerging,
  appVolumeFileRoots,
  backupRestoreDestinations,
  instanceIds,
  instanceDeployments,
  schedulesInUtc,
  instanceFilePermissions,
  instancePowerPermissions,
  instanceDeployPermission,
  databaseDeployments,
  instanceLimitsPermission,
  databaseBricks,
  instanceUpdates,
  instanceBrickUpdates,
  instanceUpdateNotifications,
  instanceBrickCheckTime,
  instanceGroups,
  brickRecords,
  instanceRoutesPermission,
  appBackupSchedules,
  instanceAddresses,
  instanceTerminalPermission,
  instanceLogsPermission,
  primaryAddresses,
  tunnels,
  tunnelDeployments,
  tunnelNames,
  tunnelPrimaryNames,
  tunnelBricks,
  tunnelGateways,
  domains,
  manualDomains,
  tunnelDomains,
  tunnelGatewayDns,
  relayJoinFeatures,
  relayDatabasePermission,
  scheduleVolumeTargets,
  backupDestinationIds,
  resourceMigrations,
  resourceMigrationParts,
  bucketCopyChecks,
  relayBackupTasksRead,
  relayPhantomGameServers,
  recoverableBackups,
  existingKilnBackups,
  backupPasswords,
  incrementalDefault,
  resourceMigrationDeploy,
  databaseAddresses,
  sourceTrustedAccounts,
  appKilnFile,
  instanceLocations,
  auditEventActivity,
  instanceGroupIcons,
  installationSettings,
  appDestinations,
  appDestinationResource,
  storagePrefixes,
  storageGrants,
  appStorage,
  destinationScopes,
  configurationHistory,
  appSourceBaseline,
  sharedVariables,
  appVariables,
  fixedAppValues,
  instanceAliases,
  variableNotes,
  tags,
  tagTargets,
  tunnelHttps,
  hearthHttps,
  hearthSchedules,
  scheduleNodes,
  scheduleAllInstances,
  defaultTagSchedules,
  tagBackupPolicies,
  securityPolicies,
  cliCreators,
  policyDefaults,
  policyExamples,
  policyDailyBackups,
  relayControlFallback,
  relayRoutes,
  backupSchedule,
  alerts,
  uptime,
  registryLogins,
  logDrain,
  alertChannels,
  workspaces,
]
