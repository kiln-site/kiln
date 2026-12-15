import arkIcon from "../../../bricks/icons/ark.svg?url"
import coreKeeperIcon from "../../../bricks/icons/core-keeper.svg?url"
import fabricIcon from "../../../bricks/icons/fabric.svg?url"
import factorioIcon from "../../../bricks/icons/factorio.svg?url"
import foliaIcon from "../../../bricks/icons/folia.svg?url"
import hytaleIcon from "../../../bricks/icons/hytale.svg?url"
import palworldIcon from "../../../bricks/icons/palworld.svg?url"
import paperIcon from "../../../bricks/icons/paper.svg?url"
import rustIcon from "../../../bricks/icons/rust.svg?url"
import satisfactoryIcon from "../../../bricks/icons/satisfactory.svg?url"
import terrariaIcon from "../../../bricks/icons/terraria.svg?url"
import valheimIcon from "../../../bricks/icons/valheim.svg?url"
import velocityIcon from "../../../bricks/icons/velocity.svg?url"

// Use the same masks and colours as the catalog in Hearth.
export const officialBricks = {
  ARK: { icon: arkIcon, color: "#5bb3a8" },
  "Core Keeper": { icon: coreKeeperIcon, color: "#9b7be0" },
  Fabric: { icon: fabricIcon, color: "#8a7b71" },
  Factorio: { icon: factorioIcon, color: "#e39827" },
  Folia: { icon: foliaIcon, color: "#6aa54f" },
  Hytale: { icon: hytaleIcon, color: "#5b9bd5" },
  Palworld: { icon: palworldIcon, color: "#55b9d1" },
  Paper: { icon: paperIcon, color: "#e67e7e" },
  Rust: { icon: rustIcon, color: "#cd5a3c" },
  Satisfactory: { icon: satisfactoryIcon, color: "#e0b43c" },
  Terraria: { icon: terrariaIcon, color: "#8fbf4a" },
  Valheim: { icon: valheimIcon, color: "#c9a45c" },
  Velocity: { icon: velocityIcon, color: "#4b98b0" },
} as const

export function BrickMark({
  className = "size-4",
  icon,
}: {
  className?: string
  icon: string
}) {
  const mask = `url("${icon}")`
  return (
    <span
      aria-hidden="true"
      className={`${className} shrink-0 bg-current [mask-size:contain] [mask-position:center] [mask-repeat:no-repeat]`}
      style={{ WebkitMaskImage: mask, maskImage: mask }}
    />
  )
}
