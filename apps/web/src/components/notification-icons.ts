import type { ComponentType } from "react"
import {
  ArchiveX,
  ArrowRightLeft,
  CloudAlert,
  CloudUpload,
  DatabaseBackup,
  HardDrive,
  HeartPulse,
  PackageCheck,
  PackagePlus,
  Rocket,
  ShieldAlert,
  UserMinus,
  UserPlus,
} from "lucide-react"

import type { NotificationKind } from "@/lib/notifications"

/** What each kind of notification, and so each alert, is shown with. */
export const notificationIcons = {
  "access.invited": UserPlus,
  "access.removed": UserMinus,
  "kiln.release": Rocket,
  "kiln.updated": PackageCheck,
  "kiln.backup-overdue": DatabaseBackup,
  "resource.disk-limit": HardDrive,
  "instance.image-update": PackagePlus,
  "instance.brick-update": PackagePlus,
  "app.deployed": CloudUpload,
  "security.report": ShieldAlert,
  "resource.migration": ArrowRightLeft,
  "instance.unhealthy": HeartPulse,
  "instance.deploy-failed": CloudAlert,
  "instance.backup-failed": ArchiveX,
} satisfies Record<NotificationKind, ComponentType<{ className?: string }>>
