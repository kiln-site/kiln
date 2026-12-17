import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable as t, databaseTableName } from "@/lib/database-config"
import { defaultTagSchedulesSettingId } from "./0130_default_tag_schedules"

export const tagBackupPolicies: Migration = {
  id: 131,
  name: "tag_backup_policies",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [column] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("backup_tag_retention")} AND column_name='minimum_days'`
    // Never reinterpret an existing minimum as an expiration deadline.
    if (!column)
      yield* sql.unsafe(`ALTER TABLE ${t("backup_tag_retention")}
      CHANGE retention_days minimum_days int unsigned NULL,
      ADD retention_days int unsigned NULL,
      ADD quantity_limit int unsigned NULL,
      ADD size_limit_bytes bigint unsigned NULL,
      ADD admin_retention_days int unsigned NULL,
      ADD admin_quantity_limit int unsigned NULL,
      ADD admin_size_limit_bytes bigint unsigned NULL`)

    // A name alone isn't proof Kiln created a tag. Migration 130 recorded
    // exactly which schedules the installation received.
    const starter = `FROM ${t("setting")} marker
      JOIN ${t("schedule")} s ON JSON_CONTAINS(JSON_EXTRACT(marker.setting_value,'$.scheduleIds'), JSON_QUOTE(s.id))
      JOIN ${t("schedule_tag")} st ON st.schedule_id=s.id
      JOIN ${t("tag")} tag ON tag.id=st.tag_id
      JOIN ${t("schedule_action")} a ON a.schedule_id=s.id AND a.action_type='backup'
      LEFT JOIN ${t("backup_tag_retention")} r ON r.tag_id=tag.id
      WHERE marker.id=? AND s.deleted_at IS NULL AND r.tag_id IS NULL
        AND tag.name IN ('backup:hourly','backup:daily','backup:weekly')`
    // An untouched schedule waiting for its first member has no deployment
    // to replace. Leave live or edited schedules as their owners set them.
    yield* sql.unsafe(
      `UPDATE ${t("schedule_action")} SET action_config=JSON_SET(action_config,'$.mode','incremental')
      WHERE id IN (SELECT id FROM (SELECT a.id ${starter} AND s.revision=1
        AND NOT EXISTS (SELECT 1 FROM ${t("schedule_target")} target WHERE target.schedule_id=s.id)
        AND NOT EXISTS (SELECT 1 FROM ${t("schedule_deployment")} d WHERE d.schedule_id=s.id)
        GROUP BY a.id) pending)`,
      [defaultTagSchedulesSettingId]
    )
    // The new size limit also applies to schedules that name the same
    // instances directly. Have their Relays pick up the new allowance.
    yield* sql.unsafe(
      `UPDATE ${t("schedule_deployment")} d
       JOIN ${t("schedule_target")} target ON target.schedule_id=d.schedule_id AND target.relay_id=d.relay_id
       JOIN ${t("schedule_action")} action ON action.schedule_id=d.schedule_id AND action.action_type='backup'
       SET d.status='pending', d.desired_generation=d.desired_generation+1
       WHERE target.target_kind IN ('instance','database') AND target.target_id IN (
         SELECT m.subject_id FROM ${t("tag_member")} m WHERE m.tag_id IN (SELECT tag.id ${starter})
       )`,
      [defaultTagSchedulesSettingId]
    )
    yield* sql.unsafe(
      `INSERT INTO ${t("backup_tag_retention")}
      (tag_id,retention_days,quantity_limit,size_limit_bytes)
      SELECT DISTINCT tag.id,30,30,107374182400 ${starter}`,
      [defaultTagSchedulesSettingId]
    )
  }),
}
