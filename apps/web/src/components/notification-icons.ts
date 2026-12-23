import type { ComponentType } from "react"
import {
  ArchiveX,
  ArrowRightLeft,
  CloudAlert,
  CloudUpload,
  DatabaseBackup,
  GlobeOff,
  HardDrive,
  HeartPulse,
  PackageCheck,
  PackagePlus,
  PackageX,
  Rocket,
  ShieldAlert,
  Trash2,
  Unplug,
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
  "instance.unreachable": GlobeOff,
  "relay.offline": Unplug,
  "kiln.update-failed": PackageX,
  "kiln.backup-failed": ArchiveX,
  "kiln.backup-cleanup-failed": Trash2,
} satisfies Record<NotificationKind, ComponentType<{ className?: string }>>
